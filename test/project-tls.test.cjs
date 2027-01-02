const test = require('node:test')
const assert = require('node:assert/strict')
const { prepareProjectTls, authorizeProjectRouting } = require('../dist/src/project-tls')
const { buildProjectGatewayResources, gatewayObjectName, listenerName } = require('../dist/src/gateway-routes')

const projectUuid = 'a'.repeat(32)
const namespace = 'cars-project-' + projectUuid
const releaseName = 'cars-project-' + projectUuid.slice(0, 24)
const gatewayName = releaseName + '-gateway'
const platform = 'project-' + projectUuid + '-tls'
const custom = role => 'project-' + projectUuid + '-' + role + '-custom-tls'
const options = {
  projectUuid, releaseName, frontendEnabled: true, backendEnabled: false,
  frontendHost: 'frontend.' + projectUuid + '.example.org', frontendCustomDomain: 'site.example.org',
  backendHost: 'backend.' + projectUuid + '.example.org'
}
const both = { ...options, backendEnabled: true, backendCustomDomain: 'api.example.org' }
const apiVersion = 'gateway.networking.k8s.io/v1'
const conditions = (...types) => types.map(type => ({ type, status: 'True', observedGeneration: 3 }))

function metadata(name) {
  return {
    name, namespace, uid: name + '-uid', generation: 3,
    labels: { app: releaseName, 'created-by': 'cars', 'app.kubernetes.io/managed-by': 'Helm' },
    annotations: { 'meta.helm.sh/release-name': releaseName, 'meta.helm.sh/release-namespace': namespace }
  }
}

function fixture({ legacy = false, backend = false, alias = true } = {}) {
  const entries = [[options.frontendHost, platform, 80]]
  if (alias) entries.push([options.frontendCustomDomain, legacy ? platform : custom('frontend'), 80])
  if (backend) entries.push([both.backendHost, platform, 8080], [both.backendCustomDomain, custom('backend'), 8080])
  const listeners = entries.map(([hostname, name]) => ({
    name: listenerName(hostname, 'https'), hostname, port: 443, protocol: 'HTTPS',
    tls: { mode: 'Terminate', certificateRefs: [{ kind: 'Secret', group: '', name }] }
  }))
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
  const routes = entries.map(([host, , port], i) => {
    const parentRef = { name: gatewayName, sectionName: listeners[i].name }
    return {
      apiVersion, kind: 'HTTPRoute',
      metadata: metadata(gatewayObjectName('route', releaseName + '-ingress', host, 'https')),
      spec: {
        parentRefs: [parentRef], hostnames: [host],
        rules: [{ backendRefs: [{ name: releaseName + '-service', port }] }]
      },
      status: { parents: [{ parentRef: { ...parentRef }, conditions: conditions('Accepted', 'ResolvedRefs') }] }
    }
  })
  return [gateway, ...routes]
}

const read = items => async args => {
  assert.deepEqual(args, ['gateways.gateway.networking.k8s.io,httproutes.gateway.networking.k8s.io'])
  return { items }
}

test('initial issuance and independent new custom names use the existing Gateway shim', async () => {
  for (const items of [[], fixture({ alias: false })]) {
    const tls = await prepareProjectTls(options, read(items))
    assert.equal(buildProjectGatewayResources(options, tls), buildProjectGatewayResources(options))
    await tls.recheck()
  }
})

test('legacy static combined certificate and listener order survive an ordinary release', async () => {
  const items = fixture({ legacy: true })
  const gateway = items[0]
  delete gateway.metadata.labels.app
  delete gateway.metadata.labels['created-by']
  gateway.spec.listeners.reverse()
  const tls = await prepareProjectTls(options, read(items))
  const rendered = buildProjectGatewayResources(options, tls)
  assert.equal(rendered.split('name: ' + platform).length - 1, 2)
  assert.ok(rendered.indexOf(options.frontendCustomDomain) < rendered.indexOf(options.frontendHost))
  assert.doesNotMatch(rendered, /frontend-custom-tls|kind: Certificate/)
  await tls.recheck()
})

