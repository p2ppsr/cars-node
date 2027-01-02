const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
const Knex = require('knex')
const express = require('express')
const {
  AuthFetch, PrivateKey, ProtoWallet, SessionManager, Transaction, P2PKH, LockingScript, UnlockingScript
} = require('@bsv/sdk')
const { KnexSessionManager } = require('@bsv/wallet-toolbox')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'
delete process.env.MYSQL_DATABASE_URL
delete process.env.CARS_ADVISORY_MYSQL_HOST
process.env.CARS_MAX_PAYMENT_CHUNK_SATS = '10000'
const { installAuthenticatedApi, limitPaymentHeader } = require('../dist/src/auth-sessions')
const { KnexPaymentReplayStore } = require('../dist/src/payment-replay')
const { prepareControlUpgrade, startControlDatabase } = require('../dist/src/compat/control')

async function serve(t, db, wallet, manager, mount) {
  const app = express()
  app.use(express.json(), (req, _res, next) => { req.db = db; next() })
  installAuthenticatedApi(app, db, wallet, manager, 10000)
  mount(app)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

test('only the original 64 KiB payment header budget reaches pricing', () => {
  function check(value) {
    let result
    limitPaymentHeader({ get: () => value }, {
      status(n) { assert.equal(n, 400); return this },
      json(body) { result = body.code }
    }, () => { result = 'next' })
    return result
  }
  assert.equal(check(undefined), 'next')
  assert.equal(check('x'.repeat(65536)), 'next')
  assert.equal(check('x'.repeat(65537)), 'ERR_MALFORMED_PAYMENT')
})

test('ordinary authenticated requests need neither a certificate nor a payment', { timeout: 10000 }, async t => {
  const node = new ProtoWallet(PrivateKey.fromRandom())
  const client = new ProtoWallet(PrivateKey.fromRandom())
  node.internalizeAction = async () => assert.fail('unexpected payment')
  const origin = await serve(t, () => assert.fail('unexpected database access'), node, new SessionManager(),
    app => app.post('/api/v1/read', (req, res) => res.json({
      identity: req.auth.identityKey, amount: req.payment.satoshisPaid
    })))
  const reply = await new AuthFetch(client).fetch(origin + '/api/v1/read', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount: 25 }),
    allowPayments: false, expectedIdentityKey: (await node.getPublicKey({ identityKey: true })).publicKey
  })
  assert.equal(reply.status, 200)
  assert.deepEqual(await reply.json(), {
    identity: (await client.getPublicKey({ identityKey: true })).publicKey, amount: 0
  })
})

