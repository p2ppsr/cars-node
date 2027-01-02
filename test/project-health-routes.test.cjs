const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const test = require('node:test')
const axios = require('axios')

process.env.LOG_LEVEL = 'silent'
process.env.NODE_ENV = 'test'
process.env.CARS_PROJECT_DB_MODE = 'shared'
process.env.PROJECT_DEPLOYMENT_DNS_NAME = 'example.test'
delete process.env.MYSQL_DATABASE_URL
const router = require('../dist/src/routes/projects').default
const { gatewayObjectName, listenerName } = require('../dist/src/gateway-routes')

const id = 'ab'.repeat(16)
const namespace = `cars-project-${id}`
const release = namespace.slice(0, 'cars-project-'.length + 24)
const service = `${release}-service`
const generated = role => `${role}.${id}.example.test`
const routeName = (host, protocol) => gatewayObjectName('route', release + '-ingress', host, protocol)
const httpsRoute = (items, host) => items.find(r => r.metadata.name === routeName(host, 'https'))
const deploymentId = 'cd'.repeat(16)
const frontend = {
  name: 'frontend',
  image: `registry:5000/${namespace}/frontend:${deploymentId}@sha256:${'ef'.repeat(32)}`,
  ports: [{ containerPort: 8080 }]
}

function post(endpoint, domains = {}) {
  const identityKey = 'test-admin'
  const rows = {
    users: { identity_key: identityKey },
    projects: {
      id: 7, project_uuid: id, network: 'testnet', balance: 100,
      frontend_custom_domain: domains.frontend || null, backend_custom_domain: domains.backend || null
    },
    project_admins: { project_id: 7, identity_key: identityKey },
    billing_defaults: { id: 1, rate_overrides: {} }
  }
  const db = table => ({
    where: filters => ({ first: async () => {
      const row = rows[table]
      if (row && Object.entries(filters).every(([key, value]) => row[key] === value)) return row
    } })
  })
  return new Promise((resolve, reject) => {
    const req = { method: 'POST', url: `/${id}/${endpoint}`, body: {}, auth: { identityKey }, db }
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      json(body) { resolve({ code: this.statusCode, body }) }
    }
    router(req, res, reject)
  })
}

function routing(containers, domains) {
  const group = 'gateway.networking.k8s.io'
  const apiVersion = group + '/v1'
  const gatewayName = release + '-gateway'
  const metadata = name => ({
    name, namespace, uid: name + '-uid', generation: 3,
    labels: { app: release, 'created-by': 'cars', 'app.kubernetes.io/managed-by': 'Helm' },
    annotations: { 'meta.helm.sh/release-name': release, 'meta.helm.sh/release-namespace': namespace }
  })
  const conditions = (...types) => types.map(type => ({ type, status: 'True', observedGeneration: 3 }))
  const listeners = []
  const routes = []
  for (const { name: role } of containers) {
    const port = role === 'frontend' ? 80 : 8080
    for (const host of [generated(role), domains[role]].filter(Boolean)) {
      const shared = host.endsWith('.play.bitgenius.net')
      const sectionName = listenerName(host, 'https')
      if (!shared) {
        const name = host === generated(role) ? `project-${id}-tls` : `project-${id}-${role}-custom-tls`
        listeners.push({
          name: sectionName, hostname: host, port: 443, protocol: 'HTTPS',
          tls: { mode: 'Terminate', certificateRefs: [{ kind: 'Secret', group: '', name }] }
        })
      }
      const redirect = { name: 'evans-acme-http01', namespace: 'envoy-gateway-system', sectionName: 'http-acme' }
      const secure = shared
        ? { name: 'bitgenius-play', namespace: 'envoy-gateway-system', sectionName: 'https-play' }
        : { name: gatewayName, sectionName }
      for (const [protocol, target] of [['http', redirect], ['https', secure]]) {
        const parentRef = { group, kind: 'Gateway', ...target }
        const rule = protocol === 'http'
          ? { filters: [{ type: 'RequestRedirect', requestRedirect: { scheme: 'https', statusCode: 308 } }] }
          : { backendRefs: [{ group: '', kind: 'Service', name: service, port, weight: 1 }] }
        routes.push({
          apiVersion, kind: 'HTTPRoute', metadata: metadata(routeName(host, protocol)),
          spec: { parentRefs: [parentRef], hostnames: [host], rules: [rule] },
          status: { parents: [{ parentRef: { ...parentRef }, conditions: conditions('Accepted', 'ResolvedRefs') }] }
        })
      }
      const name = routeName(host, 'https')
      routes.push({
        kind: 'BackendTrafficPolicy', metadata: metadata(gatewayObjectName('traffic', name)),
        spec: {
          targetRefs: [{ group, kind: 'HTTPRoute', name }],
          loadBalancer: { type: 'ConsistentHash', consistentHash: { type: 'Cookie', cookie: { name: 'route' } } }
        }
      })
    }
  }
  const gateway = {
    apiVersion, kind: 'Gateway', metadata: metadata(gatewayName),
    spec: { gatewayClassName: 'evans-envoy-private-pilot', listeners },
    status: {
      conditions: conditions('Accepted', 'Programmed'),
      listeners: listeners.map(({ name }) => ({
        name, attachedRoutes: 1, conditions: conditions('Accepted', 'Programmed', 'ResolvedRefs')
      }))
    }
  }
  gateway.metadata.annotations['cert-manager.io/cluster-issuer'] = 'letsencrypt-production'
  return [gateway, ...routes]
}

