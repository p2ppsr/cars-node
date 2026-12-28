// This is a node-operator tool, not a tenant API. Access is controlled by
// operator shell + DB authorization. Actor is attribution, not a credential.
import { isDeepStrictEqual } from 'node:util';
import type { Knex } from 'knex';
import db from '../db';
import { effectiveRates, integer, jsonValue, maxSats, policy, validateRates } from '../billing-policy';

type Command = Record<string, any>;

function requireKeys(command: Command, keys: string[]) {
  if (Object.keys(command).some(key => !keys.includes(key))) throw new Error('Unknown field for action');
}

function identity(value: any) {
  if (typeof value !== 'string' || !/^0[23][a-f0-9]{64}$/.test(value)) throw new Error('Invalid identity key');
}

function projectId(value: any) {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new Error('Invalid projectId');
}

function bool(value: any) {
  if (typeof value !== 'boolean') throw new Error('Expected a boolean');
}

function updateRates(source: Command, patch?: Command) {
  if (patch === undefined) return source;
  validateRates(patch, true);
  if (!Object.keys(patch).length) throw new Error('Empty rate change');
  const next = { ...source };
  for (const [key, amount] of Object.entries(patch)) {
    if (amount === null) delete next[key];
    else next[key] = amount;
  }
  return next;
}

function validate(cmd: Command) {
  if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) throw new Error('Expected a command object');
  if (cmd.action === 'inspect') {
    requireKeys(cmd, ['action', 'projectId']);
    if (cmd.projectId !== undefined) projectId(cmd.projectId);
    return;
  }
  const common = ['action', 'actor', 'reason', 'requestId'];
  for (const field of ['actor', 'reason']) {
    const value = cmd[field];
    if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || value.length > 256) {
      throw new Error('Expected a printable actor and reason (1-256 characters)');
    }
  }
  if (typeof cmd.requestId !== 'string' || !/^[A-Za-z0-9:._-]{8,128}$/.test(cmd.requestId) ||
      /^provision:/i.test(cmd.requestId)) throw new Error('Invalid or reserved requestId');
  if (cmd.action === 'sponsor') {
    requireKeys(cmd, [...common, 'identityKey', 'enabled']);
    identity(cmd.identityKey);
    bool(cmd.enabled);
  } else if (cmd.action === 'defaults') {
    requireKeys(cmd, [...common, 'rates']);
    if (cmd.rates === undefined) throw new Error('Expected rates');
    updateRates({}, cmd.rates);
  } else if (cmd.action === 'policy' || cmd.action === 'credit') {
    projectId(cmd.projectId);
    if (cmd.requireAdmin !== undefined) identity(cmd.requireAdmin);
    const project = [...common, 'projectId', 'requireAdmin'];
    if (cmd.action === 'credit') {
      requireKeys(cmd, [...project, 'amountSats']);
      integer(cmd.amountSats, maxSats, 'amountSats', 1);
    } else {
      requireKeys(cmd, [...project, 'disabled', 'discountBps', 'rates']);
      if (cmd.disabled === undefined && cmd.discountBps === undefined && cmd.rates === undefined) {
        throw new Error('Expected a policy change');
      }
      if (cmd.disabled !== undefined) bool(cmd.disabled);
      if (cmd.discountBps !== undefined) integer(cmd.discountBps, 10000, 'discountBps');
      updateRates({}, cmd.rates);
    }
  } else throw new Error('Unknown action');
}

