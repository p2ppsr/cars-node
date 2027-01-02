const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const express = require('express')
const Knex = require('knex')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'
delete process.env.MYSQL_DATABASE_URL
const { canUpload, effectiveRates, fundingExempt, getPolicy, guardTopUp, meterProject, policy, quote, sponsorNewProject } = require('../dist/src/billing-policy')
const { runBillingAdmin } = require('../dist/src/tools/billing-admin')

const unit = {cpu: 1, mem: 0, net: 0, disk: 0}
const base = {cpu: 1000, mem: 500, net: 200, disk: 10}
const projectId = 'ab'.repeat(16)
const owner = '02' + '11'.repeat(32)
const other = '02' + '22'.repeat(32)
const command = (action, fields) => ({
  action, actor: 'test', reason: 'billing test', requestId: randomUUID(), ...fields,
})

test('normal metering preserves per-resource rounding, applies project > node > environment', () => {
  const rates = effectiveRates(base, { mem: 30 })
  assert.deepEqual(rates, { ...base, mem: 30 })
  const m = quote({ cpu: 0.0001, mem: 0.041, net: 0.1, disk: 0.12 }, rates, policy())
  assert.deepEqual([m.cpuCost, m.memCost, m.netCost, m.diskCost], [1, 2, 20, 2])
  assert.equal(m.grossSats, 25)
  assert.equal(m.billedSats, 25)
  assert.equal(m.rates.MEM_RATE_PER_GB_5MIN, 30)
  assert.throws(() => quote({ ...unit, cpu: -1 }, base, policy()), /Invalid usage/)
  assert.throws(() => quote({ ...unit, mem: Infinity }, base, policy()), /Invalid usage/)
  assert.throws(() => quote({ ...unit, cpu: 1e10 }, base, policy()), /integer/)
})

test('fractional discounts accumulate and service credits apply after discount without changing cash', () => {
  let p = { ...policy(), discountBps: 1000, serviceCreditSats: 3 }
  let billed = 0, discounts = 0, credit = 0
  for (let i = 0; i < 10; i++) {
    const m = quote(unit, unit, p)
    billed += m.billedSats
    discounts += m.discountSats
    credit += m.serviceCreditUsedSats
    p = { ...p, discountRemainder: m.discountRemainder, serviceCreditSats: m.serviceCreditAfterSats }
  }
  assert.deepEqual({ billed, discounts, credit }, { billed: 6, discounts: 1, credit: 3 })
  assert.equal(p.discountRemainder, 0)
  const disabled = { ...p, disabled: true, serviceCreditSats: 100, discountRemainder: 789 }
  const m = quote(unit, base, disabled)
  assert.equal(m.grossSats, 1000)
  assert.equal(m.billedSats, 0)
  assert.equal(m.serviceCreditAfterSats, 100)
  assert.equal(m.discountRemainder, 789)
})

test('upload and funding eligibility distinguish full relief, credit, and partial discounts', () => {
  const zero = { cpu: 0, mem: 0, disk: 0, net: 0 }
  assert.equal(fundingExempt(policy(), zero), true)
  assert.equal(fundingExempt(policy(), unit), false)
  for (const change of [{ disabled: true }, { serviceCreditSats: 1 }, { discountBps: 10000 }]) {
    assert.equal(fundingExempt({ ...policy(), ...change }, base), true)
  }
  assert.equal(fundingExempt({ ...policy(), discountBps: 9999 }, base), false)
})

test('invalid operator commands rejected before transactions or a partial batch', async () => {
  let writes = 0
  const db = { transaction() { writes++ } }
  for (const bad of [
    { action: 'unknown' }, { action: 'inspect', enabled: true },
    command('policy', { projectId, disabled: 'false' }), command('policy', { projectId, discountBps: 10001 }),
    command('policy', { projectId, requireAdmin: 'missing', disabled: true }),
    command('policy', { projectId, rates: {} }), command('policy', { projectId, rates: { cpu: 1.5 } }),
    command('defaults', { rates: { cpu: -1 } }), command('defaults', { rates: { cpu: 1e12 } }),
    command('defaults', { rates: { invalid: 1 } }), command('defaults', { rates: { cpu: '1' } }),
    command('credit', { projectId, amountSats: 0 }), command('credit', { projectId, amountSats: 1e15 }),
    command('credit', { projectId, amountSats: 1, actor: '' }),
    command('credit', { projectId, amountSats: 1, requestId: 'provision:reserved' }),
    command('sponsor', { identityKey: 'unknown', enabled: true }),
  ]) {
    await assert.rejects(runBillingAdmin(db, [command('defaults', { rates: base }), bad]))
  }
  assert.equal(writes, 0)
})

