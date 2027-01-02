const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
const { staticBundle, restoreBundle, FRONTEND_RUNTIME } = require('../dist/src/static-bundle')
const { planAssets, readyAssets, prepareAssets, verifyAssets } = require('../dist/src/play-assets')

const root = '/usr/share/nginx/html/'
const project = '1'.repeat(32)
const domain = 'count.play.bitgenius.net'
const release = 'cars-project-' + project.slice(0, 24)
const owner = { 'meta.helm.sh/release-name': release, 'meta.helm.sh/release-namespace': 'cars-project-' + project }

function build(name, id = name, extra = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'play-assets-'))
  // Match the API workspace even when a developer has a more restrictive mask.
  const previousMask = process.umask(0o022)
  try {
    const files = {
      'Dockerfile': 'runtime', 'nginx.conf': 'nginx', 'app.svg': 'icon ' + name, 'manifest.json': '{}',
      'index.html': '<script src="/assets/main-' + name.repeat(8) + '.js"></script>',
      'assets/common-4a123fd3.css': 'html {}',
      ['assets/main-' + name.repeat(8) + '.js']: 'import("/assets/lazy-' + name.repeat(8) + '.js")',
      ['assets/lazy-' + name.repeat(8) + '.js']: 'export default "' + name + '"',
      ['assets/main-' + name.repeat(8) + '.css']: '/*' + name + '*/',
      ...extra,
    }
    mkdirSync(join(folder, 'assets'))
    for (const [path, data] of Object.entries(files)) writeFileSync(join(folder, path), data)
    return staticBundle(folder, project, id.repeat(32))
  } finally {
    process.umask(previousMask)
    rmSync(folder, { recursive: true, force: true })
  }
}

function live(step) {
  const spec = {
    containers: [{ name: 'frontend', image: FRONTEND_RUNTIME, volumeMounts: step.mounts }],
    volumes: step.volumes,
  }
  const deployment = {
    kind: 'Deployment', metadata: { annotations: { ...step.primary.annotations, ...owner } },
    spec: { template: { metadata: { annotations: step.primary.podAnnotations }, spec } }
  }
  const maps = [step.primary, step.retained].filter(Boolean).map(bundle => {
    const cm = structuredClone(bundle.configMap)
    Object.assign(cm.metadata.annotations, owner)
    return cm
  })
  const pods = ['one', 'two'].map(nodeName => ({
    metadata: { uid: 'pod-' + nodeName }, spec: { ...spec, nodeName },
    status: { conditions: [{ type: 'Ready', status: 'True' }] }
  }))
  const endpoints = { subsets: [{ addresses: pods.map(p => ({ targetRef: { uid: p.metadata.uid } })) }] }
  const values = { ...step.values, frontendImage: FRONTEND_RUNTIME, ingressCustomFrontend: domain, frontendPort: 8080 }
  const read = async ([name]) => name.startsWith('deployment/') ? deployment :
    maps.find(cm => 'configmap/' + cm.metadata.name === name)
  return { deployment, maps, pods, endpoints, values, read }
}

function responses(step) {
  const response = new Map()
  for (const m of step.mounts) {
    const name = step.volumes.find(v => v.name === m.name).configMap.name
    const bundle = [step.primary, step.retained].find(b => b.configMap.metadata.name === name)
    assert.equal(m.readOnly, true)
    assert.equal(response.has(m.mountPath), false)
    response.set(m.mountPath, Buffer.from(bundle.configMap.binaryData[m.subPath], 'base64').toString())
  }
  return response
}

