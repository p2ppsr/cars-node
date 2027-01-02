const assert = require('node:assert/strict')
const test = require('node:test')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const Knex = require('knex')
const { MerklePath, PrivateKey, Transaction, UnlockingScript, LockingScript } = require('@bsv/sdk')
process.env.LOG_LEVEL = 'silent'
const { AdvertisementReconciler } = require('../dist/src/advertisements/reconciler')
const operations = 'cars_advertisement_operations'

function tx(sequence, previous) {
  const tx = new Transaction(1, [{
    sourceTXID: previous?.id('hex') ?? '00'.repeat(32), sourceOutputIndex: previous ? 0 : 0xffffffff,
    unlockingScript: new UnlockingScript().writeBin([1, 2])
  }], [{ satoshis: 1, lockingScript: LockingScript.fromHex('51') }], sequence)
  tx.merklePath = MerklePath.fromCoinbaseTxidAndHeight(tx.id('hex'), 1)
  return tx
}

test('MySQL: reconcile original paid actions across projection failures and process restarts',
  { skip: !process.env.CARS_BILLING_TEST_PORT, timeout: 30000 }, async t => {
    const port = Number(process.env.CARS_BILLING_TEST_PORT)
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
    const database = 'cars_ops_' + randomUUID().replaceAll('-', '')
    const connection = { host: '127.0.0.1', port, user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const admin = Knex({ client: 'mysql2', connection })
    let db, created = false
    t.after(async () => {
      try { await db?.destroy() } finally {
        try { if (created) await admin.raw('DROP DATABASE ??', [database]) } finally { await admin.destroy() }
      }
    })
    await admin.raw('CREATE DATABASE ??', [database])
    created = true
    db = Knex({
      client: 'mysql2', connection: { ...connection, database },
      migrations: { directory: path.join(__dirname, '../dist/src/migrations') }
    })
    await require('../dist/src/compat/control').startControlDatabase(db, false)
    const desired = { network: 'mainnet', domain: 'https://new.example.com', protocol: 'SHIP', capability: 'tm_example' }
    const ad = (txn, domain) => ({ protocol: desired.protocol, domain, topicOrService: desired.capability,
      outputIndex: 0, beef: txn.toBEEF() })
    const oldTx = tx(1), newTx = tx(2), revokeTx = tx(3, oldTx)
    const old = ad(oldTx, 'https://old.example.com')
    const current = ad(newTx, desired.domain)
    let key = PrivateKey.fromRandom().toHex()
    let creates = 0, revokes = 0, submissions = 0, projected = [old], applied = false
    const engine = {
      async submit() { submissions++; return {} },
      storage: { async doesAppliedTransactionExist(row) {
        assert.deepEqual(row, { topic: 'tm_ship', txid: revokeTx.id('hex') })
        return applied
      } }
    }
    function replacement() {
      const controller = new AdvertisementReconciler(db, engine, key, 'mainnet')
      controller.observedAdvertisements = async () => projected
      controller.desiredAdvertisements = async () => [desired]
      controller.prepareFleetAdvertisements = async () => async () => {
        creates++
        assert.ok(await db(operations).where({ action: 'create', status: 'pending' }).first())
        return { beef: newTx.toBEEF(), topics: ['tm_ship'] }
      }
      controller.advertiserForDomain = async () => ({ async revokeAdvertisements(batch) {
        revokes++
        assert.deepEqual(batch, [old])
        return { beef: revokeTx.toBEEF(), topics: ['tm_ship'] }
      } })
      return controller
    }
    const run = () => replacement().reconcile()
    const pending = async () => assert.match((await run()).error, /awaits reconciliation/)
    await pending()
    await pending()
    projected = [old, ad(tx(5), desired.domain)] // same tuple, unrelated transaction
    await pending()
    assert.deepEqual([creates, revokes, submissions], [1, 0, 1])
    assert.equal((await db(operations).first()).txid, newTx.id('hex'))
    projected = [old, current]
    await pending()
    await pending()
    projected = [current]
    await pending()
    applied = true
    assert.equal((await run()).error, undefined)
    assert.deepEqual([creates, revokes, submissions], [1, 1, 2])
    const rows = await db(operations).orderBy('id')
    assert.deepEqual(rows.map(r => r.status), ['succeeded', 'succeeded'])
    assert.equal(rows[1].source_outpoint, oldTx.id('hex') + '.0')

    projected = []
    // A prior release could mark a paid request failed after losing the
    // response. Recover it only when that exact transaction appears.
    await db(operations).where({ action: 'create' }).update({ status: 'failed' })
    await pending()
    assert.equal(creates, 1)
    projected = [current]
    assert.equal((await run()).error, undefined)

    // A previous leader has read inventory and is preparing its wallet.
    // A replacement completes the issue and clears pending state first.
    projected = []
    assert.match((await run()).error, /Previous advertisement missing/)
    assert.equal(creates, 1)
    key = PrivateKey.fromRandom().toHex()
    const suspended = replacement()
    const ready = Promise.withResolvers()
    const resume = Promise.withResolvers()
    suspended.prepareFleetAdvertisements = async () => {
      ready.resolve()
      await resume.promise
      return async () => { throw new Error('stale preparation reached wallet') }
    }
    const stale = suspended.reconcile()
    await ready.promise
    engine.submit = async () => { submissions++; projected = [current]; return {} }
    assert.equal((await run()).created, 1)
    resume.resolve()
    assert.match((await stale).error, /superseded/)
    assert.deepEqual([creates, revokes, submissions], [2, 1, 3])

    // A submits after losing its lock. B has read the still-empty inventory.
    // A must not be able to resolve the journal under B's generation.
    projected = []
    key = PrivateKey.fromRandom().toHex()
    const submitted = Promise.withResolvers()
    const complete = Promise.withResolvers()
    const inventoryRead = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    engine.submit = async () => {
      submissions++
      submitted.resolve()
      await complete.promise
      projected = [current]
      return {}
    }
    const first = run()
    await submitted.promise
    const next = replacement()
    next.observedAdvertisements = async () => {
      const snapshot = projected
      inventoryRead.resolve()
      await proceed.promise
      return snapshot
    }
    const second = next.reconcile()
    await inventoryRead.promise
    complete.resolve()
    assert.match((await first).error, /superseded/)
    proceed.resolve()
    assert.match((await second).error, /awaits reconciliation/)
    assert.equal((await run()).error, undefined)
    assert.deepEqual([creates, revokes, submissions], [3, 1, 4])

    projected = []
    key = PrivateKey.fromRandom().toHex()
    const walletTimeout = replacement()
    walletTimeout.prepareFleetAdvertisements = async () => async () => { throw new Error('wallet reply lost') }
    assert.equal((await walletTimeout.reconcile()).error, 'wallet reply lost')
    await pending()
    assert.equal((await db(operations).where({ status: 'pending' }).first()).txid, null)
    assert.deepEqual([creates, revokes, submissions], [3, 1, 4])
  })