// Opt in with a disposable, loopback-only MySQL test server. Never reads the application DB URL.
test('MySQL: migration, admin policy, immutable retries, concurrent metering and authorized creation',
  { skip: !process.env.CARS_BILLING_TEST_PORT, timeout: 30000 }, async t => {
    const port = Number(process.env.CARS_BILLING_TEST_PORT)
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536)
    const schema = 'cars_billing_test_' + randomUUID().replaceAll('-', '')
    const connection = { host: '127.0.0.1', port, user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const root = Knex({ client: 'mysql2', connection })
    await root.raw('CREATE DATABASE ??', [schema])
    const db = Knex({ client: 'mysql2', connection: { ...connection, database: schema },
      migrations: { directory: require('node:path').join(__dirname, '../dist/src/migrations') } })
    t.after(async () => {
      await db.destroy()
      try { await root.raw('DROP DATABASE ??', [schema]) } finally { await root.destroy() }
    })
    await require('../dist/src/compat/control').startControlDatabase(db, false)
    const migration = require('../dist/src/migrations/2026-12-28-001-billing-controls')
    await migration.up(db)
    await db('users').insert([owner, other].map(identity_key => ({ identity_key, email: 'fixture@example.test' })))
    const [id] = await db('projects').insert({project_uuid: projectId, name: 'fixture', network: 'mainnet', balance: -7})
    const [sibling] = await db('projects').insert({project_uuid: 'aa'.repeat(16), name: 'sibling', network: 'mainnet', balance: 5000})
    await db('project_admins').insert({ project_id: id, identity_key: owner })
    const guard = async who => {
      const req = { db, auth: { identityKey: who }, params: { projectId } }
      let code = 0
      const res = {status(n) { code = n; return this }, json() {}}
      await guardTopUp(req, res, () => { code = 200 })
      return code
    }
    const admin = cmd => runBillingAdmin(db, cmd)
    const inspect = () => admin({ action: 'inspect', projectId })
    assert.equal(await guard(owner), 200)
    assert.equal(await guard(other), 403)
    assert.equal(await canUpload(db, { id, balance: -7 }), false)
    const disable = command('policy', { projectId, requireAdmin: owner, disabled: true, rates: { cpu: 9 }, discountBps: 5000 })
    await assert.rejects(admin([disable, command('policy', { projectId, requireAdmin: other, disabled: true })]), /administrator/)
    assert.equal((await inspect()).disabled, false)
    await admin([command('defaults', { rates: base }), disable])
    assert.equal((await admin(disable)).replayed, true)
    assert.equal(await guard(owner), 409)
    assert.equal(await canUpload(db, { id, balance: -7 }), true)
    const credit = command('credit', { projectId, amountSats: 7 })
    const retries = await Promise.all([admin(credit), admin(credit), admin(credit)])
    assert.equal(retries.filter(r => r.replayed).length, 2)
    await assert.rejects(admin({ ...credit, amountSats: 8 }), /Conflicting/)
    assert.equal((await inspect()).serviceCreditSats, 7)
    const exempt = await meterProject(db, id, unit)
    assert.equal(exempt.metadata.grossSats, 9)
    assert.equal(exempt.metadata.billedSats, 0)
    assert.equal(exempt.newBalance, -7)
    assert.equal((await inspect()).serviceCreditSats, 7)
    assert.equal((await meterProject(db, sibling, unit)).newBalance, 4000)
    const resume = command('policy', { projectId, disabled: false })
    await admin(resume)
    assert.equal(await guard(owner), 200)
    assert.equal(await canUpload(db, { id, balance: -7 }), true)
    const windows = await Promise.all([meterProject(db, id, unit), meterProject(db, id, unit)])
    assert.equal(windows.reduce((n, r) => n + r.metadata.serviceCreditUsedSats, 0), 7)
    assert.equal((await inspect()).balance, -9)
    assert.equal(await canUpload(db, { id, balance: -9 }), false)
    const ledger = await db('project_accounting').where({ project_id: id }).orderBy('id')
    assert.deepEqual(ledger.map(r => Number(r.amount_sats)), [0, 0, 0, 2])
    assert.equal(ledger[0].metadata.kind, 'service_credit')
    assert.equal(ledger[1].metadata.disabled, true)
    assert.equal(ledger[3].metadata.serviceCreditAfterSats, 0)
    await admin(command('policy', { projectId, rates: { cpu: null } }))
    assert.equal((await inspect()).rates.cpu, 1000)
    await admin(command('defaults', { rates: { cpu: 111 } }))
    assert.equal((await inspect()).rates.cpu, 111)
    await db('projects').where({ id: sibling }).update({ deletion_requested_at: db.fn.now() })
    assert.equal(await meterProject(db, sibling, unit), undefined)
    await assert.rejects(admin(command('credit', { projectId: 'aa'.repeat(16), amountSats: 1 })), /deleting/)

    const app = express()
    const lifecycle = require('../dist/src/namespace-lifecycle')
    const ensured = t.mock.method(lifecycle, 'ensureProjectNamespace', async () => {})
    t.mock.method(lifecycle, 'deleteProjectNamespace', async () => {})
    app.use(express.json())
    let receipt
    app.use((req, _res, next) => { req.auth = {identityKey: owner}; req.db = db; req.payment = receipt; next() })
    app.use('/project', require('../dist/src/routes/projects').default)
    const server = app.listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => server.close(resolve)))
    await once(server, 'listening')
    async function request(path, body) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/project/' + path, {
        method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      })
      return { status: response.status, data: await response.json() }
    }
    assert.equal((await request(projectId + '/pay', {amount: 50})).status, 402)
    assert.equal((await inspect()).balance, -9)
    const sponsored = { name: 'Create', billingProfile: 'bitgenius-create' }
    assert.equal((await request('create', sponsored)).status, 403)
    assert.equal((await request('create', { ...sponsored, billingProfile: 'other' })).status, 400)
    assert.equal(ensured.mock.callCount(), 0)
    await admin(command('sponsor', {identityKey: owner, enabled: true}))
    const fresh = await request('create', sponsored)
    assert.equal(fresh.status, 200)
    assert.equal(fresh.data.billingDisabled, true)
    const narrow = await request(fresh.data.projectId + '/info', { view: 'publication' })
    assert.equal(narrow.data.billing.disabled, true)
    assert.equal(narrow.data.billing.fundingExempt, true)
    assert.equal(narrow.data.billing.balance, 0)
    const normal = await request('create', { name: 'Create', disabled: true, billingDisabled: true })
    assert.equal(normal.data.billingDisabled, false)
    receipt = { accepted: true, satoshisPaid: 10 }
    assert.equal((await request(normal.data.projectId + '/pay', { amount: 11 })).status, 402)
    assert.equal((await request(normal.data.projectId + '/pay', { amount: 10 })).data.balance, 10)
    receipt = undefined
    await admin(command('sponsor', {identityKey: owner, enabled: false}))
    await assert.rejects(db.transaction(trx => sponsorNewProject(trx, sibling, 'aa'.repeat(16), owner)), /authorization changed/)
    assert.equal((await request('create', sponsored)).status, 403)
    assert.equal((await admin({action:'inspect', projectId: fresh.data.projectId})).disabled, true)
    await assert.rejects(migration.down(db), /discard/)
    await db('projects').where({ id }).delete()
    assert.equal((await getPolicy(db, id)).disabled, false)
    assert.equal((await admin(credit)).replayed, true)
  })
