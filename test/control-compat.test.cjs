const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { copyFileSync, mkdtempSync, readdirSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const Knex = require('knex')
const { assertControlReady, prepareControlUpgrade, requiredChanges, startControlDatabase } =
  require('../dist/src/compat/control')

const compiled = join(__dirname, '../dist/src/migrations')
const original = readdirSync(join(__dirname, '../src/migrations')).sort()
const files = suffix => original.map(name => name.replace(/\.ts$/, suffix))

test('control migration inventory stays compatible with the previous server', () => {
  assert.equal(original.length, 10)
  assert.equal(original.at(-1), '2026-12-28-001-billing-controls.ts')
  assert.deepEqual(readdirSync(compiled).sort(), files('.js'))
})

async function fixture(t, suffix) {
  const port = Number(process.env.CARS_BILLING_TEST_PORT)
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536)
  const database = 'cars_control_' + randomUUID().replaceAll('-', '')
  const connection = { host: '127.0.0.1', port, user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
  const admin = Knex({ client: 'mysql2', connection })
  let created = false
  let db
  let directory = compiled
  t.after(async () => {
    if (directory !== compiled) rmSync(directory, { recursive: true, force: true })
    try { await db?.destroy() } finally {
      try { if (created) await admin.raw('DROP DATABASE ??', [database]) } finally { await admin.destroy() }
    }
  })
  // Mirror the production Dockerfile's filename-preserving compatibility copy.
  if (suffix === '.ts') {
    directory = mkdtempSync(join(tmpdir(), 'cars-control-migrations-'))
    for (const name of original) copyFileSync(join(compiled, name.replace(/\.ts$/, '.js')), join(directory, name))
  }
  await admin.raw('CREATE DATABASE ??', [database])
  created = true
  db = Knex({ client: 'mysql2', connection: { ...connection, database }, migrations: { directory } })
  return db
}

async function readOnly(db, work) {
  const sql = []
  const record = query => sql.push(query.sql)
  db.on('query', record)
  try { await work() } finally {
    db.removeListener('query', record)
    assert.ok(sql.length > 0)
    for (const statement of sql) assert.match(statement, /^(SELECT|SHOW)\s/i)
  }
}

const options = { skip: !process.env.CARS_BILLING_TEST_PORT, timeout: 30000 }
for (const suffix of ['.js', '.ts']) {
  test('MySQL ' + suffix + ' control upgrade preserves the journal and supports an old-server restart', options, async t => {
    const db = await fixture(t, suffix)
    const preview = () => startControlDatabase(db, true)
    const restart = () => startControlDatabase(db, false)
    await readOnly(db, () => assert.rejects(preview(), /Missing control migration journal/))
    assert.deepEqual((await db.raw('SHOW TABLES'))[0], [])
    assert.deepEqual((await db.migrate.latest())[1], files(suffix))
    const journal = await db('knex_migrations').orderBy('id')
    const operation = {
      action: 'create', network: 'mainnet', identity_key: '02' + 'cd'.repeat(32),
      protocol: 'SHIP', domain: 'https://example.invalid', capability: 'tm_test', txid: '12'.repeat(32)
    }
    await db('cars_advertisement_operations').insert(operation)
    const before = await db('cars_advertisement_operations').first()
    const steps = await requiredChanges(db)
    assert.equal(steps.length, 4)
    await readOnly(db, async () => {
      await assert.rejects(preview(), /Prepare the control schema/)
      await assert.rejects(restart(), /Prepare the control schema/)
    })
    // Simulate interruption after one auto-committed addition, then retry.
    await db.raw(steps[0])
    await readOnly(db, () => assert.rejects(preview(), /Prepare the control schema/))
    assert.equal((await requiredChanges(db)).length, 3)
    await prepareControlUpgrade(db)
    await readOnly(db, async () => {
      await prepareControlUpgrade(db)
      await assertControlReady(db)
      await preview()
      await restart()
    })
    assert.deepEqual(await db('cars_advertisement_operations').first(), { ...before, source_outpoint: null })
    const fence = { network: operation.network, identity_key: operation.identity_key, generation: randomUUID() }
    await db('cars_advertisement_fences').insert(fence)
    // 257c3733 uses this exact migration list, including the file extension.
    assert.deepEqual((await db.migrate.latest())[1], [])
    await prepareControlUpgrade(db)
    assert.deepEqual(await db('knex_migrations').orderBy('id'), journal)
    assert.deepEqual(await db('cars_advertisement_fences').first(), fence)

    await db('knex_migrations_lock').update({ is_locked: 1 })
    await readOnly(db, () => assert.rejects(preview(), /migration lock busy/))
    await db('knex_migrations_lock').update({ is_locked: 0 })
    await db('knex_migrations').where({ id: journal[0].id }).update({ name: files(suffix === '.ts' ? '.js' : '.ts')[0] })
    await readOnly(db, async () => {
      await assert.rejects(preview(), /Unexpected control migration journal/)
      await assert.rejects(prepareControlUpgrade(db), /Unexpected control migration journal/)
    })
    await db('knex_migrations').where({ id: journal[0].id }).update({ name: journal[0].name })
    await db('knex_migrations').insert({ name: 'unknown' + suffix, batch: 2, migration_time: db.fn.now() })
    await readOnly(db, () => assert.rejects(restart(), /Unexpected control migration journal/))
  })
}

test('MySQL fresh control bootstrap rejects incompatible columns and partial installations', options, async t => {
  const db = await fixture(t, '.js')
  await db.raw('CREATE TABLE unrelated (id INT PRIMARY KEY)')
  await readOnly(db, () => assert.rejects(startControlDatabase(db, false), /tables without a journal/))
  await db.raw('DROP TABLE unrelated')
  await startControlDatabase(db, false)
  assert.deepEqual(await db('knex_migrations').orderBy('id').pluck('name'), files('.js'))
  await db.raw('ALTER TABLE cars_advertisement_operations MODIFY source_outpoint VARCHAR(12) NULL')
  await readOnly(db, async () => {
    await assert.rejects(startControlDatabase(db, true), /Incompatible control column .*source_outpoint/)
    await assert.rejects(prepareControlUpgrade(db), /Incompatible control column .*source_outpoint/)
  })
  await db.raw('ALTER TABLE auth_message_nonces CONVERT TO CHARACTER SET ascii COLLATE ascii_general_ci')
  await readOnly(db, () => assert.rejects(assertControlReady(db), /Incompatible control column .*sessionNonce/))
})