// Same disposable loopback-only opt-in as billing-controls.test.cjs.
// No application DB credentials, hosted wallets, processor calls or real funds.
test('MySQL: retain sessions, share claims and credit distinct synthetic top-ups once across restarts',
  { skip: !process.env.CARS_BILLING_TEST_PORT, timeout: 30000 }, async t => {
    const port = Number(process.env.CARS_BILLING_TEST_PORT)
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
    const schema = 'cars_session_test_' + randomUUID().replaceAll('-', '')
    const connection = { host: '127.0.0.1', port, user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const root = Knex({ client: 'mysql2', connection })
    const replicas = []
    await root.raw('CREATE DATABASE ??', [schema])
    t.after(async () => {
      await Promise.all(replicas.map(db => db.destroy()))
      try { await root.raw('DROP DATABASE IF EXISTS ??', [schema]) } finally { await root.destroy() }
    })
    for (let i = 0; i < 2; i++) replicas.push(Knex({
      client: 'mysql2', connection: { ...connection, database: schema },
      migrations: { directory: path.join(__dirname, '../dist/src/migrations') }
    }))
    const [db, peer] = replicas
    const [a, b] = replicas.map(pool => new KnexSessionManager(pool, { maxInitialRequestNoncesPerIdentity: 256 }))
    await db.migrate.up({ name: '2024-12-11-001-initial.js' })
    await db.migrate.up({ name: '2026-07-26-001-auth-sessions.js' })
    const sessionNonce = 'ab'.repeat(32)
    const now = Date.now()
    await db('auth_sessions').insert({ sessionNonce, isAuthenticated: true, lastUpdate: now, expiresAt: now + 60000 })
    await db.migrate.latest()
    await prepareControlUpgrade(db)
    assert.equal((await b.getSession(sessionNonce)).isAuthenticated, true)
    assert.equal(await a.claimMessageNonce(sessionNonce, 'Cd'.repeat(32)), true)
    assert.equal(await b.claimMessageNonce(sessionNonce, 'cd'.repeat(32)), true)
    const identity = '02' + '11'.repeat(32)
    assert.equal(await a.claimInitialRequestNonce(identity, 'ef'.repeat(32)), true)
    assert.equal(await b.claimInitialRequestNonce(identity, 'ef'.repeat(32)), false)
    assert.deepEqual((await peer.migrate.latest())[1], [])
    await prepareControlUpgrade(db)
    assert.equal(await a.claimInitialRequestNonce(identity, 'ef'.repeat(32)), false)
    // A sliding session can outlive the expiry recorded for its first message.
    await db('auth_message_nonces').update({ expiresAt: now - 1 })
    await a.pruneExpiredSessions()
    assert.equal(await b.claimMessageNonce(sessionNonce, 'Cd'.repeat(32)), false)
    assert.equal((await db('auth_message_nonces')).length, 2)
    await db('auth_sessions').where({ sessionNonce }).update({ expiresAt: now - 1 })
    assert.equal(await b.pruneExpiredSessions(), 1)
    assert.equal((await db('auth_message_nonces')).length, 0)

    // The SDK, authenticated HTTP, payment middleware, project routes and
    // SQL transactions are real. Only wallet funding and delivery are simulated.
    const buyer = new ProtoWallet(PrivateKey.fromRandom())
    const merchant = new ProtoWallet(PrivateKey.fromRandom())
    const owner = (await buyer.getPublicKey({ identityKey: true })).publicKey
    const expectedIdentityKey = (await merchant.getPublicKey({ identityKey: true })).publicKey
    const projectId = 'cd'.repeat(16)
    await db('users').insert({ identity_key: owner, email: 'fixture@example.test' })
    const [id] = await db('projects').insert({ project_uuid: projectId, name: 'fixture', network: 'mainnet', balance: 10 })
    await db('project_admins').insert({ project_id: id, identity_key: owner })
    let preparations = 0
    let submissions = 0
    const credited = new Set()
    let txid
    buyer.abortAction = async () => assert.fail('unexpected cancellation')
    buyer.createAction = async args => {
      if (args.options?.sendWith) {
        assert.deepEqual(args.options.sendWith, [txid])
        submissions++
        return { sendWithResults: [{ txid, status: 'unproven' }] }
      }
      preparations++
      assert.equal(args.options.noSend, true)
      const [output] = args.outputs
      assert.equal(output.satoshis, 25)
      const ancestor = new Transaction(1, [], [{
        satoshis: 100, lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toPublicKey().toAddress())
      }])
      const payment = new Transaction()
      payment.addInput({ sourceTransaction: ancestor, sourceOutputIndex: 0, unlockingScript: new UnlockingScript() })
      payment.addOutput({ satoshis: output.satoshis, lockingScript: LockingScript.fromHex(output.lockingScript) })
      txid = payment.id('hex')
      return { txid, tx: payment.toAtomicBEEF() }
    }
    merchant.internalizeAction = async args => {
      assert.equal(Transaction.fromAtomicBEEF(args.tx).id('hex'), txid)
      assert.equal(args.outputs[0].paymentRemittance.senderIdentityKey, owner)
      const isMerge = credited.has(txid)
      credited.add(txid)
      return { accepted: true, isMerge }
    }
    const origins = []
    for (const pool of replicas) {
      origins.push(await serve(t, pool, merchant, new KnexSessionManager(pool), app => {
        app.use('/api/v1', require('../dist/src/routes').default)
      }))
    }
    const pay = '/api/v1/project/' + projectId + '/pay'
    let calls = 0
    let original
    let paidReplica
    const alternate = async (url, init) => {
      const replica = calls++ % 2
      const { pathname, search } = new URL(String(url))
      const header = new Headers(init.headers).get('x-bsv-payment')
      if (header) { original = header; paidReplica = replica }
      return fetch(origins[replica] + pathname + search, init)
    }
    const auth = new AuthFetch(buyer, undefined, undefined, undefined, {}, alternate)
    const post = (amount, allowPayments = false) => ({
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount }), allowPayments, expectedIdentityKey
    })
    const quote = await auth.fetch(origins[0] + pay + '/quote', post(25))
    assert.equal(quote.status, 200)
    assert.equal((await quote.json()).data.maxAmount, 10000)
    assert.equal((await auth.fetch(origins[0] + pay, post(10001))).status, 400)
    await db('project_billing').insert({ project_id: id, disabled: true, rate_overrides: '{}' })
    const disabled = await auth.fetch(origins[0] + pay, post(25))
    assert.equal(disabled.status, 409)
    assert.equal((await disabled.json()).code, 'CARS_BILLING_DISABLED')
    await db('project_billing').where({ project_id: id }).update({ disabled: false })
    const challenge = await auth.fetch(origins[0] + pay, post(25))
    assert.equal(challenge.status, 402)
    assert.equal(challenge.headers.get('x-bsv-payment-transports'), 'header')
    assert.equal(preparations, 0)
    const accepted = await auth.fetch(origins[0] + pay, post(25, true))
    assert.equal(accepted.status, 200)
    assert.equal((await accepted.json()).data.balance, 35)
    assert.ok(original)
    const first = txid
    await startControlDatabase(peer, true)
    await startControlDatabase(db, false)
    const repeat = post(25)
    repeat.headers['x-bsv-payment'] = original
    const duplicate = await new AuthFetch(buyer).fetch(origins[1 - paidReplica] + pay, repeat)
    assert.equal(duplicate.status, 409)
    assert.equal((await duplicate.json()).code, 'ERR_PAYMENT_REPLAYED')
    assert.deepEqual([preparations, submissions, credited.size], [1, 1, 1])
    const next = await auth.fetch(origins[0] + pay, post(25, true))
    assert.equal(next.status, 200)
    assert.equal((await next.json()).data.balance, 60)
    assert.notEqual(txid, first)
    assert.deepEqual([preparations, submissions, credited.size], [2, 2, 2])
    const store = new KnexPaymentReplayStore(peer)
    assert.equal(await store.claim(first), false)
    assert.equal(await store.claim(txid), false)
    const rows = await peer('project_accounting').where({ project_id: id }).orderBy('id')
    assert.deepEqual(rows.map(r => [r.type, Number(r.amount_sats), Number(r.balance_after)]),
      [['credit', 25, 35], ['credit', 25, 60]])
    assert.equal(Number((await peer('projects').where({ id }).first()).balance), 60)
  })