function cluster(t, ports, containers = [frontend], domains = {}) {
  const deployment = { name: `${release}-deployment`, generation: 3 }
  const conditions = (...types) => types.map(type => ({ type, status: 'True' }))
  const items = [
    {
      kind: 'Deployment', metadata: deployment,
      spec: { replicas: 2, template: { spec: { containers } } },
      status: { readyReplicas: 2, availableReplicas: 2, observedGeneration: 3 }
    },
    { kind: 'Service', metadata: { name: service }, spec: { selector: { app: release }, sessionAffinity: 'ClientIP', ports } },
    { kind: 'PodDisruptionBudget', metadata: deployment },
    { kind: 'HorizontalPodAutoscaler', metadata: deployment },
    ...routing(containers, domains)
  ]
  const pods = [1, 2].map(index => ({
    metadata: { name: `${release}-${index}`, labels: { app: release } },
    spec: { nodeName: `node-${index}`, containers: structuredClone(containers) },
    status: { phase: 'Running', conditions: conditions('Ready'), containerStatuses: containers.map(({ name }) => ({ name, ready: true })) }
  }))
  const secret = { KNEX_URL: 'fixture', MONGO_URL: 'fixture' }
  const reads = t.mock.method(childProcess, 'execFileSync', (command, args) => {
    assert.equal(command, 'kubectl')
    assert.equal(args[0], 'get')
    const resource = args[1]
    if (resource.startsWith('deploy,')) return JSON.stringify({ items })
    if (resource === 'pods') return JSON.stringify({ items: pods })
    // Keep shared databases healthy so they cannot explain a missing backend's failure.
    if (resource === 'secret') return JSON.stringify({ data: secret })
    if (resource === 'pxc') return JSON.stringify({ spec: { pxc: { size: 3 } }, status: { ready: 3 } })
    if (resource === 'sts') return JSON.stringify({ spec: { replicas: 3 }, status: { readyReplicas: 3 } })
    if (resource === 'deploy') return JSON.stringify({ status: { readyReplicas: 1 } })
    assert.fail(`Unexpected kubectl read: ${args.join(' ')}`)
  })
  const probes = t.mock.method(axios, 'get', async () => ({ status: 200, data: { status: 'ok' } }))
  return { reads, probes, items, pods, secret }
}

const frontendPort = { name: 'frontend', port: 80, targetPort: 8080 }

