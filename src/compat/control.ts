import type { Knex } from 'knex';
import { readdir } from 'node:fs/promises';

// 257c3733 validates every journal entry against its own migration directory.
// Docker ships compiled migrations under .ts names and development uses .js.
const legacy = [
  '2024-12-11-001-initial',
  '2026-07-26-001-auth-sessions',
  '2026-08-11-001-teratestnet-network',
  '2026-08-13-001-centralized-advertisements',
  '2026-09-01-001-deployment-lifecycle',
  '2026-09-01-002-payment-replay',
  '2026-09-01-003-domain-claims',
  '2026-09-01-004-takedown-replay',
  '2026-09-25-001-project-deletion-intent',
  '2026-12-28-001-billing-controls',
];

async function migrationNames(db: Knex): Promise<string[]> {
  const directory = db.client.config.migrations?.directory;
  if (typeof directory !== 'string') throw new Error('Expected one control migration directory');
  const files = (await readdir(directory)).sort();
  const suffix = files[0]?.endsWith('.ts') ? '.ts' : '.js';
  if (files.length !== legacy.length || files.some((name, i) => name !== legacy[i] + suffix)) {
    throw new Error('Requalify the control migration directory before startup');
  }
  return files;
}

// Even knex.migrate.list() initializes missing journal and lock tables. Preview
// and restart must make read-only queries against the original schema instead.
async function assertLegacyJournal(db: Knex) {
  const expected = await migrationNames(db);
  if (!await db.schema.hasTable('knex_migrations') || !await db.schema.hasTable('knex_migrations_lock')) {
    throw new Error('Missing control migration journal or lock');
  }
  const names = await db('knex_migrations').orderBy('id').pluck('name');
  if (names.length !== expected.length || names.some((name, i) => name !== expected[i])) {
    throw new Error('Unexpected control migration journal');
  }
  const locks = await db('knex_migrations_lock').pluck('is_locked');
  if (locks.length !== 1 || locks[0] == null || Number(locks[0]) !== 0) {
    throw new Error('Control migration lock busy or missing');
  }
}

const nonces = 'auth_message_nonces';
const callbacks = 'cars_project_arc_callbacks';
const fences = 'cars_advertisement_fences';
const operations = 'cars_advertisement_operations';

// One statement per addition, including indexes and the foreign key. MySQL
// can commit DDL independently, so a retry must tolerate any completed subset.
const additions = {
  [nonces]: `CREATE TABLE auth_message_nonces (
    sessionNonce VARCHAR(130) NOT NULL, messageNonce VARCHAR(64) NOT NULL, expiresAt BIGINT NOT NULL,
    PRIMARY KEY (sessionNonce, messageNonce), INDEX idx_auth_message_nonces_expires (expiresAt)
  ) ENGINE=InnoDB DEFAULT CHARACTER SET ascii COLLATE ascii_bin`,
  [callbacks]: `CREATE TABLE cars_project_arc_callbacks (
    project_id INT UNSIGNED NOT NULL PRIMARY KEY, digest VARCHAR(64) NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`,
  [fences]: `CREATE TABLE cars_advertisement_fences (
    network VARCHAR(12) NOT NULL, identity_key VARCHAR(66) NOT NULL, generation VARCHAR(36) NOT NULL,
    PRIMARY KEY (network, identity_key)
  ) ENGINE=InnoDB`,
  source_outpoint: 'ALTER TABLE cars_advertisement_operations ADD COLUMN source_outpoint VARCHAR(80) NULL',
};

