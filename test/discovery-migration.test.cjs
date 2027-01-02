const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const test = require('node:test')
const Knex = require('knex')
const { MongoClient } = require('mongodb')
const { KnexStorage, KnexStorageMigrations } = require('@bsv/overlay')
const { SHIPStorage, SLAPStorage } = require('@bsv/overlay-discovery-services')
const { assertDiscoveryUpgradeSafe, prepareDiscoveryUpgrade } = require('../dist/src/advertisements/upgrade')

const fresh = { schema: { hasTable: async () => false } }
const shipKey = { identityKey: 1, domain: 1, topic: 1 }
const slapKey = { identityKey: 1, domain: 1, service: 1 }

test('startup reuses full unique indexes by key, refuses partial coverage and never requests deletion', async () => {
  const indexed = extra => ({ collection: name => ({
    indexes: async () => [{ key: name === 'shipRecords' ? shipKey : slapKey, name: 'custom', unique: true, ...extra }]
  }) })
  await prepareDiscoveryUpgrade(fresh, indexed({}))
  for (const invalid of [{ sparse: true }, { partialFilterExpression: {} }, { unique: false },
    { expireAfterSeconds: 60 }, { collation: { locale: 'en' } }]) {
    await assert.rejects(prepareDiscoveryUpgrade(fresh, indexed(invalid)), /incompatible shipRecords/)
  }
  const race = { collection: () => ({
    indexes: async () => [],
    aggregate: () => ({ toArray: async () => [] }),
    createIndex: async () => { throw new Error('duplicate during index build') }
  }) }
  await assert.rejects(prepareDiscoveryUpgrade(fresh, race), /duplicate during index build/)
})

// Overlay Express uses positional names. Overlay 2.3.0 shipped the first nine
// migrations, with the same MySQL DDL as the first nine in this release.
function migrate(db, count) {
  const steps = KnexStorageMigrations.default.slice(0, count)
  return db.migrate.latest({ migrationSource: {
    getMigrations: async () => steps,
    getMigrationName: step => step.name ?? 'Migration at index ' + steps.indexOf(step),
    getMigration: async step => step
  } })
}

const sqlPort = process.env.CARS_BILLING_TEST_PORT
const mongoPort = process.env.CARS_MONGO_TEST_PORT
const name = () => 'cars_discovery_' + randomUUID().replaceAll('-', '')
function testPort(value) {
  const port = Number(value)
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
  return port
}
const txid = 'a1'.repeat(32)
const output = { txid, topic: 'tm_ship', outputIndex: 0, outputScript: Buffer.from([81]),
  consumedBy: '[]', outputsConsumed: '[]', satoshis: 1, score: 1234567890000 }