test('info and health report a ready static deployment without database or backend probes', async t => {
  const { reads, probes } = cluster(t, [frontendPort])
  const info = await post('info')
  const health = await post('health')
  assert.equal(info.code, 200)
  assert.equal(health.code, 200)
  assert.equal(info.body.status.online, true)
  assert.equal(info.body.status.deploymentId, deploymentId)
  for (const report of [info.body.health, health.body]) {
    assert.equal(report.online, true)
    assert.equal(report.status, 'ok')
    assert.equal(report.deploymentId, deploymentId)
    assert.deepEqual(report.hosts, { frontend: generated('frontend'), backend: null })
    assert.deepEqual(report.issues, [])
    assert.ok(!report.checks.some(check => ['mysql', 'mongo', 'backend-http'].includes(check.name)))
  }
  assert.equal(probes.mock.callCount(), 0)
  assert.equal(reads.mock.callCount(), 4)
  for (const { arguments: [, args] } of reads.mock.calls) {
    assert.equal(args[3], namespace)
    assert.doesNotMatch(args[1], /secret|pxc/)
  }
})

test('a backend Service port with no backend container keeps both project views offline', async t => {
  cluster(t, [frontendPort, { name: 'backend', port: 8080, targetPort: 8080 }])
  const info = await post('info')
  const health = await post('health')
  assert.equal(info.code, 200)
  assert.equal(info.body.status.online, false)
  assert.equal(health.code, 503)
  for (const report of [info.body.health, health.body]) {
    assert.equal(report.online, false)
    assert.equal(report.status, 'error')
  }
})

const backendPort = { name: 'backend', port: 8080, targetPort: 8080 }
const backend = { ...frontend, name: 'backend', image: frontend.image.replace('/frontend:', '/backend:') }

for (const mixed of [false, true]) {
  test(`${mixed ? 'combined' : 'backend-only'} project requires both databases and live backend health`, async t => {
    const containers = [backend]
    const ports = [backendPort]
    if (mixed) {
      containers.push({ ...frontend, ports: [{ containerPort: 8081 }] })
      ports.push({ ...frontendPort, targetPort: 8081 })
    }
    const { probes, secret } = cluster(t, ports, containers)
    const info = await post('info')
    assert.equal(info.body.status.deploymentId, deploymentId)
    assert.equal(info.body.status.online, true)
    assert.equal(probes.mock.callCount(), 0)
    const health = await post('health')
    assert.equal(health.code, 200)
    assert.equal(health.body.online, true)
    assert.equal(health.body.hosts.backend, generated('backend'))
    assert.equal(health.body.hosts.frontend, mixed ? generated('frontend') : null)
    assert.deepEqual(health.body.checks.slice(-3).map(x => x.name), ['mysql', 'mongo', 'backend-http'])
    assert.deepEqual(probes.mock.calls.map(c => c.arguments[0]), ['live', 'ready']
      .map(check => `http://${service}.${namespace}.svc.cluster.local:8080/health/${check}`))
    for (const key of ['KNEX_URL', 'MONGO_URL']) {
      delete secret[key]
      assert.equal((await post('info')).body.status.online, false)
      assert.equal((await post('health')).code, 503)
      secret[key] = 'fixture'
    }
    probes.mock.mockImplementation(async () => ({ status: 503, data: { status: 'error' } }))
    assert.equal((await post('health')).code, 503)
  })
}

test('completed pods are historical, but current Ready replicas are required', async t => {
  const { items, pods } = cluster(t, [frontendPort])
  pods.push({ ...pods[0], status: { phase: 'Failed' } }, { ...pods[1], status: { phase: 'Succeeded' } })
  assert.equal((await post('health')).body.online, true)
  pods[0].metadata.deletionTimestamp = '2026-01-01T00:00:00Z'
  assert.equal((await post('health')).code, 503)
  delete pods[0].metadata.deletionTimestamp
  pods[0].status.conditions[0].status = 'False'
  assert.equal((await post('health')).code, 503)
  pods[0].status.conditions[0].status = 'True'
  items[0].status.availableReplicas = 0
  assert.equal((await post('health')).code, 503)
  items[0].status.availableReplicas = 2
  pods[0].spec.containers[0].image = frontend.image.replace(deploymentId, 'de'.repeat(16))
  const stale = await post('health')
  assert.equal(stale.code, 503)
  assert.equal(stale.body.deploymentId, null)
})

test('reject unrelated, inactive or stale Gateway bindings', async t => {
  const { items } = cluster(t, [frontendPort])
  const route = httpsRoute(items, generated('frontend'))
  const ref = route.spec.rules[0].backendRefs[0]
  ref.name = 'unrelated'
  assert.equal((await post('health')).code, 503)
  ref.name = service
  ref.weight = 0
  assert.equal((await post('health')).code, 503)
  ref.weight = 1
  route.metadata.generation = 3
  route.status.parents[0].conditions[0].observedGeneration = 2
  assert.equal((await post('health')).code, 503)
})