test('renewal keeps independent frontend and backend references without reading key material', async () => {
  const items = fixture({ backend: true })
  const tls = await prepareProjectTls(both, read(items))
  assert.equal(buildProjectGatewayResources(both, tls), buildProjectGatewayResources(both))
  items[0].metadata.resourceVersion = '42'
  await tls.recheck()
})

test('shared Play keeps the external wildcard and cannot silently replace a local certificate group', async () => {
  const play = { ...options, sharedPlayTLS: true, frontendCustomDomain: 'example.play.bitgenius.net' }
  for (const inventory of [[], fixture({ alias: false })]) {
    const tls = await prepareProjectTls(play, read(inventory))
    assert.equal(buildProjectGatewayResources(play, tls), buildProjectGatewayResources(play))
    await tls.recheck()
  }
  await assert.rejects(prepareProjectTls(play, read(fixture({ legacy: true }))), /listener drift/)
})

test('refuse aliases, removals, role drift and changes to the serving SAN group', async () => {
  const inventory = read(fixture({ legacy: true }))
  for (const changed of [
    { frontendCustomDomain: options.frontendHost }, { frontendCustomDomain: 'other.example.org' },
    { frontendCustomDomain: null }, { frontendCustomDomain: '*.example.org' },
    { frontendHost: 'frontend.other.example.org' }, { releaseName: 'other' }, { backendEnabled: true }
  ]) {
    await assert.rejects(prepareProjectTls({ ...options, ...changed }, inventory), /TLS|share Gateway/)
  }
  const roleChange = { ...both, frontendCustomDomain: both.backendCustomDomain, backendCustomDomain: both.frontendCustomDomain }
  await assert.rejects(prepareProjectTls(roleChange, read(fixture({ backend: true }))), /TLS/)
  const items = fixture({ alias: false })
  const other = structuredClone(items[0])
  other.metadata.name = 'other'
  other.spec.listeners[0].hostname = 'other.example.org'
  other.spec.listeners[0].tls.certificateRefs[0].name = custom('frontend')
  await assert.rejects(prepareProjectTls(options, read([...items, other])), /Conflicting/)
  await assert.rejects(prepareProjectTls(options, read([...items, fixture()[2]])), /separate preparation/)
})

test('reject ambiguous references, wrong ownership and unresolved or stale status', async () => {
  for (const change of [
    g => { g.metadata.namespace = 'other' },
    g => { g.metadata.labels.app = 'other' },
    g => { g.metadata.annotations['meta.helm.sh/release-name'] = 'other' },
    g => { g.metadata.annotations['cert-manager.io/cluster-issuer'] = 'other' },
    g => { g.metadata.deletionTimestamp = 'now' },
    g => { delete g.metadata.generation },
    g => { g.status.conditions[0].observedGeneration-- },
    g => { g.status.listeners[0].attachedRoutes = 0 },
    g => { g.status.listeners[0].attachedRoutes = 1.5 },
    g => { g.metadata.annotations['cert-manager.io/issuer-group'] = 'unexpected' },
    g => { g.status.listeners[0].conditions[2].status = 'False' },
    g => { g.status.listeners[0].conditions[1].observedGeneration-- },
    g => { g.spec.listeners[0].name = 'wrong' },
    g => { g.spec.listeners[0].tls.certificateRefs.push({ name: 'other' }) },
    g => { g.spec.listeners[1].tls.certificateRefs[0].namespace = 'other' },
    g => { g.spec.listeners[1].tls.certificateRefs[0].name = 'unknown' },
    g => { g.spec.listeners[1].tls.certificateRefs[0].name = custom('backend') },
    (g, r) => { r.spec.rules[0].backendRefs[0].port = 8080 },
    (g, r) => { r.spec.parentRefs[0].name = 'other' },
    (g, r) => { r.status.parents[0].parentRef.sectionName = 'other' },
    (g, r) => { r.status.parents[0].conditions[0].observedGeneration-- }
  ]) {
    const items = fixture()
    change(...items)
    await assert.rejects(prepareProjectTls(options, read(items)), /TLS/, String(change))
  }
})