test('MySQL preserves topical data and replay state through upgrade and snapshot recovery',
  { skip: !sqlPort, timeout: 60000 }, async t => {
    const connection = { host: '127.0.0.1', user: 'root', port: testPort(sqlPort),
      password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const admin = Knex({ client: 'mysql2', connection })
    const instances = []
    t.after(async () => {
      try {
        for (const { db, database } of instances) {
          await db.destroy()
          await admin.raw('DROP DATABASE ??', [database])
        }
      } finally { await admin.destroy() }
    })
    async function previousVersion() {
      const database = name()
      await admin.raw('CREATE DATABASE ??', [database])
      const db = Knex({ client: 'mysql2', connection: { ...connection, database } })
      instances.push({ db, database })
      await migrate(db, 9)
      return db
    }
    const db = await previousVersion()
    const mongo = { collection: () => { throw new Error('SQL must be checked first') } }
    for (const [table, row] of [['outputs', output], ['applied_transactions', { txid, topic: 'tm_ship' }]]) {
      await db(table).insert([row, row])
      await assert.rejects(assertDiscoveryUpgradeSafe(db, mongo), new RegExp('Duplicate ' + table))
      const rows = await db(table).orderBy('id')
      assert.equal(rows.length, 2)
      // Only remove this test's deliberately duplicated fixture.
      await db(table).where({ id: rows[1].id }).delete()
    }
    await db('outputs').insert({ ...output, topic: 'tm_slap', spent: true })
    await db('transactions').insert({ txid, beef: Buffer.from([1, 2, 3]) })
    const snapshot = {}
    for (const table of ['outputs', 'transactions', 'applied_transactions']) {
      snapshot[table] = await db(table).orderBy('id')
    }
    const empty = { collection: () => ({ indexes: async () => [], aggregate: () => ({ toArray: async () => [] }) }) }
    await assertDiscoveryUpgradeSafe(db, empty)
    await migrate(db)
    // A plain rollback to the previous binary is unsafe after these migrations.
    await assert.rejects(migrate(db, 9), /missing: Migration at index 9/)
    assert.deepEqual((await migrate(db))[1], [])
    for (const [table, rows] of Object.entries(snapshot)) {
      const expected = table === 'outputs' ? rows.map(r => ({ ...r, spentBy: null })) : rows
      assert.deepEqual(await db(table).orderBy('id'), expected)
    }
    const store = new KnexStorage(db)
    const spender = 'b2'.repeat(32)
    await store.withSubmissionTransaction(async () => {
      assert.equal(await store.claimAppliedTransaction({ txid, topic: 'tm_ship' }), false)
    })
    await store.markUTXOAsSpent(txid, 0, 'tm_ship', spender)
    await store.markUTXOAsSpent(txid, 0, 'tm_ship', spender)
    await assert.rejects(store.markUTXOAsSpent(txid, 0, 'tm_ship', 'c3'.repeat(32)), /unspent/)
    await assert.rejects(store.markUTXOAsSpent(txid, 0, 'tm_slap', spender), /unspent/)
    await db('outputs').insert({ ...output, outputIndex: 1, satoshis: 3000000000 })
    assert.equal((await store.findOutput(txid, 1, 'tm_ship')).satoshis, 3000000000)
    // Never downgrade a data-bearing database. Verify the pre-write snapshot
    // in a second isolated schema without disturbing post-cutover records.
    const restored = await previousVersion()
    for (const [table, rows] of Object.entries(snapshot)) {
      await restored(table).insert(rows)
      assert.deepEqual(await restored(table).orderBy('id'), rows)
    }
    assert.equal((await db('outputs').where({ topic: 'tm_ship', outputIndex: 0 }).first()).spentBy, spender)
  })

test('MongoDB preserves SHIP and SLAP originals through index setup, restart and restore',
  { skip: !mongoPort, timeout: 30000 }, async t => {
    const client = new MongoClient('mongodb://127.0.0.1:' + testPort(mongoPort), { directConnection: true })
    const db = client.db(name())
    const restored = client.db(name())
    t.after(async () => {
      try { await db.dropDatabase(); await restored.dropDatabase() } finally { await client.close() }
    })
    const ad = { txid, outputIndex: 0, identityKey: '02' + '11'.repeat(32), domain: 'https://example.org',
      createdAt: new Date() }
    const fixtures = [['shipRecords', { ...ad, topic: 'tm_ship' }, SHIPStorage],
      ['slapRecords', { ...ad, service: 'ls_slap' }, SLAPStorage]]
    const snapshot = {}
    for (const [collection, row] of fixtures) {
      const records = db.collection(collection)
      await records.insertMany([{ ...row }, { ...row, outputIndex: 1 }])
      const before = await records.find().sort({ _id: 1 }).toArray()
      await assert.rejects(prepareDiscoveryUpgrade(fresh, db), new RegExp('Duplicate ' + collection))
      assert.deepEqual(await records.find().sort({ _id: 1 }).toArray(), before)
      assert.equal((await db.collection('shipRecords').indexes()).length, 1)
      await records.deleteOne({ outputIndex: 1 })
      snapshot[collection] = await records.find().toArray()
      await restored.collection(collection).insertMany(snapshot[collection])
    }
    for (const target of [db, restored]) {
      await prepareDiscoveryUpgrade(fresh, target)
      for (const [collection, row, Storage] of fixtures) {
        const storage = new Storage(target)
        await storage.ensureIndexes()
        assert.deepEqual(await storage.findRecord({ identityKey: row.identityKey, limit: 500, skip: 0, sortOrder: 'asc' }),
          [{ txid, outputIndex: 0 }])
        await assert.rejects(target.collection(collection).insertOne({ ...row, outputIndex: 1 }), { code: 11000 })
        assert.deepEqual(await target.collection(collection).find().toArray(), snapshot[collection])
      }
      assert.deepEqual(await assertDiscoveryUpgradeSafe(fresh, target), [])
    }
  })
