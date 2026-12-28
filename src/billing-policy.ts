import type { Knex } from 'knex';

export const resources = ['cpu', 'mem', 'disk', 'net'] as const;
export type Rates = Record<(typeof resources)[number], number>;
export const maxSats = 999_999_999_999; // project_accounting and projects are DECIMAL(20,8)
export const rateNames = {
  cpu: 'CPU_RATE_PER_CORE_5MIN', mem: 'MEM_RATE_PER_GB_5MIN',
  disk: 'DISK_RATE_PER_GB_5MIN', net: 'NET_RATE_PER_GB_5MIN',
};

export function integer(value: unknown, max: number, name: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function jsonValue(value: any) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export function validateRates(value: any, resetAllowed = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a rate map');
  for (const [key, amount] of Object.entries(value)) {
    if (!Object.prototype.hasOwnProperty.call(rateNames, key)) throw new Error('Unknown rate');
    if (amount === null && resetAllowed) continue;
    integer(amount, 1_000_000_000, key);
  }
}

export function effectiveRates(defaults: Partial<Rates>, project: Partial<Rates> = {}): Rates {
  const result = { cpu: 1000, mem: 500, disk: 10, net: 200 };
  for (const key of resources) {
    const raw = process.env[rateNames[key]];
    if (raw) result[key] = integer(Number(raw), 1_000_000_000, rateNames[key]);
  }
  validateRates(defaults);
  validateRates(project);
  return { ...result, ...defaults, ...project };
}

export async function nodeRates(db: Knex) {
  const row = await db('billing_defaults').where({ id: 1 }).first();
  if (!row) throw new Error('Node billing configuration missing');
  return effectiveRates(jsonValue(row.rate_overrides));
}

export function policy(row?: any) {
  const rateOverrides = row ? jsonValue(row.rate_overrides) : {};
  validateRates(rateOverrides);
  return {
    disabled: Boolean(row?.disabled),
    discountBps: integer(Number(row?.discount_bps ?? 0), 10000, 'discountBps'),
    discountRemainder: integer(Number(row?.discount_remainder ?? 0), 9999, 'discountRemainder'),
    serviceCreditSats: integer(Number(row?.service_credit_sats ?? 0), maxSats, 'serviceCreditSats'),
    rateOverrides,
  };
}

export async function getPolicy(db: Knex, projectId: number) {
  return policy(await db('project_billing').where({ project_id: projectId }).first());
}

export function fundingExempt(p: ReturnType<typeof policy>, rates: Rates) {
  return p.disabled || p.discountBps === 10000 || p.serviceCreditSats > 0 ||
    resources.every(key => rates[key] === 0);
}

export async function canUpload(db: Knex, project: { id: number; balance: number | string }): Promise<boolean> {
  if (Number(project.balance) >= 1) return true;
  const p = await getPolicy(db, project.id);
  return fundingExempt(p, { ...await nodeRates(db), ...p.rateOverrides });
}

// A top-up must not reach the wallet before the authenticated project and
// its current policy are authorized. In-flight, already accepted payments
// still get credited even if an operator disables billing during settlement.
export async function guardTopUp(req: any, res: any, next: () => void) {
  const db: Knex = req.db;
  const identityKey = req.auth?.identityKey;
  if (!identityKey) return res.status(401).json({ error: 'Authentication required' });
  const project = await db('projects')
    .join('project_admins', 'projects.id', 'project_admins.project_id')
    .join('users', 'project_admins.identity_key', 'users.identity_key')
    .where({ 'projects.project_uuid': req.params.projectId, 'project_admins.identity_key': identityKey })
    .whereNull('projects.deletion_requested_at').first('projects.id');
  if (!project) return res.status(403).json({ error: 'Active project administrator required' });
  if ((await getPolicy(db, project.id)).disabled) {
    return res.status(409).json({ code: 'CARS_BILLING_DISABLED', error: 'Project billing is disabled' });
  }
  next();
}

export async function sponsorAllowed(db: Knex, identityKey: string) {
  if (typeof identityKey !== 'string' || !/^0[23][a-f0-9]{64}$/.test(identityKey)) return false;
  const row = await db('billing_sponsors').where({ identity_key: identityKey }).first();
  return Boolean(row?.enabled);
}

// Only called by authenticated project creation, never to amend an existing project.
export async function sponsorNewProject(trx: Knex.Transaction, id: number, uuid: string, identityKey: string) {
  const sponsor = await trx('billing_sponsors').where({ identity_key: identityKey }).forUpdate().first();
  if (!sponsor?.enabled) throw new Error('Sponsorship authorization changed');
  await trx('project_billing').insert({ project_id: id, disabled: true, rate_overrides: '{}' });
  await trx('billing_actions').insert({
    request_id: 'provision:' + uuid, project_uuid: uuid,
    request: JSON.stringify({ action: 'provision', actor: identityKey, reason: 'bitgenius-create' }),
    result: JSON.stringify({ disabled: true }),
  });
}

export function quote(usage: Rates, rates: Rates, p: ReturnType<typeof policy>) {
  const cost = {} as Rates;
  for (const key of resources) {
    if (!Number.isFinite(usage[key]) || usage[key] < 0) throw new Error('Invalid usage');
    cost[key] = integer(Math.ceil(usage[key] * rates[key]), maxSats, key);
  }
  const grossSats = integer(cost.cpu + cost.mem + cost.disk + cost.net, maxSats, 'grossSats');
  // Carry fractional discounts across windows. Small projects with 1-sat
  // charges must still realize the full advertised percentage over time.
  const numerator = BigInt(grossSats) * BigInt(p.discountBps) + BigInt(p.discountRemainder);
  const discountSats = p.disabled ? 0 : Number(numerator / 10000n);
  const discountRemainder = p.disabled ? p.discountRemainder : Number(numerator % 10000n);
  const discountedSats = p.disabled ? 0 : grossSats - discountSats;
  const serviceCreditUsedSats = Math.min(p.serviceCreditSats, discountedSats);
  return {
    cpuCost: cost.cpu, memCost: cost.mem, diskCost: cost.disk, netCost: cost.net, usage,
    rates: Object.fromEntries(resources.map(key => [rateNames[key], rates[key]])),
    grossSats, disabled: p.disabled, discountBps: p.discountBps, discountSats, discountedSats,
    discountRemainder, serviceCreditUsedSats, serviceCreditAfterSats: p.serviceCreditSats - serviceCreditUsedSats,
    billedSats: discountedSats - serviceCreditUsedSats,
  };
}

// Meter and apply the policy only after locking the same project row used
// by top-ups, administration and upload claims. Never turn credits into cash.
export async function meterProject(db: Knex, projectId: number, usage: Rates) {
  return db.transaction(async trx => {
    const project = await trx('projects').where({ id: projectId }).forUpdate().first();
    if (!project || project.deletion_requested_at) return;
    const p = await getPolicy(trx, project.id);
    const metadata = quote(usage, { ...await nodeRates(trx), ...p.rateOverrides }, p);
    if (!resources.some(key => usage[key] > 0)) return;
    const oldBalance = Number(project.balance);
    const newBalance = oldBalance - metadata.billedSats;
    if (metadata.billedSats) {
      integer(oldBalance, maxSats, 'balance', -maxSats);
      integer(newBalance, maxSats, 'balance', -maxSats);
      await trx('projects').where({ id: projectId }).update({ balance: newBalance });
    }
    if (metadata.serviceCreditUsedSats || metadata.discountRemainder !== p.discountRemainder) {
      await trx('project_billing').where({ project_id: project.id }).update({
        discount_remainder: metadata.discountRemainder, service_credit_sats: metadata.serviceCreditAfterSats,
      });
    }
    await trx('project_accounting').insert({
      project_id: projectId, type: 'debit', amount_sats: metadata.billedSats,
      balance_after: metadata.billedSats ? newBalance : project.balance, metadata: JSON.stringify(metadata),
    });
    if (metadata.billedSats) {
      await trx('logs').insert({
        project_id: projectId,
        message: `Billed ${metadata.billedSats} sat (gross ${metadata.grossSats}, discount ${metadata.discountSats}, service credit ${metadata.serviceCreditUsedSats}) for last 5m. New balance: ${newBalance}`,
      });
    }
    return { oldBalance, newBalance, metadata };
  });
}