async function expectRoutingFailure(domains) {
  const info = await post('info', domains)
  const health = await post('health', domains)
  assert.equal(info.code, 200)
  assert.equal(info.body.status.online, false)
  assert.equal(health.code, 503)
  for (const report of [info.body.health, health.body]) {
    assert.equal(report.online, false)
    assert.deepEqual(report.issues.map(issue => issue.name), ['gateway-routing'])
  }
}

test('the generated host and HTTP redirect cannot mask an unavailable custom HTTPS listener', async t => {
  const domains = { frontend: 'custom.example.test' }
  const { items, probes } = cluster(t, [frontendPort], [frontend], domains)
  const gateway = items.find(item => item.kind === 'Gateway')
  const custom = gateway.status.listeners.find(l => l.name === listenerName(domains.frontend, 'https'))
  const resolved = custom.conditions.find(c => c.type === 'ResolvedRefs')
  const route = httpsRoute(items, domains.frontend)
  assert.equal((await post('health', domains)).code, 200)
  const redirect = items.find(r => r.metadata.name === routeName(domains.frontend, 'http'))
  redirect.status.parents[0].conditions[0].status = 'False'
  await expectRoutingFailure(domains)
  redirect.status.parents[0].conditions[0].status = 'True'
  route.spec.rules[0].matches = [{ path: { type: 'PathPrefix', value: '/archive' } }]
  await expectRoutingFailure(domains)
  delete route.spec.rules[0].matches
  resolved.status = 'False'
  await expectRoutingFailure(domains)
  resolved.status = 'True'
  delete resolved.observedGeneration
  await expectRoutingFailure(domains)
  resolved.observedGeneration = gateway.metadata.generation
  const parent = route.spec.parentRefs[0]
  delete parent.sectionName
  await expectRoutingFailure(domains)
  parent.sectionName = custom.name
  route.status.parents[0].parentRef.name = 'different-gateway'
  await expectRoutingFailure(domains)
  route.status.parents[0].parentRef.name = gateway.metadata.name
  assert.equal((await post('health', domains)).code, 200)
  items.splice(items.indexOf(route), 1)
  assert.ok(items.some(item => item.metadata.name === routeName(domains.frontend, 'http')))
  await expectRoutingFailure(domains)
  assert.equal(probes.mock.callCount(), 0)
})

test('both views require each assigned backend host and the generated route', async t => {
  const domains = { backend: 'api.example.test' }
  const { items } = cluster(t, [backendPort], [backend], domains)
  assert.equal((await post('health', domains)).code, 200)
  await expectRoutingFailure({ backend: 'replacement.example.test' })
  const generatedRoute = httpsRoute(items, generated('backend'))
  items.splice(items.indexOf(generatedRoute), 1)
  await expectRoutingFailure(domains)
  items.push(generatedRoute)
  items.splice(items.indexOf(httpsRoute(items, domains.backend)), 1)
  await expectRoutingFailure(domains)
})

test('an assigned hostname missing entirely from the Gateway cannot be inferred from generated routes', async t => {
  cluster(t, [frontendPort])
  await expectRoutingFailure({ frontend: 'missing.example.test' })
})

test('shared Play requires the exact external HTTPS parent and only the generated local listener', async t => {
  const domains = { frontend: 'example.play.bitgenius.net' }
  const { items } = cluster(t, [frontendPort], [frontend], domains)
  const gateway = items.find(item => item.kind === 'Gateway')
  const route = httpsRoute(items, domains.frontend)
  assert.deepEqual(gateway.spec.listeners.map(l => l.hostname), [generated('frontend')])
  assert.equal((await post('info', domains)).body.status.online, true)
  assert.equal((await post('health', domains)).code, 200)
  const parent = route.spec.parentRefs[0]
  const observed = route.status.parents[0].parentRef
  for (const key of ['name', 'namespace', 'sectionName']) {
    const expected = parent[key]
    observed[key] = parent[key] = 'wrong'
    await expectRoutingFailure(domains)
    observed[key] = parent[key] = expected
  }
  gateway.spec.listeners.push({ ...gateway.spec.listeners[0], hostname: '*.play.bitgenius.net' })
  await expectRoutingFailure(domains)
})

