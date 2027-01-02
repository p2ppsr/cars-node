const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { gzipSync } = require('node:zlib')
const { pack } = require('tar-stream')
const { parse } = require('yaml')

const project = { id: 42, project_uuid: 'cb'.repeat(16), network: 'mainnet', balance: 10000 }
const creator = '02' + 'ac'.repeat(32)
const modern = { '@bsv/overlay-express': '2.10.0', '@bsv/sdk': '4.6.0' }
const token = Buffer.alloc(32, 7).toString('base64url')
const encoded = Buffer.from(token).toString('base64')
const digest = createHash('sha256').update(token).digest('hex')

async function archive(dependencies) {
  const tar = pack()
  tar.entry({ name: 'deployment-info.json' }, JSON.stringify({
    schema: 'bsv-app', configs: [{
      provider: 'CARS', projectID: project.project_uuid, network: project.network, deploy: ['frontend', 'backend']
    }]
  }))
  tar.entry({ name: 'frontend/index.html' }, 'fixture')
  tar.entry({ name: 'backend/package.json' }, JSON.stringify({ dependencies }))
  tar.finalize()
  const chunks = []
  for await (const chunk of tar) chunks.push(chunk)
  return gzipSync(Buffer.concat(chunks))
}

function database(deploy, events, authorized) {
  function db(table) {
    const filters = {}
    let busy = false
    if (table === 'cars_project_arc_callbacks') events.push('callback')
    return {
      where(q) { if (typeof q === 'object') Object.assign(filters, q); return this },
      whereIn() { busy = true; return this },
      forUpdate() { return this }, whereNull() { return this }, whereNotIn() { return this },
      join(source) {
        if (table === 'projects as p') assert.equal(source, 'project_admins as a')
        return this
      },
      async del() {}, async insert() { assert.equal(table, 'logs') }, select() { return [] },
      async update(values) {
        assert.equal(table, 'deploys')
        Object.assign(deploy, values)
        return 1
      },
      async first() {
        if (table === 'deploys') return busy ? undefined : deploy
        if (table === 'projects') return project
        if (table === 'projects as p') {
          assert.deepEqual(filters, { 'p.id': project.id, 'p.project_uuid': project.project_uuid, 'a.identity_key': creator })
          events.push('admin')
          return authorized ? project : undefined
        }
        assert.equal(table, 'cars_project_arc_callbacks')
        assert.deepEqual(filters, { project_id: project.id })
        return { digest }
      }
    }
  }
  db.transaction = fn => fn(db)
  db.fn = { now: () => new Date() }
  return db
}