test('independent path routes may share an existing listener, but changes during planning stop the upgrade', async () => {
  const items = fixture()
  const observed = items[0].status.listeners[1]
  observed.attachedRoutes = 2
  const tls = await prepareProjectTls(options, read(items))
  assert.equal(buildProjectGatewayResources(options, tls), buildProjectGatewayResources(options))
  await tls.recheck()
  observed.attachedRoutes = 3
  await assert.rejects(tls.recheck(), /TLS changed/)
})

test('recheck stops before Helm on ownership changes, readiness loss or API errors', async () => {
  for (const change of [
    items => { items[0].metadata.uid = 'replacement' },
    items => { items[2].metadata.uid = 'replacement' },
    items => { items[0].status.listeners[0].conditions[0].status = 'False' },
    items => { items[0].spec.listeners[1].tls.certificateRefs[0].name = platform },
    items => { items.length = 0 }
  ]) {
    const items = fixture()
    const tls = await prepareProjectTls(options, read(items))
    change(items)
    await assert.rejects(tls.recheck(), /TLS/)
  }
  let first = true
  const tls = await prepareProjectTls(options, async () => {
    if (!first) throw new Error('timeout')
    first = false
    return { items: fixture() }
  })
  await assert.rejects(tls.recheck(), /timeout/)
  await assert.rejects(prepareProjectTls(options, read(undefined)), /inventory/)
})

test('pre-Helm authorization requires the same publisher, project and both domain claims', async () => {
  const claims = new Set([both.frontendCustomDomain, both.backendCustomDomain])
  const publisher = { frontend_custom_domain: both.frontendCustomDomain, backend_custom_domain: both.backendCustomDomain }
  let member = true
  function db (table) {
    let query
    return {
      join (...args) { assert.deepEqual(args, ['project_admins as a', 'a.project_id', 'p.id']); return this },
      where (q) { query = q; return this },
      whereNull (key) { assert.equal(key, 'p.deletion_requested_at'); return this },
      async first () {
        if (table === 'projects as p') {
          assert.deepEqual(query, { 'p.id': 7, 'p.project_uuid': projectUuid, 'a.identity_key': 'admin' })
          return member ? publisher : undefined
        }
        assert.equal(table, 'cars_domain_claims')
        assert.equal(query.project_id, 7)
        return claims.has(query.domain) ? query : undefined
      }
    }
  }
  const verify = () => authorizeProjectRouting(db, 7, 'admin', both)
  await verify()
  for (const host of [both.frontendCustomDomain, both.backendCustomDomain]) {
    claims.delete(host)
    await assert.rejects(verify(), /domain claim/)
    claims.add(host)
  }
  publisher.frontend_custom_domain = 'new.example.org'
  await assert.rejects(verify(), /hostname/)
  publisher.frontend_custom_domain = both.frontendCustomDomain
  member = false
  await assert.rejects(verify(), /publisher/)
})

test('a conflicting redirect cannot be adopted during a normal upgrade', async () => {
  const items = fixture()
  const name = gatewayObjectName('route', releaseName + '-ingress', options.frontendHost, 'http')
  const redirect = { apiVersion, kind: 'HTTPRoute', metadata: metadata(name), spec: { hostnames: [options.frontendHost] } }
  items.push(redirect)
  const tls = await prepareProjectTls(options, read(items))
  redirect.metadata.annotations['meta.helm.sh/release-name'] = 'another-release'
  await assert.rejects(tls.recheck(), /redirect ownership/)
})
