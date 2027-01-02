const assert = require('node:assert/strict')
const { once } = require('node:events')
const test = require('node:test')
const express = require('express')
process.env.LOG_LEVEL = 'silent'
process.env.NODE_ENV = 'test'
delete process.env.MYSQL_DATABASE_URL
const health = require('../dist/src/health')
const router = require('../dist/src/routes/projects').default

const id = 'ab'.repeat(16)
const account = 'synthetic-test-account'
const project = {
  id: 7, project_uuid: id, name: 'A project', network: 'mainnet', balance: '10000.125',
  frontend_custom_domain: 'example.test', backend_custom_domain: null,
  web_ui_config: '{"title":"normal"}', engine_config: {example: true},
  private_key: 'unused', admin_bearer_token: 'unused'
}

async function fixture(t) {
  const app = express()
  app.use(express.json())
  const records = {
    users: { identity_key: account }, projects: { ...project },
    billing_defaults: { id: 1, rate_overrides: { cpu: 1, mem: 2, disk: 3, net: 4 } },
    project_admins: { project_id: project.id, identity_key: account }
  }
  const reads = []
  app.use((req, _res, next) => {
    req.auth = { identityKey: account }
    req.db = table => ({
      where: where => ({ first: async () => {
        reads.push({ table, where })
        const row = records[table]
        if (row && Object.entries(where).every(([key, value]) => row[key] === value)) return row
      } })
    })
    next()
  })
  app.use('/project', router)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  async function request(body) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/project/' + id + '/info', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000)
    })
    return [response.status, await response.json()]
  }
  return { request, records, reads }
}

test('publication reads current project data with all three authorization checks and no Kubernetes call', async t => {
  const collector = t.mock.method(health, 'collectProjectHealth', async () => { throw Error('unavailable') })
  const { request, records, reads } = await fixture(t)
  records.projects.web_ui_config = 'unused even if malformed'
  const body = { view: 'publication', network: 'testnet', id: 'forged', balance: 99 }
  assert.deepEqual(await request(body), [200, {
    id, network: 'mainnet', billing: { balance: 10000.125, disabled: false, fundingExempt: false, serviceCreditSats: 0, discountBps: 0 },
    customDomains: { frontend: 'example.test', backend: null }
  }])
  assert.deepEqual(reads, [
    { table: 'users', where: { identity_key: account } },
    { table: 'projects', where: { project_uuid: id } },
    { table: 'project_admins', where: { project_id: project.id, identity_key: account } },
    { table: 'project_billing', where: { project_id: project.id } },
    { table: 'billing_defaults', where: { id: 1 } }
  ])
  records.project_billing = { project_id: project.id, disabled: 1, rate_overrides: {}, service_credit_sats: '99', discount_bps: 55 }
  Object.assign(records.projects, {
    frontend_custom_domain: '', backend_custom_domain: 'api.example.test', balance: '0', network: 'teratestnet'
  })
  assert.deepEqual(await request(body), [200, {
    id, network: 'teratestnet', billing: { balance: 0, disabled: true, fundingExempt: true, serviceCreditSats: 99, discountBps: 55 },
    customDomains: { frontend: null, backend: 'api.example.test' }
  }])
  assert.equal(collector.mock.callCount(), 0)
  for (const [table, status] of [['project_admins', 403], ['projects', 404], ['users', 401]]) {
    delete records[table]
    const [code, value] = await request(body)
    assert.equal(code, status)
    assert.ok(value.error)
    assert.equal(value.billing, undefined)
    assert.equal(value.customDomains, undefined)
  }
  assert.equal(collector.mock.callCount(), 0)
})

test('default info keeps live health and its failure behavior for unrecognized views', async t => {
  const snapshot = { online: true, checkedAt: '2026-01-01T00:00:00.000Z', hosts: {frontend: 'example.test'}, deploymentId: 'd' }
  const collector = t.mock.method(health, 'collectProjectHealth', async () => snapshot)
  const { request } = await fixture(t)
  const [code, info] = await request({})
  assert.equal(code, 200)
  assert.deepEqual(collector.mock.calls[0].arguments, [id, {
    includeRemoteBackendHealth: false, frontendCustomDomain: 'example.test', backendCustomDomain: null
  }])
  assert.deepEqual(info.health, snapshot)
  assert.equal(info.status.online, true)
  assert.equal(info.sslEnabled, true)
  assert.deepEqual(info.webUIConfig, { title: 'normal' })
  assert.deepEqual(info.billing, { balance: 10000.125, disabled: false, fundingExempt: false, serviceCreditSats: 0, discountBps: 0, rates: { cpu: 1, mem: 2, disk: 3, net: 4 } })
  assert.deepEqual(info.customDomains, { frontend: 'example.test', backend: null })
  collector.mock.mockImplementation(async () => { throw Error('unavailable') })
  const [failed, result] = await request({view: 'other'})
  assert.equal(failed, 503)
  assert.equal(result.code, 'CARS_KUBERNETES_UNAVAILABLE')
  assert.equal(collector.mock.callCount(), 2)
})