for (const { name, dependencies, provider = true, authorized = true } of [
  { name: 'uses an existing callback Secret only for the modern backend', dependencies: modern },
  { name: 'retains TCP readiness and omits callbacks for the default backend', dependencies: {} },
  { name: 'keeps HTTP readiness without provisioning a callback when ARC is disabled', dependencies: modern, provider: false },
  { name: 'stops before callback access when the creator has lost admin rights', dependencies: modern, authorized: false }
]) test('mixed upload ' + name, async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'cars-backend-upload-'))
  const previousEnv = process.env
  t.after(() => {
    process.env = previousEnv
    rmSync(workspace, { recursive: true, force: true })
  })
  process.env = {
    NODE_ENV: 'test', LOG_LEVEL: 'silent', PROJECT_DEPLOYMENT_DNS_NAME: 'local.test',
    TAAL_API_KEY_MAIN: provider ? 'fixture-main' : '', DOCKER_REGISTRY: 'registry.example.invalid'
  }
  const events = []
  const deploy = {
    id: 8, project_id: project.id, status: 'pending', created_at: new Date(),
    deployment_uuid: 'ab'.repeat(16), creator_identity_key: creator
  }
  const upload = require('../dist/src/routes/upload').default
  t.mock.method(require('../dist/src/deployment-workspace'), 'deploymentWorkspaceRoot', () => join(workspace, 'work'))
  t.mock.method(require('../dist/src/namespace-lifecycle'), 'ensureProjectNamespace', async () => {})
  t.mock.method(require('../dist/src/utils/email'), 'sendDeploymentFailureEmail', async () => {})
  const shared = require('../dist/src/shared-db')
  t.mock.method(shared, 'readProjectDbSecret', () => ({}))
  t.mock.method(shared, 'buildProjectDbCredentials', () => ({ knexUrl: 'fixture-sql', mongoUrl: 'fixture-mongo' }))
  t.mock.method(shared, 'ensureSharedProjectDatabases', async () => {})
  t.mock.method(require('../dist/src/project-tls'), 'prepareProjectTls', async () => ({
    recheck: async () => events.push('tls')
  }))
  const registry = require('../dist/src/advertisements/registry')
  t.mock.method(registry, 'inspectProjectCapabilities', async () => {
    events.push('inspect')
    return { topicManagers: [], lookupServices: [] }
  })
  t.mock.method(registry, 'replaceProjectCapabilities', async () => events.push('advertise'))
  const current = Boolean(dependencies['@bsv/overlay-express'])
  t.mock.method(require('../dist/src/build-controller'), 'buildProjectImage', async ({ kind, contextDir, image }) => {
    events.push(kind)
    if (kind === 'backend') {
      const generated = JSON.parse(readFileSync(join(contextDir, 'package.json'), 'utf8')).dependencies
      assert.equal(generated['@bsv/overlay-express'], current ? '2.10.0' : '2.6.0')
      assert.equal(generated['@bsv/sdk'], current ? '4.6.0' : '2.8.8')
      const source = readFileSync(join(contextDir, 'index.ts'), 'utf8')
      assert.match(source, /server.configureArcCallbackToken\(process.env.ARC_CALLBACK_TOKEN!?\)/)
      assert.ok(!source.includes(token))
      const dockerfile = readFileSync(join(contextDir, 'Dockerfile'), 'utf8')
      const command = JSON.parse(dockerfile.match(/^CMD (.+)$/m)[1])
      assert.deepEqual(command.slice(5), current ? ['node', '--import', 'tsx', 'index.ts'] : ['npm', 'run', 'start'])
      assert.equal(source.includes("process.on('SIGTERM', close)"), current)
      assert.equal(source.includes('server.close()'), current)
    }
    return image + '@sha256:' + '1'.repeat(64)
  })
  let chart
  const namespace = 'cars-project-' + project.project_uuid
  t.mock.method(require('../dist/src/process'), 'runCommand', async (command, args) => {
    if (command === 'kubectl' && args[0] === 'get') {
      assert.deepEqual(args, ['get', 'secret', 'cars-arc-callback', '-n', namespace, '--ignore-not-found', '-o', 'json'])
      events.push('secret')
      return JSON.stringify({
        kind: 'Secret', apiVersion: 'v1', type: 'Opaque', immutable: true,
        metadata: { name: 'cars-arc-callback', namespace, labels: { 'cars.babbage.systems/project-id': project.project_uuid } },
        data: { ARC_CALLBACK_TOKEN: encoded }
      })
    }
    if (command === 'helm' && args[0] === 'upgrade') {
      events.push('helm')
      const read = file => readFileSync(join(args[3], file), 'utf8')
      chart = {
        values: read('values.yaml'), deployment: read('templates/deployment.yaml'),
        secrets: read('templates/db-secrets.yaml')
      }
      return ''
    }
    assert.equal(command, 'kubectl')
    assert.deepEqual(args.slice(0, 2), ['rollout', 'status'])
    events.push('rollout')
    return ''
  })
  const req = {
    body: await archive(dependencies), db: database(deploy, events, authorized),
    mainnetWallet: { verifySignature: async () => ({ valid: true }) },
    params: { deploymentId: deploy.deployment_uuid, signature: '12'.repeat(32) }, header: () => undefined
  }
  const res = { status(code) { this.code = code; return this }, json() { this.headersSent = true } }
  await upload(req, res)
  assert.equal(res.code, 202, deploy.error_message)
  const initial = ['frontend', 'backend', 'tls', 'admin']
  if (!authorized) {
    assert.equal(deploy.status, 'failed')
    assert.match(deploy.error_message, /publisher or hostname changed/)
    assert.deepEqual(events, initial)
    return
  }
  assert.equal(deploy.status, 'succeeded', deploy.error_message)
  const callback = current && provider
  assert.deepEqual(events, [
    ...initial, ...(callback ? ['callback', 'secret'] : []), 'helm', 'rollout', 'inspect', 'advertise'
  ])
  assert.doesNotMatch(chart.values + chart.secrets, /ARC_CALLBACK_TOKEN|cars-arc-callback/)
  for (const value of [token, encoded, digest]) assert.ok(!JSON.stringify(chart).includes(value))
  // Read the actual backend YAML block, substituting only Helm scalar placeholders.
  const block = chart.deployment.match(/^      - name: backend\n[\s\S]+?(?=^      \{\{- end \}\})/m)
  assert.ok(block)
  assert.doesNotMatch(chart.deployment.replace(block[0], ''), /ARC_CALLBACK_TOKEN|cars-arc-callback/)
  const [backend] = parse(block[0].replace(/\{\{[^}]+\}\}/g, 'fixture'))
  assert.deepEqual(backend.env.filter(entry => entry.name === 'ARC_CALLBACK_TOKEN'), callback ? [{
    name: 'ARC_CALLBACK_TOKEN', valueFrom: { secretKeyRef: { name: 'cars-arc-callback', key: 'ARC_CALLBACK_TOKEN' } }
  }] : [])
  if (current) {
    assert.deepEqual(backend.readinessProbe.httpGet, { path: '/health/ready', port: 8080 })
    assert.equal(backend.readinessProbe.tcpSocket, undefined)
    assert.deepEqual(backend.lifecycle.preStop, { sleep: { seconds: 30 } })
  } else {
    assert.deepEqual(backend.readinessProbe.tcpSocket, { port: 8080 })
    assert.equal(backend.readinessProbe.httpGet, undefined)
    assert.equal(backend.lifecycle, undefined)
  }
})
