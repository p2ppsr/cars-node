const test = require('node:test')
const assert = require('node:assert/strict')
const { randomBytes, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const Knex = require('knex')
const { default: OverlayExpress } = require('@bsv/overlay-express')
const { MerklePath, OverlayAdminTokenTemplate, PrivateKey, ProtoWallet, Transaction, UnlockingScript } = require('@bsv/sdk')
const { configureAdvertisementProvider } = require('../dist/src/advertisements/provider')
const { PassiveAdvertiser } = require('../dist/src/advertisements/passive-advertiser')
const { AdvertisementReconciler } = require('../dist/src/advertisements/reconciler')
const { prepareDiscoveryUpgrade } = require('../dist/src/advertisements/upgrade')
const { installDiscoveryDenylist } = require('../dist/src/discovery-denylist')
const { MaintenanceWorker } = require('../dist/src/maintenance-worker')
const { backgroundMaintenance } = require('../dist/src/background-maintenance')

const sqlPort = process.env.CARS_BILLING_TEST_PORT
const mongoPort = process.env.CARS_MONGO_TEST_PORT
const host = '127.0.0.1'
const domain = 'https://backend.example.com'

// Populate the actual independent stores. Never broadcast, sync or create funded actions.
async function seed(engine, wallet, protocol, capability) {
  const lockingScript = await new OverlayAdminTokenTemplate(wallet).lock(protocol, domain, capability)
  const tx = new Transaction(1, [{
    sourceTXID: '00'.repeat(32), sourceOutputIndex: 0xffffffff,
    unlockingScript: new UnlockingScript().writeBin([1, 2])
  }], [{ satoshis: 1, lockingScript }], 0)
  const txid = tx.id('hex')
  tx.merklePath = MerklePath.fromCoinbaseTxidAndHeight(txid, 1)
  const topic = protocol === 'SHIP' ? 'tm_ship' : 'tm_slap'
  const service = protocol === 'SHIP' ? 'ls_ship' : 'ls_slap'
  await engine.storage.insertOutput({
    txid, topic, outputIndex: 0, satoshis: 1, outputScript: lockingScript.toBinary(),
    beef: tx.toBEEF(), outputsConsumed: [], consumedBy: [], spent: false, score: 1
  })
  await engine.lookupServices[service].outputAdmittedByTopic({
    mode: 'locking-script', txid, topic, outputIndex: 0, lockingScript
  })
  return txid
}

test('real advertisement controller serves maintenance state and reconciles hydrated SHIP and SLAP records',
  { skip: !sqlPort || !mongoPort, timeout: 60000 }, async t => {
    for (const value of [sqlPort, mongoPort]) {
      assert.ok(Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) < 65536)
    }
    const name = 'cars_qa_' + randomUUID().replaceAll('-', '')
    const connection = { host, port: Number(sqlPort), user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const admin = Knex({ client: 'mysql2', connection })
    const key = PrivateKey.fromRandom()
    const server = new OverlayExpress(name, key.toHex(), 'cars-advertisement-controller.cars-operator-system.svc.cluster.local')
    const worker = new MaintenanceWorker(async () => assert.fail('unexpected background work'), 10000)
    let created = false
    t.after(async () => {
      try {
        if (server.mongoDb?.databaseName === name + '_lookup_services') await server.mongoDb.dropDatabase()
      } finally {
        try { await server.close() } finally {
          try { if (created) await admin.raw('DROP DATABASE ??', [name]) } finally { await admin.destroy() }
        }
      }
    })

    const localFetch = globalThis.fetch
    const outbound = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected provider request'))
    const listen = server.app.listen.bind(server.app)
    server.app.listen = (_port, ready) => listen(0, host, ready)
    server.configureNetwork('main')
    configureAdvertisementProvider(server, 'main', {
      TAAL_API_KEY_MAIN: randomBytes(32).toString('hex'),
      ADVERTISEMENT_ARC_CALLBACK_TOKEN: randomBytes(32).toString('base64url')
    })
    await admin.raw('CREATE DATABASE ??', [name])
    created = true
    await server.configureKnex({ client: 'mysql2', connection: { ...connection, database: name } })
    await server.configureMongo('mongodb://' + host + ':' + Number(mongoPort) + '/?directConnection=true')
    assert.equal(server.mongoDb.databaseName, name + '_lookup_services')
    await prepareDiscoveryUpgrade(server.knex, server.mongoDb)
    server.configureEnableGASPSync(true)
    server.configureVerboseRequestLogging(false)
    server.configureEngineParams({
      advertiser: new PassiveAdvertiser(),
      suppressDefaultSyncAdvertisements: true,
      throwOnBroadcastFailure: false,
      syncConfiguration: { tm_ship: 'SHIP', tm_slap: 'SHIP' }
    })
    await server.configureEngine(true)
    const reconciler = new AdvertisementReconciler(server.knex, server.engine, key.toHex(), 'mainnet')
    installDiscoveryDenylist('https://blocked.example.com', reconciler.identityKey, '')
    const maintenance = { ...worker.state, ...backgroundMaintenance(''), nextGaspAt: new Date(Date.now() + 60000).toISOString() }
    server.configureHealth({
      includeDetails: true,
      contextProvider: async () => ({
        serviceType: 'cars-advertisement-controller', network: 'mainnet', identityKey: reconciler.identityKey,
        leader: false, reconciliationEnabled: false, maintenance
      })
    })
    server.enableGASPSync = false
    await server.start()
    if (!server.server.listening) await once(server.server, 'listening')
    const { address, port } = server.server.address()
    assert.equal(address, host)
    const response = await localFetch('http://' + host + ':' + port + '/health', { redirect: 'error' })
    assert.equal(response.status, 200)
    const health = await response.json()
    assert.equal(health.ready, true)
    assert.equal(health.context.serviceType, 'cars-advertisement-controller')
    assert.equal(health.context.identityKey, key.toPublicKey().toString())
    assert.deepEqual(health.context.maintenance, {
      active: false, stopping: false, paused: false, expired: false, nextGaspAt: maintenance.nextGaspAt
    })

    const ready = await localFetch('http://' + host + ':' + port + '/health/ready', { redirect: 'error' })
    assert.equal(ready.status, 200)
    assert.equal((await ready.json()).context, undefined)
    assert.deepEqual(await reconciler.observedAdvertisements(), [])
    const wallet = new ProtoWallet(key)
    const ship = await seed(server.engine, wallet, 'SHIP', 'tm_example')
    const slap = await seed(server.engine, wallet, 'SLAP', 'ls_example')
    const rows = await reconciler.observedAdvertisements()
    assert.deepEqual(rows.map(ad => [ad.protocol, ad.domain, ad.topicOrService, Transaction.fromBEEF(ad.beef).id('hex')]),
      [['SHIP', domain, 'tm_example', ship], ['SLAP', domain, 'ls_example', slap]])
    // A surviving Mongo reference with missing SQL data must not be mistaken for an absent ad.
    await server.knex('outputs').where({ txid: slap }).delete()
    await assert.rejects(reconciler.observedAdvertisements(), /Incomplete SLAP/)
    assert.equal(outbound.mock.callCount(), 0)
  })
