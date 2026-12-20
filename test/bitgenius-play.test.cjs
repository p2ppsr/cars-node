const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { authorizePlay, playHost, reservedPlayDomain, recoveryRevision } = require('../dist/src/play-publisher')
const { buildProjectGatewayResources } = require('../dist/src/gateway-routes')
const { staticBundle, verifyStaticRelease, FRONTEND_RUNTIME } = require('../dist/src/static-bundle')
const { frontendNginxConfig } = require('../dist/src/frontend-static-routing')

const uuid = '1'.repeat(32)
const deployment = '2'.repeat(32)
const publisher = '02' + 'a'.repeat(64)
const host = 'example-1.play.bitgenius.net'
const project = { id: 42, project_uuid: uuid, frontend_custom_domain: host }
process.env.CARS_PLAY_SHARED_TLS = 'true'
process.env.CARS_PLAY_PUBLISHER_SHA256 = crypto.createHash('sha256').update(publisher).digest('hex')

function db(table) {
  assert.ok(['projects as p', 'deploys'].includes(table))
  const joins = []
  return {
    join(...args) { joins.push(args); return this },
    whereNull(key) { assert.equal(key, 'p.deletion_requested_at'); return this },
    where(query) {
      assert.deepEqual(query, table === 'deploys'
        ? { project_id: 42, deployment_uuid: deployment, status: 'succeeded' }
        : { 'p.id': 42, 'a.identity_key': publisher, 'c.domain': host, 'p.frontend_custom_domain': host })
      return this
    },
    first() {
      if (table === 'deploys') return { creator_identity_key: publisher }
      assert.deepEqual(joins, [
        ['project_admins as a', 'a.project_id', 'p.id'], ['cars_domain_claims as c', 'c.project_id', 'p.id']
      ])
      return { id: project.id }
    }
  }
}

test('only active verified play project members with the operator identity and exact frontend may opt in', async () => {
  assert.equal(await authorizePlay(db, project, publisher, true, false), true)
  assert.equal(await authorizePlay(db, { frontend_custom_domain: 'legacy.bitgenius.net' }, '', true, false), false)
  assert.equal(await authorizePlay(db, { frontend_custom_domain: host + '.example.com' }, '', true, false), false)
  for (const domain of ['play.bitgenius.net', '*.play.bitgenius.net', 'a.' + host, ' ' + host, host + '.', '-' + host]) {
    assert.equal(reservedPlayDomain(domain), true)
    assert.equal(playHost(domain), false)
    await assert.rejects(authorizePlay(db, { frontend_custom_domain: domain }, publisher, true, false), /authorized/)
  }
  await assert.rejects(authorizePlay(db, { backend_custom_domain: host }, publisher, true, false), /authorized/)
  await assert.rejects(authorizePlay(db, project, publisher, true, true), /authorized/)
  await assert.rejects(authorizePlay(db, project, publisher, false, true), /authorized/)
  await assert.rejects(authorizePlay(db, project, '03' + publisher.slice(2), true, false), /authorized/)
  await assert.rejects(authorizePlay(t => ({ ...db(t), first: () => undefined }), project, publisher, true, false), /claim changed/)
  process.env.CARS_PLAY_SHARED_TLS = 'false'
  try { await assert.rejects(authorizePlay(db, project, publisher, true, false), /authorized/) }
  finally { process.env.CARS_PLAY_SHARED_TLS = 'true' }
})

test('payment recovery follows newest successful matching claim, cannot resurrect a changed address', async () => {
  const read = async args => {
    if (args[0] === 'history') return [
      { revision: 3, status: 'superseded' }, { revision: 8, status: 'failed' },
      { revision: 7, status: 'deployed' }, { revision: 5, status: 'superseded' }
    ]
    assert.ok(args.includes('--all'))
    assert.notEqual(args.at(-1), '8')
    return { ingressCustomFrontend: args.at(-1) === '7' ? 'old.play.bitgenius.net' : host,
      playDeploymentId: deployment, frontendImage: FRONTEND_RUNTIME }
  }
  assert.equal(await recoveryRevision(db, project, read), 5)
  assert.equal(await recoveryRevision(db, project, async args =>
    args.at(-1) === '5' ? { ...await read(args), playAssetStaging: true } : read(args)), 3)
  await assert.rejects(recoveryRevision(db, { ...project, frontend_custom_domain: 'new.play.bitgenius.net' }, read), /No verified/)
  await assert.rejects(recoveryRevision(db, { ...project, frontend_custom_domain: 'new.example.org' }, read), /previous play/)
  assert.equal(await recoveryRevision(db, { ...project, frontend_custom_domain: 'new.example.org' }, async () => ({})), 1)
})