export async function requiredChanges(db: Knex): Promise<string[]> {
  await assertLegacyJournal(db);
  const [columns] = await db.raw(
    'SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME ' +
    'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
  const byName = new Map<string, any>(columns.map(row => [row.TABLE_NAME + '.' + row.COLUMN_NAME, row]));
  for (const key of [
    'users.identity_key', 'projects.id', 'projects.deletion_requested_at', 'deploys.status', 'project_admins.project_id',
    'logs.message', 'project_accounting.amount_sats', 'auth_sessions.sessionNonce', 'cars_payment_replay_claims.transaction_id',
    'cars_domain_claims.domain', 'cars_takedown_operations.operation_id', 'cars_advertised_capabilities.capability',
    'cars_advertisement_operations.txid', 'billing_defaults.rate_overrides', 'project_billing.service_credit_sats',
    'billing_actions.request_id', 'billing_sponsors.identity_key',
  ]) {
    if (!byName.has(key)) throw new Error('Missing legacy control column ' + key);
  }
  const missing: string[] = [];
  function column(table: string, name: string, type: string, nullable = false) {
    const key = table + '.' + name;
    const row = byName.get(key);
    // MySQL versions before 8.0.19 include the integer display width.
    if (!row || row.COLUMN_TYPE.replace(/^(bigint|int)\(\d+\)/, '$1') !== type ||
        row.IS_NULLABLE !== (nullable ? 'YES' : 'NO') ||
        (table === nonces && type.startsWith('varchar') && row.COLLATION_NAME !== 'ascii_bin')) {
      throw new Error('Incompatible control column ' + key);
    }
  }
  const keys = {
    [nonces]: ['sessionNonce', 'messageNonce'], [callbacks]: ['project_id'], [fences]: ['network', 'identity_key'],
  };
  for (const [table, primary] of Object.entries(keys)) {
    if (!columns.some(row => row.TABLE_NAME === table)) {
      missing.push(additions[table]);
      continue;
    }
    const [indexes] = await db.raw('SHOW INDEX FROM ??', [table]);
    const pk = indexes.filter(row => row.Key_name === 'PRIMARY').sort((a, b) => a.Seq_in_index - b.Seq_in_index);
    if (pk.length !== primary.length || pk.some((row, i) => row.Column_name !== primary[i] || row.Sub_part != null)) {
      throw new Error('Incompatible control primary key on ' + table);
    }
    if (table === nonces) {
      column(table, 'sessionNonce', 'varchar(130)');
      column(table, 'messageNonce', 'varchar(64)');
      column(table, 'expiresAt', 'bigint');
      if (!indexes.some(row => row.Column_name === 'expiresAt' && Number(row.Seq_in_index) === 1)) {
        throw new Error('Missing control nonce expiry index');
      }
    } else if (table === callbacks) {
      column(table, 'project_id', 'int unsigned');
      column(table, 'digest', 'varchar(64)');
      const [refs] = await db.raw(
        'SELECT r.DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS r ' +
        'JOIN information_schema.KEY_COLUMN_USAGE k USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, TABLE_NAME) ' +
        'WHERE r.CONSTRAINT_SCHEMA = DATABASE() AND r.TABLE_NAME = ? AND k.COLUMN_NAME = ? ' +
        'AND k.REFERENCED_TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME = ? AND k.REFERENCED_COLUMN_NAME = ?',
        [table, 'project_id', 'projects', 'id']);
      if (refs.length !== 1 || refs[0].DELETE_RULE !== 'CASCADE') throw new Error('Incompatible project callback reference');
    } else {
      column(table, 'network', 'varchar(12)');
      column(table, 'identity_key', 'varchar(66)');
      column(table, 'generation', 'varchar(36)');
    }
  }
  if (!byName.has(operations + '.source_outpoint')) missing.push(additions.source_outpoint);
  else column(operations, 'source_outpoint', 'varchar(80)', true);
  return missing;
}

export async function assertControlReady(db: Knex): Promise<void> {
  if ((await requiredChanges(db)).length) throw new Error('Prepare the control schema under the maintenance fence before startup');
}

/** Called under the operator's writer fence, or during first bootstrap. */
export async function prepareControlUpgrade(db: Knex): Promise<void> {
  const missing = await requiredChanges(db);
  for (const statement of missing) await db.raw(statement);
  if (missing.length) await assertControlReady(db);
}

export async function startControlDatabase(db: Knex, paused: boolean): Promise<void> {
  if (!paused && !await db.schema.hasTable('knex_migrations')) {
    const [tables] = await db.raw('SHOW TABLES');
    if (tables.length) throw new Error('Control database has tables without a journal');
    await migrationNames(db);
    await db.migrate.latest();
    return prepareControlUpgrade(db);
  }
  await assertControlReady(db);
}