test('both sides of each rolling pair serve every eagerly or lazily requested asset, including reverse rollback', () => {
  const prior = build('a'), candidate = build('b')
  const [before] = planAssets(prior)
  const [stage, after] = planAssets(candidate, prior)
  assert.equal(stage.values.playDeploymentId, 'a'.repeat(32))
  assert.equal(stage.values.playAssetStaging, true)
  assert.equal(after.values.playDeploymentId, 'b'.repeat(32))
  assert.equal(after.values.playAssetStaging, undefined)
  assert.equal(after.values.playAssetPrevious.deployment, 'a'.repeat(32))
  assert.deepEqual(new Set(stage.volumes.map(v => v.configMap.name)), new Set(after.volumes.map(v => v.configMap.name)))
  for (const [pair, variants] of [[[before, stage], ['a']], [[stage, after], ['a', 'b']], [[after, stage], ['a', 'b']]]) {
    for (const item of pair) {
      const body = responses(item)
      const who = item === after ? 'b' : 'a'
      assert.match(body.get(root + 'index.html'), new RegExp(who.repeat(8)))
      assert.equal(body.get(root + 'app.svg'), 'icon ' + who)
      assert.equal(body.get(root + 'assets/common-4a123fd3.css'), 'html {}')
      for (const name of variants) {
        const prefix = root + 'assets/main-' + name.repeat(8)
        assert.equal(body.get(prefix + '.css'), '/*' + name + '*/')
        const lazy = /"(.*)"/.exec(body.get(prefix + '.js'))[1]
        assert.equal(body.get(root + lazy.slice(1)), 'export default "' + name + '"')
      }
    }
  }
  const [nextStage, next] = planAssets(build('c'), candidate)
  for (const step of [nextStage, next]) {
    const body = responses(step)
    assert.equal(body.has(root + 'assets/main-aaaaaaaa.js'), false)
    assert.equal(body.has(root + 'assets/main-bbbbbbbb.js'), true)
    assert.equal(body.has(root + 'assets/main-cccccccc.js'), true)
  }
})

test('scope, identity and release size remain bounded, including same-path byte conflicts', () => {
  const prior = build('a')
  for (const candidate of [build('a', 'c'), build('b', 'b', { 'assets/legacy.js': 'legacy' }),
      build('b', 'b', { 'cars-static-routing.json': '{}' }), build('b', 'b', { 'nginx.conf': 'changed' })]) {
    const [step, ...others] = planAssets(candidate, prior)
    assert.equal(others.length, 0)
    assert.equal(step.primary, candidate)
    assert.equal(step.retained, undefined)
  }
  const large = key => build(key, key, { ['assets/main-' + key.repeat(8) + '.js']: randomBytes(245000) })
  const normal = planAssets(large('b'), large('a'))
  assert.equal(normal.length, 1)
  assert.equal(normal[0].retained, undefined)
  const collision = build('b', 'b', { 'assets/common-4a123fd3.css': 'changed' })
  assert.deepEqual(planAssets(collision, prior), planAssets(collision))
  const { paths, deployment } = planAssets(build('b'), prior)[1].values.playAssetPrevious
  assert.deepEqual(restoreBundle(project, deployment, paths, prior.configMap), prior)
  for (const bad of ['../../secret', 'x/../secret', '/etc/secret', 'x/./secret', 'assets/abc', 'index.html']) {
    assert.throws(() => restoreBundle(project, deployment, [bad, ...paths.slice(1)], prior.configMap), /Unverified/)
  }
  assert.throws(() => restoreBundle('2'.repeat(32), deployment, paths, prior.configMap), /Unverified/)
})

test('reconstruct only an owned, matching successful release and preserve retention on exact retry', async () => {
  const a = build('a'), b = build('b')
  const previous = live(planAssets(a)[0])
  const prepare = (source, dest, host = domain, ok = true) => prepareAssets(dest, project, host, source.read, async () => source.values, async () => ok)
  assert.deepEqual(await prepare(previous, b), planAssets(b, a))
  assert.deepEqual(await prepare(previous, b, 'next.play.bitgenius.net'), planAssets(b))
  assert.deepEqual(await prepare(previous, b, domain, false), planAssets(b))
  assert.deepEqual(await prepare({ read: () => undefined }, a), planAssets(a))
  const [stage, done] = planAssets(b, a)
  assert.deepEqual(await prepare(live(stage), b), [stage, done])
  const sameBytes = build('b', 'c')
  const [retry] = await prepare(live(done), sameBytes)
  assert.deepEqual(retry.mounts, done.mounts)
  assert.deepEqual(retry.volumes, done.volumes)
  assert.equal(retry.values.playDeploymentId, 'c'.repeat(32))
  assert.equal(retry.retained.digest, a.digest)
  for (const damage of [
    x => { x.values.playDeploymentId = '8'.repeat(32) },
    x => { x.values.backendImage = 'unexpected' },
    x => { x.values.frontendImage = 'unexpected' },
    x => { delete x.deployment.metadata.annotations['meta.helm.sh/release-name'] },
    x => { delete x.maps[0].metadata.annotations['meta.helm.sh/release-namespace'] },
    x => { x.maps[0].binaryData.f1 = 'YQ==' },
    x => { x.maps[1].immutable = false },
    x => { x.values.playAssetPrevious.paths[0] = '../../outside' },
  ]) {
    const prior = live(structuredClone(done))
    damage(prior)
    await assert.rejects(prepare(prior, sameBytes))
  }
})

