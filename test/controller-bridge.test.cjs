const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { join } = require('node:path')
const Knex = require('knex')
const { MongoClient } = require('mongodb')
const { PrivateKey } = require('@bsv/sdk')
const { KnexStorageMigrations } = require('@bsv/overlay')
const { default: OverlayExpress } = require('@bsv/overlay-express')
const { inspectDiscovery, prepareDiscoveryBridge, usePreparedDiscoveryJournal } = require('../dist/src/compat/discovery')
const { PassiveAdvertiser } = require('../dist/src/advertisements/passive-advertiser')
const { CARS_BILLING_TEST_PORT: port, CARS_MONGO_TEST_PORT: mongoPort } = process.env

test('controller preview needs a prepared schema and leaves original journals restartable',
  { skip: !port || !mongoPort, timeout: 45000 }, async t => {
    for (const value of [port, mongoPort]) assert.ok(Number.isInteger(+value) && +value > 0 && +value <= 65535)
    const host = '127.0.0.1'
    const name = 'cars_' + randomUUID().replaceAll('-', '')
    const connection = { host, port: +port, user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const admin = Knex({ client: 'mysql2', connection })
    const mongoUrl = 'mongodb://' + host + ':' + Number(mongoPort) + '/?directConnection=true'
    const client = new MongoClient(mongoUrl)
    const mongo = client.db(name + '_lookup_services')
    const config = { client: 'mysql2', connection: { ...connection, database: name } }
    const sql = Knex(config)
    let created = false
    t.after(async () => {
      try { await mongo.dropDatabase() } finally {
        try { await Promise.all([client.close(), sql.destroy()])
          if (created) await admin.raw('DROP DATABASE ??', [name])
        } finally { await admin.destroy() }
      }
    })
    await admin.raw('CREATE DATABASE ??', [name])
    created = true
    await assert.rejects(inspectDiscovery(sql, mongo, true), /bootstrap/)
    assert.equal((await sql.raw('SHOW TABLES'))[0].length, 0)
    const legacy = process.env.CARS_LEGACY_TEST_MODULES
    const steps = legacy
      ? require(join(legacy, '@bsv/overlay')).KnexStorageMigrations.default
      : KnexStorageMigrations.default.slice(0, 9)
    assert.equal(steps.length, 9)
    const previous = () => sql.migrate.latest({ migrationSource: {
      getMigrations: async () => steps,
      getMigrationName: step => 'Migration at index ' + steps.indexOf(step),
      getMigration: async step => step
    } })
    await previous()
    const journal = () => sql('knex_migrations').orderBy('id')
    const original = await journal()
    await assert.rejects(inspectDiscovery(sql, mongo, true), /Prepare the discovery/)
    await prepareDiscoveryBridge(sql, mongo, false)
    assert.deepEqual(await journal(), original)
    assert.equal(await sql.schema.hasColumn('outputs', 'spentBy'), false)
    assert.equal((await mongo.listCollections().toArray()).length, 0)
    // Simulate a terminated preparation after the first auto-committed index.
    await sql.schema.alterTable('outputs', table => {
      table.unique(['txid', 'outputIndex', 'topic'], 'uq_outputs_txid_output_index_topic')
    })
    const data = { txid: 'f1'.repeat(32), outputIndex: 1, topic: 'tm_ship', satoshis: 1, spent: false }
    await sql('outputs').insert(data)
    await assert.rejects(prepareDiscoveryBridge(sql, mongo, true), /empty shipRecords/)
    await mongo.collection('shipRecords').insertOne({ ...data, domain: 'https://example.com' })
    await prepareDiscoveryBridge(sql, mongo, true)
    await prepareDiscoveryBridge(sql, mongo, true)
    const schema = await inspectDiscovery(sql, mongo, true)
    assert.equal(schema, 'prepared')
    assert.throws(() => usePreparedDiscoveryJournal({ migrationsToRun: steps }, schema), /Unexpected controller/)
    const key = PrivateKey.fromRandom().toHex()
    const fetchLocal = globalThis.fetch
    const outbound = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected remote request'))
    async function preview(Server, modern) {
      const server = new Server(name, key, 'controller.example.com')
      const listen = server.app.listen.bind(server.app)
      server.app.listen = (_port, ready) => listen(0, host, ready)
      try {
        server.configureNetwork('main')
        await server.configureKnex(config)
        await server.configureMongo(mongoUrl)
        server.configureEnableGASPSync(false)
        server.configureEngineParams({ advertiser: new PassiveAdvertiser(), suppressDefaultSyncAdvertisements: true })
        await server.configureEngine(true)
        if (modern) usePreparedDiscoveryJournal(server, schema)
        await server.start()
        if (!server.server.listening) await once(server.server, 'listening')
        const { address, port } = server.server.address()
        assert.equal(address, host)
        const response = await fetchLocal('http://' + host + ':' + port + '/health/ready')
        assert.equal(response.status, 200)
        assert.equal((await response.json()).ready, true)
      } finally { await server.close() }
      assert.deepEqual(await journal(), original)
      assert.deepEqual(await sql('outputs').select(Object.keys(data)), [{ ...data, spent: 0 }])
    }
    await preview(OverlayExpress, true)
    if (legacy) await preview(require(join(legacy, '@bsv/overlay-express')).default, false)
    else assert.deepEqual((await previous())[1], [])
    await preview(OverlayExpress, true)
    assert.equal(outbound.mock.callCount(), 0)
    await sql('knex_migrations').where('name', 'Migration at index 6').update({ name: 'unexpected' })
    await assert.rejects(inspectDiscovery(sql, mongo, true), /journal/)
  })
