import { randomUUID } from 'node:crypto';
import { KeyDeriver, OverlayAdminTokenTemplate, PrivateKey, Transaction, type TaggedBEEF } from '@bsv/sdk';
import type { Advertisement, Engine } from '@bsv/overlay';
import { WalletAdvertiser } from '@bsv/overlay-discovery-services';
import type { Knex } from 'knex';
import logger from '../logger';
import { storageUrlForChain, type ProjectNetwork, type WalletChain } from '../network';
import { makeWallet } from '../utils/wallet';
import { assertAdvertisementTarget, readControllerAdvertisements } from './discovery';

export interface DesiredAdvertisement {
  network: ProjectNetwork;
  protocol: 'SHIP' | 'SLAP';
  domain: string;
  capability: string;
}

export interface ReconcileReport {
  desired: number;
  observed: number;
  created: number;
  revoked: number;
  skipped: boolean;
  startedAt: string;
  completedAt: string;
  error?: string;
}

function tuple(protocol: string, domain: string, capability: string): string {
  return `${protocol}\u0000${domain}\u0000${capability}`;
}

function advertisementRank(advertisement: Advertisement): [number, string, number] {
  if (advertisement.beef === undefined || advertisement.outputIndex === undefined) {
    return [-1, '', -1];
  }
  try {
    const transaction = Transaction.fromBEEF(advertisement.beef);
    return [
      transaction.merklePath?.blockHeight ?? -1,
      transaction.id('hex'),
      advertisement.outputIndex,
    ];
  } catch {
    return [-1, '', advertisement.outputIndex];
  }
}

function compareAdvertisementRank(left: Advertisement, right: Advertisement): number {
  const leftRank = advertisementRank(left);
  const rightRank = advertisementRank(right);
  for (let index = 0; index < leftRank.length; index += 1) {
    if (leftRank[index] === rightRank[index]) continue;
    return leftRank[index] > rightRank[index] ? -1 : 1;
  }
  return 0;
}

/**
 * Revoke every non-desired output and all but the newest output for each
 * desired tuple. Advertisement lookup is output-oriented, so merely checking
 * a Set of observed tuples leaves retry-created duplicates live forever.
 */
export function selectAdvertisementsToRevoke(
  desired: DesiredAdvertisement[],
  observed: Advertisement[],
): Advertisement[] {
  const desiredKeys = new Set(
    desired.map(advertisement => tuple(
      advertisement.protocol,
      advertisement.domain,
      advertisement.capability,
    )),
  );
  const groups = new Map<string, Advertisement[]>();
  for (const advertisement of observed) {
    const key = tuple(
      advertisement.protocol,
      advertisement.domain,
      advertisement.topicOrService,
    );
    const group = groups.get(key) || [];
    group.push(advertisement);
    groups.set(key, group);
  }

  const revocations: Advertisement[] = [];
  for (const [key, advertisements] of groups) {
    if (!desiredKeys.has(key)) {
      revocations.push(...advertisements);
      continue;
    }
    advertisements.sort(compareAdvertisementRank);
    revocations.push(...advertisements.slice(1));
  }
  return revocations;
}

function toChain(network: ProjectNetwork): WalletChain {
  if (network === 'mainnet') return 'main';
  if (network === 'testnet') return 'test';
  return 'ttn';
}

export class AdvertisementReconciler {
  readonly identityKey: string;
  private running = false;

  constructor(
    private readonly db: Knex,
    private readonly engine: Engine,
    private readonly privateKey: string,
    private readonly network: ProjectNetwork,
  ) {
    this.identityKey = new KeyDeriver(new PrivateKey(privateKey, 'hex')).identityKey;
  }

  async desiredAdvertisements(): Promise<DesiredAdvertisement[]> {
    const rows = await this.db('cars_advertised_capabilities')
      .select('network', 'protocol', 'domain', 'capability')
      .where({ active: true, network: this.network })
      .orderBy(['domain', 'protocol', 'capability']);
    const unique = new Map<string, DesiredAdvertisement>();
    for (const row of rows as DesiredAdvertisement[]) {
      unique.set(tuple(row.protocol, row.domain, row.capability), row);
    }
    return [...unique.values()];
  }

  async observedAdvertisements(): Promise<Advertisement[]> {
    const advertisements: Advertisement[] = [];
    for (const protocol of ['SHIP', 'SLAP'] as const) {
      advertisements.push(...await readControllerAdvertisements(
        this.identityKey,
        protocol,
        question => this.engine.lookup(question),
        question => this.engine.lookupServices[question.service].lookup(question),
      ));
    }
    return advertisements;
  }

