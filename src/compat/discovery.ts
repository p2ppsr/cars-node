import type { Knex } from 'knex';
import type { Db } from 'mongodb';
import type OverlayExpress from '@bsv/overlay-express';
import { KnexStorageMigrations } from '@bsv/overlay';
import { assertDiscoveryUpgradeSafe, prepareDiscoveryUpgrade } from '../advertisements/upgrade';

const legacyCount = 9;
const currentCount = 12;
const expected = KnexStorageMigrations.default;
const uniqueKeys = [
  { table: 'outputs', name: 'uq_outputs_txid_output_index_topic', columns: ['txid', 'outputIndex', 'topic'] },
  { table: 'applied_transactions', name: 'uq_applied_transactions_txid_topic', columns: ['txid', 'topic'] },
];
const indexes = [
  { collection: 'bannedRecords', key: { type: 1, value: 1 }, unique: true },
  { collection: 'bannedRecords', key: { bannedAt: -1 }, unique: false },
  { collection: 'shipRecords', key: { domain: 1, topic: 1 }, unique: false },
  { collection: 'slapRecords', key: { domain: 1, service: 1 }, unique: false },
] as const;

export type DiscoverySchema = 'fresh' | 'prepared' | 'current';

async function inspectJournal(sql: Knex): Promise<DiscoverySchema> {
  if (expected.length !== currentCount || expected.some(step => 'name' in step)) {
    throw new Error('Requalify the discovery migration list for this overlay version');
  }
  if (!await sql.schema.hasTable('knex_migrations')) {
    const [tables] = await sql.raw('SHOW TABLES');
    if (!tables.length) return 'fresh';
    throw new Error('Discovery database has tables without a journal');
  }
  const names = await sql('knex_migrations').orderBy('id').pluck('name');
  if (![legacyCount, currentCount].includes(names.length) ||
      names.some((name, i) => name !== 'Migration at index ' + i)) {
    throw new Error('Unexpected discovery migration journal');
  }
  const locks = await sql('knex_migrations_lock').pluck('is_locked');
  if (locks.length !== 1 || Number(locks[0]) !== 0) throw new Error('Discovery migration lock busy or missing');
  return names.length === legacyCount ? 'prepared' : 'current';
}

async function requiredSqlChanges(sql: Knex) {
  const missing = [];
  for (const def of uniqueKeys) {
    const [rows] = await sql.raw('SHOW INDEX FROM ?? WHERE Key_name = ?', [def.table, def.name]);
    if (!rows.length) missing.push(def);
    else if (rows.length !== def.columns.length || rows.some((row, i) =>
      row.Column_name !== def.columns[i] || Number(row.Seq_in_index) !== i + 1 ||
      Number(row.Non_unique) !== 0 || row.Sub_part != null)) {
      throw new Error('Unexpected discovery unique key ' + def.name);
    }
  }
  const [columns] = await sql.raw("SHOW COLUMNS FROM outputs WHERE Field IN ('spentBy','satoshis')");
  const spent = columns.find(row => row.Field === 'spentBy');
  const sats = columns.find(row => row.Field === 'satoshis');
  if ((spent && (spent.Type !== 'varchar(64)' || spent.Null !== 'YES')) ||
      !sats || !/^(big)?int(\(\d+\))?$/.test(sats.Type) || sats.Null !== 'YES') {
    throw new Error('Incompatible discovery output columns');
  }
  return { missing, addSpender: !spent, widen: !sats.Type.startsWith('bigint') };
}

async function assertExistingInventory(sql: Knex, mongo: Db) {
  for (const [topic, collection] of [['tm_ship', 'shipRecords'], ['tm_slap', 'slapRecords']]) {
    const live = await sql('outputs').where({ topic, spent: false }).first('txid');
    if (live && !await mongo.collection(collection).findOne({}, { projection: { _id: 1 } })) {
      throw new Error('Cannot prepare empty ' + collection + ' against populated discovery SQL');
    }
  }
}

async function requiredMongoChanges(mongo: Db) {
  const missing = [];
  for (const def of indexes) {
    const existing = await mongo.collection(def.collection).indexes().catch(error => {
      if (error.code === 26) return [];
      throw error;
    });
    const same = existing.find(index => JSON.stringify(index.key) === JSON.stringify(def.key));
    if (!same) missing.push(def);
    else if (Boolean(same.unique) !== def.unique || same.sparse || same.partialFilterExpression ||
        same.expireAfterSeconds != null || same.collation) {
      throw new Error('Incompatible discovery service index on ' + def.collection);
    }
  }
  return missing;
}

/** Read both stores before configureMongo, configureEngine, or start can issue DDL. */
export async function inspectDiscovery(sql: Knex, mongo: Db, paused: boolean): Promise<DiscoverySchema> {
  const mode = await inspectJournal(sql);
  if (mode === 'fresh') {
    if (paused || await mongo.listCollections({}, { nameOnly: true }).hasNext()) {
      throw new Error('Cannot bootstrap a paused or partially populated discovery service');
    }
    return mode;
  }
  await assertExistingInventory(sql, mongo);
  const { missing, addSpender, widen } = await requiredSqlChanges(sql);
  if (missing.length || addSpender || widen || (await requiredMongoChanges(mongo)).length ||
      (await assertDiscoveryUpgradeSafe(sql, mongo)).length) {
    throw new Error('Prepare the discovery schema under the maintenance fence before startup');
  }
  return mode;
}

/** Operator only. MySQL auto-commits DDL, so a partial bridge must be resumable. */
export async function prepareDiscoveryBridge(sql: Knex, mongo: Db, apply: boolean) {
  if (await inspectJournal(sql) !== 'prepared') throw new Error('Expected the original discovery journal');
  await assertDiscoveryUpgradeSafe(sql, mongo);
  await assertExistingInventory(sql, mongo);
  const { missing, addSpender, widen } = await requiredSqlChanges(sql);
  const serviceIndexes = await requiredMongoChanges(mongo);
  if (!apply) return;
  for (const def of missing) {
    await sql.schema.alterTable(def.table, table => { table.unique(def.columns, def.name); });
  }
  if (addSpender) await expected[10].up(sql);
  if (widen) await expected[11].up(sql);
  await prepareDiscoveryUpgrade(sql, mongo);
  for (const def of serviceIndexes) {
    await mongo.collection(def.collection).createIndex(def.key, { unique: def.unique });
  }
  await inspectDiscovery(sql, mongo, true);
}

/** Only the CARS discovery controller has a known, unextended migration list. */
export function usePreparedDiscoveryJournal(server: OverlayExpress, mode: DiscoverySchema) {
  if (mode !== 'prepared') return;
  if (server.migrationsToRun.length !== currentCount ||
      server.migrationsToRun.some((step, i) => step !== expected[i])) {
    throw new Error('Unexpected controller migration list');
  }
  // All effects of steps 9-11 have been checked in inspectDiscovery. Preserve
  // ordinary Knex validation and let the previous serving binary restart.
  server.migrationsToRun = server.migrationsToRun.slice(0, legacyCount);
}