test('shared play TLS emits only exact same-namespace routes, preserving platform certificate and ordinary policies', () => {
  const options = {
    projectUuid: uuid, releaseName: 'cars-project-' + uuid.slice(0, 24),
    frontendEnabled: true, backendEnabled: false, sharedPlayTLS: true,
    frontendHost: 'frontend.' + uuid + '.example.org', frontendCustomDomain: host
  }
  const output = buildProjectGatewayResources(options)
  assert.match(output, /name: bitgenius-play\n      namespace: envoy-gateway-system\n      sectionName: https-play/)
  assert.equal(output.split('name: bitgenius-play').length, 2)
  assert.equal(output.split('hostname: "').length, 2)
  assert.equal(output.split('hostnames: ["' + host + '"]').length, 3)
  assert.match(output, /name: project-1{32}-tls/)
  assert.doesNotMatch(output, /frontend-custom-tls|\*\.play/)
  assert.equal(output.split('statusCode: 308').length, 3)
  assert.equal(output.split('strict-transport-security').length, 3)
  assert.equal(output.split('numRetries: 1').length, 3)
  assert.equal(output.split('name: ' + options.releaseName + '-service\n          port: 80').length, 3)
  for (const invalid of [{ frontendCustomDomain: '*.play.bitgenius.net' }, { backendEnabled: true }, { frontendHost: host }]) {
    assert.throws(() => buildProjectGatewayResources({ ...options, ...invalid }), /exact custom frontend/)
  }
  const ordinary = buildProjectGatewayResources({ ...options, sharedPlayTLS: false, frontendCustomDomain: 'old.bitgenius.net' })
  assert.match(ordinary, /frontend-custom-tls/)
  assert.doesNotMatch(ordinary, /https-play|name: bitgenius-play/)
})

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cars-static-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const put = (name, content) => {
    const file = path.join(root, name)
    if (path.dirname(file) !== root) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.chmodSync(path.dirname(file), 0o755)
    }
    fs.writeFileSync(file, content)
    fs.chmodSync(file, 0o644)
  }
  const files = {
    'index.html': 'home', 'Dockerfile': 'FROM ' + FRONTEND_RUNTIME, 'nginx.conf': frontendNginxConfig(8080),
    'assets/main.js': 'hello {{.Release.Name}}', 'docs/index.html': 'nested',
    'flat.html': 'flat', '.well-known/info.json': '{}', 'logo.ico': Buffer.from([0, 255, 0, 55, 1])
  }
  for (const [name, content] of Object.entries(files)) put(name, content)
  return { root, files, put, build: () => staticBundle(root, uuid, deployment) }
}

test('Create tar archives with explicit asset directories qualify after extraction and runtime generation', async t => {
  const { pipeline } = require('node:stream/promises')
  const { createGzip } = require('node:zlib')
  const { extractTarGz } = require('../dist/src/archive')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cars-static-archive-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  // Model the Linux fsGroup workspace used by the API, not just its umask.
  // Check actual inheritance first so the regression cannot silently skip.
  if (process.platform === 'linux') {
    fs.chmodSync(root, 0o2700)
    const child = path.join(root, 'inheritance')
    fs.mkdirSync(child, 0o700)
    assert.equal(fs.statSync(child).mode & 0o7777, 0o2700)
  }
  for (const [fileCount, bytes] of [[7, 161485], [8, 192070]]) {
    const pack = require('tar-stream').pack()
    const tgz = path.join(root, 'deploy.tgz')
    const writing = pipeline(pack, createGzip(), fs.createWriteStream(tgz))
    for (const name of ['./', './frontend/', './frontend/assets/']) {
      pack.entry({ name, type: 'directory', mode: 0o755 })
    }
    pack.entry({ name: './deployment-info.json' }, JSON.stringify({ configs: [{
      provider: 'CARS', projectID: uuid, network: 'mainnet', deploy: ['frontend'], frontendHostingMethod: 'HTTPS'
    }] }))
    const generated = {
      'nginx.conf': frontendNginxConfig(8080),
      Dockerfile: 'FROM ' + FRONTEND_RUNTIME + '\nCOPY nginx.conf /etc/nginx/conf.d/default.conf\nCOPY . /usr/share/nginx/html\nEXPOSE 8080'
    }
    const files = {
      'index.html': '<main>Example</main>', 'manifest.json': '{}', 'logo.ico': Buffer.from([0, 255]),
      'assets/index-ABC12345.css': 'body{}', ...(fileCount === 8 ? { 'favicon.svg': '<svg/>' } : {})
    }
    const used = Object.values({ ...files, ...generated }).reduce((n, value) => n + Buffer.byteLength(value), 0)
    files['assets/index-XYZ12345.js'] = Buffer.alloc(bytes - used, 32)
    for (const [file, value] of Object.entries(files)) {
      pack.entry({ name: './frontend/' + file, type: 'file', mode: 0o644 }, value)
    }
    pack.finalize()
    await writing
    const destination = path.join(root, 'extracted')
    // Match the deployed CARS extraction environment, including on machines
    // whose interactive shell uses a more restrictive umask.
    const previousMask = process.umask(0o022)
    try { await extractTarGz(tgz, destination) } finally { process.umask(previousMask) }
    const frontend = path.join(destination, 'frontend')
    assert.equal(fs.statSync(destination).mode & 0o7777, 0o700)
    assert.equal(fs.statSync(frontend).mode & 0o7777, 0o755)
    assert.equal(fs.statSync(path.join(frontend, 'assets')).mode & 0o7777, 0o755)
    for (const [file, value] of Object.entries(generated)) {
      fs.writeFileSync(path.join(frontend, file), value)
      fs.chmodSync(path.join(frontend, file), 0o644)
    }
    const bundle = staticBundle(frontend, uuid, deployment)
    assert.equal(bundle.bytes, bytes)
    assert.equal(Object.keys(bundle.configMap.binaryData).length, fileCount)
    assert.equal(staticBundle(frontend, uuid, '3'.repeat(32)).digest, bundle.digest)
  }
})