  async reconcile(): Promise<ReconcileReport> {
    const startedAt = new Date().toISOString();
    if (this.running) {
      return {
        desired: 0,
        observed: 0,
        created: 0,
        revoked: 0,
        skipped: true,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }
    this.running = true;
    let desiredCount = 0;
    let observedCount = 0;
    let created = 0;
    let revoked = 0;
    try {
      // The session holding the advisory lock can disappear at any await.
      // Supersede all previous inventory before this pass reads either store.
      const generation = randomUUID();
      await this.db('cars_advertisement_fences').insert({
        network: this.network, identity_key: this.identityKey, generation,
      }).onConflict(['network', 'identity_key']).merge({ generation });
      const desired = await this.desiredAdvertisements();
      let observed = await this.observedAdvertisements();
      desiredCount = desired.length;
      observedCount = observed.length;
      await this.reconcilePending(generation, observed);
      const observedKeys = new Set(observed.map(ad => tuple(ad.protocol, ad.domain, ad.topicOrService)));
      const missing = desired.filter(ad => !observedKeys.has(tuple(ad.protocol, ad.domain, ad.capability)));

      if (missing.length > 0) {
        // A previous binary could report success before its projection was
        // visible. A missing record cannot by itself authorize paying again.
        for (const ad of missing) {
          const prior = await this.db('cars_advertisement_operations').where({
            network: this.network, identity_key: this.identityKey, protocol: ad.protocol,
            domain: ad.domain, capability: ad.capability, status: 'succeeded',
          }).orderBy('id', 'desc').first('action', 'txid', 'source_outpoint');
          if (prior && (prior.action !== 'revoke' || !prior.txid || !prior.source_outpoint)) {
            throw new Error('Previous advertisement missing from discovery. Reconcile its original transaction.');
          }
        }
        const issue = await this.prepareFleetAdvertisements(missing);
        await this.submitAndRecord(generation, 'create', missing, issue);
        created = missing.length;
      }

      // Re-read from authoritative local discovery state before calculating
      // revocations. This makes retry after an ambiguous submit idempotent.
      observed = await this.observedAdvertisements();
      const currentKeys = new Set(observed.map(ad => tuple(ad.protocol, ad.domain, ad.topicOrService)));
      if (desired.some(ad => !currentKeys.has(tuple(ad.protocol, ad.domain, ad.capability)))) {
        throw new Error('Incomplete discovery coverage before revocation');
      }
      const staleOrDuplicate = selectAdvertisementsToRevoke(desired, observed);
      const revocationsByDomain = new Map<string, Advertisement[]>();
      for (const advertisement of staleOrDuplicate) {
        const batch = revocationsByDomain.get(advertisement.domain) || [];
        batch.push(advertisement);
        revocationsByDomain.set(advertisement.domain, batch);
      }
      for (const [domain, advertisements] of revocationsByDomain) {
        for (let offset = 0; offset < advertisements.length; offset += 20) {
          const batch = advertisements.slice(offset, offset + 20);
          const advertiser = await this.advertiserForDomain(domain);
          await this.submitAndRecord(generation, 'revoke', batch.map(ad => ({
            network: this.network,
            protocol: ad.protocol,
            domain: ad.domain,
            capability: ad.topicOrService,
          })), () => advertiser.revokeAdvertisements(batch), batch);
          revoked += batch.length;
        }
      }

      return {
        desired: desiredCount,
        observed: observedCount,
        created,
        revoked,
        skipped: false,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    } catch (error: any) {
      logger.error({ error }, 'CARS advertisement reconciliation failed');
      return {
        desired: desiredCount,
        observed: observedCount,
        created,
        revoked,
        skipped: false,
        startedAt,
        completedAt: new Date().toISOString(),
        error: error?.message || String(error),
      };
    } finally {
      this.running = false;
    }
  }

  private async advertiserForDomain(domain: string): Promise<WalletAdvertiser> {
    const instance = new WalletAdvertiser(
      toChain(this.network),
      this.privateKey,
      storageUrlForChain(toChain(this.network)),
      domain,
    );
    await instance.init();
    return instance;
  }

  /**
   * WalletAdvertiser binds one domain per instance. Build canonical outputs
   * for the entire fleet before requesting one node-wallet action.
   */
  private async prepareFleetAdvertisements(advertisements: DesiredAdvertisement[]): Promise<() => Promise<TaggedBEEF>> {
    for (const ad of advertisements) assertAdvertisementTarget(ad.protocol, ad.domain, ad.capability);
    const wallet = await makeWallet(toChain(this.network), this.privateKey);
    const template = new OverlayAdminTokenTemplate(wallet);
    const outputs = await Promise.all(advertisements.map(async advertisement => ({
      lockingScript: (await template.lock(advertisement.protocol, advertisement.domain, advertisement.capability)).toHex(),
      satoshis: 1,
      outputDescription: `${advertisement.protocol} advertisement of ${advertisement.capability}`,
    })));
    return async () => {
      const action = await wallet.createAction({
        outputs,
        description: 'CARS fleet SHIP/SLAP advertisement issuance',
        options: {
          // The storage provider already knows every node-wallet ancestor. A
          // txid-only parent is sufficient and prevents an unrelated long-lived
          // funding chain from bloating this fleet advertisement BEEF.
          trustSelf: 'known',
        },
      });
      if (!action.tx) throw new Error('Fleet advertisement createAction did not return a transaction');
      const transaction = Transaction.fromAtomicBEEF(action.tx);
      return {
        beef: transaction.toBEEF(),
        topics: [...new Set(advertisements.map(ad => ad.protocol === 'SHIP' ? 'tm_ship' : 'tm_slap'))],
      };
    };
  }

  /**
   * A resolved submit can carry no admissions or a failed lookup projection.
   * Recover from the same local observation on restart, without paying again.
   * A local projection is not a claim of public propagation or confirmation.
   */
  private async reconcilePending(generation: string, observed: Advertisement[]): Promise<void> {
    const operations = 'cars_advertisement_operations';
    const pending = await this.db(operations)
      // The previous binary classified a lost submit response as failed even
      // after paying and storing a txid. Include those records at handover.
      .where({ network: this.network, identity_key: this.identityKey })
      .whereIn('status', ['pending', 'failed'])
      .select('id', 'action', 'txid', 'protocol', 'domain', 'capability', 'source_outpoint');
    if (!pending.length) return;
    const creations = new Set<string>();
    const liveOutpoints = new Set<string>();
    for (const ad of observed) {
      const [, txid, index] = advertisementRank(ad);
      creations.add(txid + ':' + tuple(ad.protocol, ad.domain, ad.topicOrService));
      liveOutpoints.add(txid + '.' + index);
    }
    const resolved: number[] = [];
    const accepted = new Map<string, boolean>();
    for (const row of pending) {
      if (!row.txid) continue;
      if (row.action === 'create') {
        if (creations.has(row.txid + ':' + tuple(row.protocol, row.domain, row.capability))) resolved.push(row.id);
      } else if (row.action === 'revoke' && row.source_outpoint && !liveOutpoints.has(row.source_outpoint)) {
        const topic = row.protocol === 'SHIP' ? 'tm_ship' : 'tm_slap';
        const key = row.txid + ':' + topic;
        if (!accepted.has(key)) {
          accepted.set(key, await this.engine.storage.doesAppliedTransactionExist({ txid: row.txid, topic }));
        }
        if (accepted.get(key)) resolved.push(row.id);
      }
    }
    if (resolved.length) {
      await this.db.transaction(async trx => {
        await this.requireGeneration(trx, generation);
        await trx(operations).whereIn('id', resolved).whereIn('status', ['pending', 'failed']).update({
          status: 'succeeded', updated_at: this.db.fn.now(),
        });
      });
    }
    if (resolved.length !== pending.length) {
      throw new Error('Advertisement operation awaits reconciliation of the original wallet action');
    }
  }

  private async requireGeneration(trx: Knex.Transaction, generation: string): Promise<void> {
    const fence = await trx('cars_advertisement_fences')
      .where({ network: this.network, identity_key: this.identityKey }).forUpdate().first('generation');
    if (fence?.generation !== generation) throw new Error('Advertisement inventory superseded by another controller');
  }

  private async submitAndRecord(
    generation: string,
    action: 'create' | 'revoke',
    advertisements: DesiredAdvertisement[],
    perform: () => Promise<TaggedBEEF>,
    sources: Advertisement[] = [],
  ): Promise<void> {
    const operations = 'cars_advertisement_operations';
    const outpoints = sources.map(source => {
      const [, txid, index] = advertisementRank(source);
      if (!txid || index < 0) throw new Error('Missing source for advertisement revocation');
      return txid + '.' + index;
    });
    // Persist intent before the paid action. A lost wallet response must not
    // become a second issuance after a restart or loss of the leader lease.
    const ids = await this.db.transaction(async trx => {
      const scope = { network: this.network, identity_key: this.identityKey };
      await this.requireGeneration(trx, generation);
      if (await trx(operations).where(scope).whereIn('status', ['pending', 'failed']).first('id')) {
        throw new Error('Advertisement operation awaits reconciliation of the original wallet action');
      }
      const ids: number[] = [];
      for (const [index, ad] of advertisements.entries()) {
        const [id] = await trx(operations).insert({
          action, network: ad.network, identity_key: this.identityKey, protocol: ad.protocol,
          domain: ad.domain, capability: ad.capability, source_outpoint: outpoints[index] ?? null,
          status: 'pending',
        });
        ids.push(Number(id));
      }
      return ids;
    });
    const taggedBEEF = await perform();
    const tx = Transaction.fromBEEF(taggedBEEF.beef);
    const txid = tx.id('hex');
    if (outpoints.length) {
      const inputs = new Set(tx.inputs.map(input =>
        (input.sourceTXID ?? input.sourceTransaction?.id('hex')) + '.' + input.sourceOutputIndex));
      if (outpoints.some(source => !inputs.has(source))) throw new Error('Unexpected advertisement revocation inputs');
    }
    await this.db(operations).whereIn('id', ids).update({ txid, updated_at: this.db.fn.now() });
    await this.engine.submit(taggedBEEF);
    await this.reconcilePending(generation, await this.observedAdvertisements());
  }
}
