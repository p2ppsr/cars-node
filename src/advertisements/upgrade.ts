import type { Knex } from 'knex';
import type { Db, IndexSpecification } from 'mongodb';

const capabilities = { shipRecords: 'topic', slapRecords: 'service' } as const;

/** Read-only preflight. Check both stores before changing either one. */
export async function assertDiscoveryUpgradeSafe(knex: Knex, mongo: Db) {
  for (const [table, columns] of Object.entries({
    outputs: ['txid', 'outputIndex', 'topic'],
    applied_transactions: ['txid', 'topic'],
  })) {
    if (!(await knex.schema.hasTable(table))) continue; // Fresh overlay.
    const duplicate = await knex(table).count('*').groupBy(columns).havingRaw('COUNT(*) > 1').first();
    if (duplicate) throw new Error(`Duplicate ${table} rows. Reconcile the original records before upgrading.`);
  }

  const missing: { collection: string; key: IndexSpecification }[] = [];
  for (const [collection, capability] of Object.entries(capabilities)) {
    const records = mongo.collection(collection);
    const fields = ['identityKey', 'domain', capability];
    const indexes = await records.indexes().catch(error => {
      if (error.code === 26) return []; // NamespaceNotFound on a new installation.
      throw error;
    });
    const matches = indexes.filter(index =>
      Object.keys(index.key).length === fields.length && fields.every(field => index.key[field] === 1));
    if (matches.some(index => index.unique && !index.sparse && !index.partialFilterExpression &&
      index.expireAfterSeconds == null && !index.collation)) continue;
    if (matches.length) throw new Error(`Review incompatible ${collection} index before upgrading.`);

    const duplicate = await records.aggregate([
      { $group: { _id: { identityKey: '$identityKey', domain: '$domain', [capability]: '$' + capability },
        count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 },
      { $project: { _id: 0, count: 1 } },
    ], { allowDiskUse: true }).toArray();
    if (duplicate.length) throw new Error(`Duplicate ${collection} records. Reconcile the original advertisements before upgrading.`);
    missing.push({ collection, key: { identityKey: 1, domain: 1, [capability]: 1 } });
  }
  return missing;
}

/** Discovery's automatic bootstrap otherwise deletes older duplicate advertisements.
 * Building the index directly also rejects a duplicate arriving after preflight. */
export async function prepareDiscoveryUpgrade(knex: Knex, mongo: Db): Promise<void> {
  for (const { collection, key } of await assertDiscoveryUpgradeSafe(knex, mongo)) {
    await mongo.collection(collection).createIndex(key, { unique: true });
  }
}