test('bounded binary bundle retains every path, bytes, NGINX config and permissions, disjoint across projects', t => {
  const { root, files, put, build } = fixture(t)
  const first = build()
  assert.equal(first.configMap.immutable, true)
  assert.equal(first.volume.configMap.defaultMode, 0o644)
  assert.match(first.digest, /^[a-f0-9]{64}$/)
  assert.equal(first.mounts.length, Object.keys(files).length + 1)
  for (const mount of first.mounts) {
    assert.equal(mount.readOnly, true)
    const file = mount.mountPath === '/etc/nginx/conf.d/default.conf'
      ? 'nginx.conf' : mount.mountPath.replace('/usr/share/nginx/html/', '')
    assert.deepEqual(Buffer.from(first.configMap.binaryData[mount.subPath], 'base64'), Buffer.from(files[file]))
  }
  assert.doesNotMatch(JSON.stringify(first.configMap), /{{/)
  const retry = staticBundle(root, uuid, '4'.repeat(32))
  assert.deepEqual(first.configMap, retry.configMap)
  assert.notDeepEqual(first.annotations, retry.annotations)
  assert.notEqual(first.digest, staticBundle(root, deployment, uuid).digest)
  put('assets/main.js', 'changed')
  assert.notEqual(first.digest, build().digest)
  put('assets/main.js', files['assets/main.js'])
  assert.deepEqual(first, build())
})

test('ambiguous COPY input, oversized bundles and unusual modes fall back, links rejected', t => {
  const { root, put, build } = fixture(t)
  for (const invalid of ['.dockerignore', 'Dockerfile.dockerignore', '.containerignore', 'a b.inc', '..name']) {
    put(invalid, 'text')
    assert.equal(build(), undefined)
    fs.unlinkSync(path.join(root, invalid))
  }
  for (const mode of [0o775, 0o2755, 0o1755]) {
    fs.chmodSync(path.join(root, 'assets'), mode)
    assert.equal(build(), undefined)
  }
  fs.chmodSync(path.join(root, 'assets'), 0o755)
  fs.chmodSync(path.join(root, 'index.html'), 0o700)
  assert.equal(build(), undefined)
  fs.chmodSync(path.join(root, 'index.html'), 0o644)
  put('oversize', Buffer.alloc(256 * 1024))
  assert.equal(build(), undefined)
  fs.unlinkSync(path.join(root, 'oversize'))
  fs.symlinkSync('index.html', path.join(root, 'alias'))
  assert.throws(build, { code: 'ELOOP' })
  fs.unlinkSync(path.join(root, 'alias'))
  for (let i = 0; i < 40; i++) put('file' + i, '')
  assert.equal(build(), undefined)
})

test('post-rollout proof checks exact runtime, immutable content, revision and all mount locations', t => {
  const bundle = fixture(t).build()
  const live = {
    metadata: { annotations: bundle.annotations },
    spec: { template: { metadata: { annotations: bundle.podAnnotations }, spec: {
      containers: [{ name: 'frontend', image: FRONTEND_RUNTIME, volumeMounts: bundle.mounts }],
      volumes: [bundle.volume]
    } } }
  }
  verifyStaticRelease(bundle, live, bundle.configMap)
  for (const corrupt of [
    d => { d.metadata.annotations = {} },
    d => { d.spec.template.spec.containers[0].image = 'different' },
    d => { d.spec.template.spec.containers[0].volumeMounts.pop() },
    d => { d.spec.template.spec.volumes[0].configMap.name = 'other' },
    (_, cm) => { cm.immutable = false },
    (_, cm) => { cm.binaryData.f0 = 'YQ==' }
  ]) {
    const [d, cm] = structuredClone([live, bundle.configMap])
    corrupt(d, cm)
    assert.throws(() => verifyStaticRelease(bundle, d, cm), /did not match/)
  }
})