async function apply(trx: Knex.Transaction, cmd: Command, defaults: Command) {
  if (cmd.action === 'sponsor') {
    const where = { identity_key: cmd.identityKey };
    if (!await trx('users').where(where).first('id')) throw new Error('Sponsor is not registered');
    const old = await trx('billing_sponsors').where(where).forUpdate().first();
    await trx('billing_sponsors').insert({ ...where, enabled: cmd.enabled }).onConflict('identity_key').merge(['enabled']);
    return { enabled: cmd.enabled, previouslyEnabled: Boolean(old?.enabled) };
  }
  if (cmd.action === 'defaults') {
    const before = defaults.rates;
    defaults.rates = updateRates(before, cmd.rates);
    await trx('billing_defaults').where({ id: 1 }).update({ rate_overrides: JSON.stringify(defaults.rates) });
    return { before, rateOverrides: defaults.rates, rates: effectiveRates(defaults.rates) };
  }
  if (!cmd.projectId) {
    const sponsors = await trx('billing_sponsors').where({ enabled: true }).pluck('identity_key');
    return { rates: effectiveRates(defaults.rates), rateOverrides: defaults.rates, sponsors };
  }

  const project = await trx('projects').where({ project_uuid: cmd.projectId }).forUpdate().first();
  if (!project || project.deletion_requested_at) throw new Error('Project missing or deleting');
  if (cmd.requireAdmin !== undefined && !await trx('project_admins').where({
    project_id: project.id, identity_key: cmd.requireAdmin,
  }).forUpdate().first()) throw new Error('Required project administrator is absent');

  const before = policy(await trx('project_billing').where({ project_id: project.id }).forUpdate().first());
  const next = {
    ...before,
    disabled: cmd.disabled ?? before.disabled,
    discountBps: cmd.discountBps ?? before.discountBps,
    serviceCreditSats: integer(before.serviceCreditSats + (cmd.amountSats ?? 0), maxSats, 'serviceCreditSats'),
    rateOverrides: updateRates(before.rateOverrides, cmd.rates),
  };
  if (cmd.action !== 'inspect') {
    await trx('project_billing').insert({
      project_id: project.id, disabled: next.disabled, discount_bps: next.discountBps,
      discount_remainder: next.discountRemainder, service_credit_sats: next.serviceCreditSats,
      rate_overrides: JSON.stringify(next.rateOverrides),
    }).onConflict('project_id').merge();
    if (cmd.action === 'credit') {
      // Monetary amount is zero by design. Existing consumers summing cash
      // credits must not count promotional service entitlements as payments.
      await trx('project_accounting').insert({
        project_id: project.id, type: 'credit', amount_sats: 0, balance_after: project.balance,
        metadata: JSON.stringify({ kind: 'service_credit', serviceCreditIssuedSats: cmd.amountSats,
          serviceCreditAfterSats: next.serviceCreditSats }),
      });
    }
  }
  return {
    projectId: cmd.projectId, balance: Number(project.balance),
    ...(cmd.action === 'inspect' ? {} : { before }),
    ...next, rates: effectiveRates(defaults.rates, next.rateOverrides),
  };
}

export async function runBillingAdmin(connection: Knex, input: Command | Command[]) {
  const batch = Array.isArray(input) ? input : [input];
  if (!batch.length || batch.length > 500) throw new Error('Expected 1-500 commands');
  batch.forEach(validate);
  return connection.transaction(async trx => {
    // Serialize operator batches and retries. Metering and uploads only read
    // this configuration and lock their own project, never this global lock.
    const config = await trx('billing_defaults').where({ id: 1 }).forUpdate().first();
    if (!config) throw new Error('Run billing controls migration first');
    const defaults = { rates: jsonValue(config.rate_overrides) };
    const results = [];
    for (const cmd of batch) {
      if (cmd.action === 'inspect') {
        results.push(await apply(trx, cmd, defaults));
        continue;
      }
      const prior = await trx('billing_actions').where({ request_id: cmd.requestId }).forUpdate().first();
      if (prior) {
        if (!isDeepStrictEqual(jsonValue(prior.request), cmd)) throw new Error('Conflicting requestId');
        results.push({ requestId: cmd.requestId, replayed: true, ...jsonValue(prior.result) });
        continue;
      }
      const result = await apply(trx, cmd, defaults);
      await trx('billing_actions').insert({
        request_id: cmd.requestId, project_uuid: cmd.projectId ?? null,
        request: JSON.stringify(cmd), result: JSON.stringify(result),
      });
      results.push({ requestId: cmd.requestId, replayed: false, ...result });
    }
    return Array.isArray(input) ? results : results[0];
  });
}

async function main() {
  let data = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    data += chunk;
    if (data.length > 1_000_000) throw new Error('Input too large');
  }
  console.log(JSON.stringify(await runBillingAdmin(db, JSON.parse(data))));
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.code || (error instanceof SyntaxError ? 'Invalid JSON' : error.message));
    process.exitCode = 1;
  }).finally(() => db.destroy());
}