test('a deployment declaration cannot silently lose a target or change releases', async t => {
  const { projectAnnotations } = require('../dist/src/project-targets')
  const { items } = cluster(t, [frontendPort])
  const meta = items[0].metadata
  meta.annotations = projectAnnotations(deploymentId, true, false)
  assert.equal((await post('health')).code, 200)
  meta.annotations = projectAnnotations(deploymentId, true, true)
  assert.equal((await post('health')).code, 503)
  meta.annotations = projectAnnotations('aa'.repeat(16), true, false)
  assert.equal((await post('health')).code, 503)
})

test('digest-pinned frontend maintenance rebase preserves legacy port 80 without inventing a release ID', async t => {
  const legacy = {
    ...frontend, ports: [{ containerPort: 80 }],
    image: frontend.image.replace(deploymentId, 'nginx-maintenance'),
    readinessProbe: { httpGet: { port: 80, path: '/' } }
  }
  const domains = { frontend: 'legacy.example.test' }
  const { items, pods } = cluster(t, [{ ...frontendPort, targetPort: 80 }], [legacy], domains)
  const gateway = items.find(item => item.kind === 'Gateway')
  gateway.spec.listeners[1].tls.certificateRefs[0].name = `project-${id}-tls`
  const health = await post('health', domains)
  assert.equal(health.body.online, true)
  assert.equal(health.body.deploymentId, null)
  legacy.image = legacy.image.replace(id, 'de'.repeat(16))
  for (const p of pods) p.spec.containers[0].image = legacy.image
  assert.equal((await post('health', domains)).code, 503)
  assert.equal(items[0].spec.template.spec.containers[0], legacy)
})

test('Play release tracks the primary document through both immutable asset phases', async t => {
  const { staticBundle, FRONTEND_RUNTIME } = require('../dist/src/static-bundle')
  const { projectAnnotations } = require('../dist/src/project-targets')
  const { planAssets } = require('../dist/src/play-assets')
  const fs = require('node:fs')
  const { join } = require('node:path')
  function make (revision) {
    const dir = fs.mkdtempSync(join(require('node:os').tmpdir(), 'health-phase-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(join(dir, 'assets'))
    fs.chmodSync(join(dir, 'assets'), 0o755)
    for (const path of ['index.html', 'Dockerfile', 'nginx.conf', `assets/index-${revision.repeat(8)}.js`]) {
      fs.writeFileSync(join(dir, path), path === 'index.html' ? revision : path)
      fs.chmodSync(join(dir, path), 0o644)
    }
    return staticBundle(dir, id, revision.repeat(32))
  }
  const phases = planAssets(make('b'), make('a'))
  assert.equal(phases.length, 2)
  const { items, pods } = cluster(t, [frontendPort], [structuredClone(frontend)])
  const d = items[0]
  for (const [index, phase] of phases.entries()) {
    const binding = { ...frontend, image: FRONTEND_RUNTIME, volumeMounts: phase.mounts }
    d.spec.template.spec = { containers: [binding], volumes: phase.volumes }
    d.spec.template.metadata = { annotations: phase.primary.podAnnotations }
    d.metadata.annotations = projectAnnotations('b'.repeat(32), true, false, phase.primary)
    for (const pod of pods) {
      pod.spec.containers = [binding]
      pod.metadata.annotations = { ...phase.primary.podAnnotations }
    }
    const report = await post('health')
    assert.equal(report.code, 200)
    assert.equal(report.body.deploymentId, (index ? 'b' : 'a').repeat(32))
    delete d.metadata.annotations['cars.bsv.io/deploy-targets']
    assert.equal((await post('health')).code, 200)
    pods[0].metadata.annotations['cars.bsv.io/static-sha256'] = 'c'.repeat(64)
    assert.equal((await post('health')).code, 503)
    pods[0].metadata.annotations = phase.primary.podAnnotations
    d.spec.template.spec.volumes = []
    assert.equal((await post('health')).code, 503)
  }
})