test('two Ready distinct nodes and all serving UIDs must have both exact immutable mounts', () => {
  const [step] = planAssets(build('b'), build('a'))
  const { deployment, maps, pods, endpoints } = live(step)
  verifyAssets(step, [deployment, ...maps])
  assert.equal(readyAssets(step, endpoints, pods), true)
  for (const damage of [
    x => { x[0].spec.template.spec.containers[0].volumeMounts.pop() },
    x => { x[0].spec.template.spec.volumes[1].configMap.items = [] },
    x => { x[2].immutable = false },
    x => { x[2].binaryData.f1 = 'YQ==' },
    x => { x.pop() },
  ]) {
    const actual = structuredClone([deployment, ...maps])
    damage(actual)
    assert.throws(() => verifyAssets(step, actual))
  }
  for (const damage of [
    x => { x[1].metadata.deletionTimestamp = 'now' },
    x => { x[0].spec.nodeName = 'two' },
    x => { x[1].spec.containers[0].volumeMounts.pop() },
    x => { x[0].status.conditions[0].status = 'False' },
    x => { x[0].spec.containers[0].image = 'wrong' },
    x => { x.pop() },
    (_, e) => { e.subsets.push({ addresses: [{ targetRef: { uid: 'old' } }] }) }
  ]) {
    const [p, e] = structuredClone([pods, endpoints])
    damage(p, e)
    assert.equal(readyAssets(step, e, p), false)
  }
})

test('real upload serializes authorized upgrades, verifies both phases and stops before an unsafe switch', async t => {
  const { createHash } = require('node:crypto')
  const { readFileSync } = require('node:fs')
  const { gzipSync } = require('node:zlib')
  const publisher = '02' + '12'.repeat(32)
  Object.assign(process.env, {
    CARS_PLAY_STATIC_BUNDLES: 'true', CARS_PLAY_SHARED_TLS: 'true', CARS_BUILD_CONTROLLER_TOKEN: 'a'.repeat(64),
    CARS_PLAY_PUBLISHER_SHA256: createHash('sha256').update(publisher).digest('hex'),
    PROJECT_DEPLOYMENT_DNS_NAME: 'local.test', NODE_ENV: 'test', LOG_LEVEL: 'silent',
  })
  delete process.env.MYSQL_DATABASE_URL
  const upload = require('../dist/src/routes/upload').default
  const record = { id: 1, project_uuid: project, network: 'mainnet', frontend_custom_domain: domain, balance: 10000 }
  const workspace = mkdtempSync(join(tmpdir(), 'play-upload-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  t.mock.method(require('../dist/src/deployment-workspace'), 'deploymentWorkspaceRoot', () => join(workspace, 'work'))
  t.mock.method(require('../dist/src/namespace-lifecycle'), 'ensureProjectNamespace', async () => {})
  t.mock.method(require('../dist/src/utils/email'), 'sendDeploymentFailureEmail', async () => {})
  let active, row, scenario, events, tlsReads
  let revision = 0, routing = '', inventory = []
  const namespace = 'cars-project-' + project
  function installRouting(chart) {
    routing = chart
    revision++
    inventory = require('yaml').parseAllDocuments(chart).map(d => d.toJS()).filter(i => ['Gateway', 'HTTPRoute'].includes(i.kind))
    const conditions = (...types) => types.map(type => ({ type, status: 'True', observedGeneration: 1 }))
    for (const item of inventory) {
      Object.assign(item.metadata, { namespace, uid: item.metadata.name, generation: 1 })
      item.metadata.labels['app.kubernetes.io/managed-by'] = 'Helm'
      item.metadata.annotations = { ...item.metadata.annotations, ...owner }
      item.status = item.kind === 'Gateway' ? {
        conditions: conditions('Accepted', 'Programmed'),
        listeners: item.spec.listeners.map(({ name }) => ({
          name, attachedRoutes: 1, conditions: conditions('Accepted', 'Programmed', 'ResolvedRefs')
        }))
      } : { parents: item.spec.parentRefs.map(parentRef => ({ parentRef, conditions: conditions('Accepted', 'ResolvedRefs') })) }
    }
  }
  t.mock.method(require('../dist/src/advertisements/registry'), 'replaceProjectCapabilities', async () => events.push('advertised'))
  function db(table) {
    let query = {}, busy = false
    return {
      where(q) { if (typeof q === 'object') Object.assign(query, q); return this },
      join() { return this }, whereNull() { return this }, forUpdate() { return this },
      whereIn() { busy = true; return this }, whereNotIn() { return this }, del() {},
      async insert() {}, select() { return [] },
      async update(values) { Object.assign(row, values); return 1 },
      async first() {
        if (table === 'projects') return record
        if (table === 'projects as p') {
          events.push('authorized')
          return scenario === 'lost claim' && events.includes('verified') ? undefined : record
        }
        assert.equal(table, 'deploys')
        if (busy) return scenario.startsWith('busy') ? { id: 9 } : undefined
        if (query.status === 'succeeded') {
          assert.equal(query.creator_identity_key, publisher)
          return { id: 8 }
        }
        return row
      }
    }
  }
  db.transaction = fn => fn(db)
  db.fn = { now: () => new Date() }
  t.mock.method(require('../dist/src/process'), 'runCommand', async (command, args) => {
    if (command === 'helm' && args[0] === 'list') {
      return JSON.stringify(revision ? [{ name: release, namespace, revision: String(revision), status: 'deployed' }] : [])
    }
    if (command === 'helm' && args[1] === 'manifest') {
      assert.equal(args.at(-1), String(revision))
      return routing
    }
    if (command === 'helm' && args[0] === 'get') {
      assert.ok(args.includes('--all'))
      return JSON.stringify(active.values)
    }
    if (command === 'helm' && args[0] === 'upgrade') {
      assert.ok(args.includes('--atomic'))
      assert.equal(args.includes('--history-max'), scenario !== 'off')
      const read = name => readFileSync(join(args[3], name), 'utf8')
      const values = JSON.parse(read('values.yaml'))
      const manifest = read('templates/deployment.yaml')
      const data = JSON.parse(read('templates/static.yaml'))
      const primaryId = values.playDeploymentId
      const candidate = staticBundle(join(workspace, 'work/source/frontend'), project, row.deployment_uuid)
      const step = values.playAssetStaging ? planAssets(candidate, active.primary)[0]
        : planAssets(candidate, scenario === 'off' ? undefined : active?.primary).at(-1)
      assert.equal(primaryId, step.values.playDeploymentId)
      assert.deepEqual(data, step.primary.configMap)
      if (step.retained) assert.deepEqual(JSON.parse(read('templates/static-previous.yaml')), step.retained.configMap)
      for (const m of [...step.mounts, ...step.volumes]) assert.ok(manifest.includes(JSON.stringify(m)))
      assert.match(manifest, /maxUnavailable: 0/)
      assert.match(manifest, /minReadySeconds: 10/)
      assert.match(manifest, /minDomains: 2/)
      events.push(values.playAssetStaging ? 'stage' : 'activate')
      if (scenario === 'rollback' && !values.playAssetStaging) throw new Error('simulated atomic rollback')
      installRouting(read('templates/gateway.yaml'))
      active = { ...live(step), primary: step.primary }
      return ''
    }
    assert.equal(command, 'kubectl')
    if (args[0] === 'rollout') { events.push('rolled'); return '' }
    assert.equal(args[0], 'get')
    if (args[1] === 'gateways.gateway.networking.k8s.io,httproutes.gateway.networking.k8s.io') {
      tlsReads++
      if (scenario === 'listener drift' && tlsReads === 2) return '{"items":[{"kind":"Gateway"}]}'
      return JSON.stringify({ items: inventory })
    }
    if (args.includes('--ignore-not-found')) return active ? JSON.stringify(active.deployment) : ''
    if (args[1] === 'pods') return JSON.stringify({ items: scenario === 'one endpoint' ? active.pods.slice(0, 1) : active.pods })
    if (args[1].startsWith('endpoints/')) return JSON.stringify(active.endpoints)
    if (args[1].startsWith('configmap/')) return JSON.stringify(await active.read([args[1]]))
    events.push('verified')
    return JSON.stringify({ items: [active.deployment, ...active.maps] })
  })
  async function send(key, mode) {
    events = []
    tlsReads = 0
    scenario = mode
    process.env.CARS_PLAY_ASSET_BRIDGE = mode.endsWith('off') ? 'false' : 'true'
    row = { id: 2, status: 'pending', created_at: new Date(), deployment_uuid: key.repeat(32),
      creator_identity_key: publisher, project_id: record.id }
    const pack = require('tar-stream').pack()
    pack.entry({ name: 'deployment-info.json' }, JSON.stringify({ schema: 'bsv-app', configs: [
      { provider: 'CARS', projectID: project, network: 'mainnet', deploy: ['frontend'] },
    ] }))
    pack.entry({ name: 'frontend/index.html' }, key)
    pack.entry({ name: 'frontend/assets/index-' + key.repeat(8) + '.js' }, key)
    pack.finalize()
    const chunks = []
    for await (const chunk of pack) chunks.push(chunk)
    const req = { body: gzipSync(Buffer.concat(chunks)), db, mainnetWallet: { verifySignature: async () => ({ valid: true }) },
      params: { deploymentId: row.deployment_uuid, signature: 'ab'.repeat(32) }, header: () => undefined }
    const res = { status(code) { this.code = code; return this }, json() { this.headersSent = true } }
    const previousMask = process.umask(0o022)
    try { await upload(req, res) } finally { process.umask(previousMask) }
    assert.equal(res.code, mode.startsWith('busy') ? 409 : 202, row.error_message)
    assert.equal(row.status, mode.startsWith('busy') ? 'pending' :
      ['one endpoint', 'lost claim', 'rollback', 'listener drift'].includes(mode) ? 'failed' : 'succeeded', row.error_message)
    if (mode === 'listener drift') assert.match(row.error_message, /TLS inventory/)
    if (mode === 'one endpoint') assert.match(row.error_message, /endpoint verification/)
    if (mode === 'lost claim') assert.match(row.error_message, /claim changed/)
    if (mode === 'rollback') assert.match(row.error_message, /simulated atomic rollback/)
    return events
  }
  const initial = ['authorized', 'authorized', 'activate', 'rolled', 'verified', 'advertised']
  const bridge = ['authorized', 'authorized', 'stage', 'rolled', 'verified']
  assert.deepEqual(await send('a', 'first'), initial)
  assert.deepEqual(await send('b', 'busy'), [])
  assert.deepEqual(await send('b', 'busy off'), [])
  assert.deepEqual(await send('b', 'listener drift'), ['authorized'])
  assert.deepEqual(await send('b', 'one endpoint'), bridge)
  assert.deepEqual(await send('b', 'lost claim'), [...bridge, 'authorized'])
  assert.deepEqual(await send('b', 'rollback'), [...bridge, 'authorized', 'activate'])
  assert.equal(active.primary.annotations['cars.bsv.io/deployment-id'], 'a'.repeat(32))
  assert.deepEqual(await send('b', 'retry'), [...bridge, ...initial.slice(1)])
  assert.deepEqual(await send('c', 'off'), initial)
})
