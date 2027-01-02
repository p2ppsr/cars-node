const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const path = require('node:path')
const { parse } = require('yaml')
const Knex = require('knex')
const { prepareControlUpgrade, startControlDatabase } = require('../dist/src/compat/control')
const { ensureProjectCallback, projectCallbackEnv, requiresProjectCallback } = require('../dist/src/project-arc')
const { configureAdvertisementProvider, isCallbackToken } = require('../dist/src/advertisements/provider')

const project = { id: 41, project_uuid: 'ab'.repeat(16) }
const namespace = 'cars-project-' + project.project_uuid
const owner = 'cars.babbage.systems/project-id'
const table = 'cars_project_arc_callbacks'
const token = Buffer.alloc(32, 7).toString('base64url')
const encode = value => Buffer.from(value).toString('base64')
const digest = value => createHash('sha256').update(value).digest('hex')
const example = () => ({
  apiVersion: 'v1', kind: 'Secret', type: 'Opaque', immutable: true,
  metadata: { name: 'cars-arc-callback', namespace, labels: { [owner]: project.project_uuid } },
  data: { ARC_CALLBACK_TOKEN: encode(token) }
})

test('project callbacks use a Secret reference and leave the legacy generator alone', () => {
  assert.equal(requiresProjectCallback({}), false)
  for (const version of ['2.5.1', '2.6.0', '~2.6.0', '=2.6.0', 'v2.6.0']) {
    assert.equal(requiresProjectCallback({ '@bsv/overlay-express': version }), false, version)
  }
  for (const version of ['2.7.0', '2.10.0', '^2.6.0', 'latest', '*']) {
    assert.equal(requiresProjectCallback({ '@bsv/overlay-express': version }), true, version)
  }
  assert.deepEqual(parse('env:\n' + projectCallbackEnv), { env: [{
    name: 'ARC_CALLBACK_TOKEN',
    valueFrom: { secretKeyRef: { name: 'cars-arc-callback', key: 'ARC_CALLBACK_TOKEN' } }
  }] })
})

function recorder() {
  const calls = []
  return {
    calls,
    configureArcCallbackToken: value => calls.push(['callback', value]),
    configureArcApiKey: key => calls.push(['arc', key]),
    configureArcade: (url, options) => calls.push(['arcade', url, options])
  }
}

test('controller configures only the selected provider with its dedicated callback', () => {
  const env = {
    TAAL_API_KEY_MAIN: 'fixture-main', TAAL_API_KEY_TEST: 'fixture-test',
    TTN_ARCADE_URL: 'https://arcade.example.invalid', TTN_ARCADE_API_KEY: 'fixture-ttn',
    TTN_ARCADE_DEPLOYMENT_ID: 'fixture', TTN_CHAINTRACKS_API_PREFIX: '/fixture',
    ADVERTISEMENT_ARC_CALLBACK_TOKEN: token
  }
  for (const [network, expected] of [
    ['main', ['arc', 'fixture-main']], ['test', ['arc', 'fixture-test']],
    ['ttn', ['arcade', env.TTN_ARCADE_URL, { apiKey: 'fixture-ttn', deploymentId: 'fixture', chaintracksApiPrefix: '/fixture' }]]
  ]) {
    const server = recorder()
    configureAdvertisementProvider(server, network, env)
    assert.deepEqual(server.calls, [['callback', token], expected])
  }
  const disabled = recorder()
  configureAdvertisementProvider(disabled, 'main', { TAAL_API_KEY_TEST: 'fixture-test' })
  configureAdvertisementProvider(disabled, 'test', { TAAL_API_KEY_MAIN: 'fixture-main' })
  configureAdvertisementProvider(disabled, 'ttn', { TAAL_API_KEY_TEST: 'fixture-test' })
  assert.deepEqual(disabled.calls, [])
})

test('controller rejects noncanonical or reused tokens before configuring any provider', () => {
  const server = recorder()
  const reject = env => assert.throws(() => configureAdvertisementProvider(server, 'main', {
    TAAL_API_KEY_MAIN: 'fixture-main', ADVERTISEMENT_ARC_CALLBACK_TOKEN: token, ...env
  }), { message: 'A dedicated 32-byte base64url ADVERTISEMENT_ARC_CALLBACK_TOKEN is required' })
  assert.equal(isCallbackToken(token), true)
  // The last character has two unused bits. A decoder alone accepts aliases.
  const alias = 'A'.repeat(42) + 'B'
  assert.deepEqual(Buffer.from(alias, 'base64url'), Buffer.alloc(32))
  for (const value of [undefined, '', token.slice(1), token + '=', token + ' ', alias, '!' + token.slice(1)]) {
    assert.equal(isCallbackToken(value), false)
    reject({ ADVERTISEMENT_ARC_CALLBACK_TOKEN: value })
  }
  for (const key of [
    'ADVERTISEMENT_ADMIN_BEARER_TOKEN', 'ADMIN_BEARER_TOKEN', 'ADVERTISEMENT_DATABASE_PASSWORD',
    'CARS_ADVERTISEMENT_PRIVATE_KEY', 'MAINNET_PRIVATE_KEY', 'TESTNET_PRIVATE_KEY', 'TTN_PRIVATE_KEY',
    'TAAL_API_KEY_MAIN', 'TAAL_API_KEY_TEST', 'TTN_ARCADE_API_KEY'
  ]) reject({ [key]: token })
  assert.deepEqual(server.calls, [])
})

// Every operation gets an injected executor. Capture calls outside the executor
// because read and create errors are intentionally sanitized by the provisioner.
function cluster(secret) {
  const calls = []
  return {
    calls, secret,
    async execute(command, args, options) {
      calls.push({ command, args, options })
      if (args[0] === 'get') return this.secret ? JSON.stringify(this.secret) : ''
      if (args[0] === 'create') {
        this.secret = JSON.parse(options.input)
        if (this.afterCreate) await this.afterCreate(this.secret)
        return 'secret/cars-arc-callback'
      }
      throw new Error('unexpected command')
    }
  }
}

function priorBinding(prior) {
  return name => {
    assert.equal(name, table)
    return { where(key) {
      assert.deepEqual(key, { project_id: project.id })
      return { first: async () => prior }
    } }
  }
}

test('a malformed or foreign Secret is never adopted, even before first binding', async () => {
  const fail = () => assert.fail('invalid project accessed a dependency')
  await assert.rejects(ensureProjectCallback(fail, { ...project, project_uuid: 'invalid' }, fail), /Invalid CARS project id/)
  for (const mutate of [
    s => { s.kind = 'Other' }, s => { s.apiVersion = 'v2' }, s => { s.type = 'Other' },
    s => { s.metadata.name = 'other' }, s => { s.metadata.namespace = 'other' },
    s => { s.metadata.labels[owner] = 'cd'.repeat(16) }, s => { delete s.metadata.labels },
    s => { s.metadata.ownerReferences = [{ name: 'other' }] }, s => { s.metadata.deletionTimestamp = '2027-01-01' },
    s => { s.immutable = false }, s => { s.data.extra = 'other' }, s => { delete s.data.ARC_CALLBACK_TOKEN },
    s => { s.data.ARC_CALLBACK_TOKEN += ' ' }, s => { s.data.ARC_CALLBACK_TOKEN = encode('bad') }
  ]) {
    const fake = cluster(example())
    mutate(fake.secret)
    await assert.rejects(ensureProjectCallback(priorBinding(), project, fake.execute.bind(fake)),
      { message: 'Unable to verify the project ARC callback Secret' })
    assert.deepEqual(fake.calls.map(call => call.args[0]), ['get'])
  }
})

test('a missing or replaced bound Secret cannot rotate on redeploy or leak diagnostics', async () => {
  const db = priorBinding({ digest: digest(token) })
  const replaced = example()
  replaced.data.ARC_CALLBACK_TOKEN = encode(Buffer.alloc(32, 8).toString('base64url'))
  for (const secret of [undefined, replaced]) {
    const fake = cluster(secret)
    await assert.rejects(ensureProjectCallback(db, project, fake.execute.bind(fake)),
      { message: 'Project ARC callback changed or missing. Restore its original Secret.' })
    assert.deepEqual(fake.calls.map(call => call.args[0]), ['get'])
  }
  for (const read of [async () => { throw new Error(token) }, async () => token]) {
    await assert.rejects(ensureProjectCallback(db, project, read),
      { message: 'Unable to verify the project ARC callback Secret' })
  }
})

test('create errors require exact readback and never expose the submitted manifest', async () => {
  for (const replacement of [undefined, example()]) {
    const fake = cluster()
    fake.afterCreate = submitted => {
      fake.secret = replacement
      throw new Error(JSON.stringify(submitted))
    }
    await assert.rejects(ensureProjectCallback(priorBinding(), project, fake.execute.bind(fake)),
      { message: 'Project ARC callback Secret was not created as expected' })
    assert.deepEqual(fake.calls.map(call => call.args[0]), ['get', 'create', 'get'])
  }
})

test('MySQL: provision once across lost create acknowledgement, interrupted DB commit, reinstall and rollback',
  { skip: !process.env.CARS_BILLING_TEST_PORT, timeout: 30000 }, async t => {
    const port = Number(process.env.CARS_BILLING_TEST_PORT)
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
    const schema = 'cars_arc_test_' + randomUUID().replaceAll('-', '')
    const connection = { host: '127.0.0.1', port, user: 'root', password: process.env.CARS_BILLING_TEST_PASSWORD || '' }
    const admin = Knex({ client: 'mysql2', connection })
    let db
    let created = false
    t.after(async () => {
      try { await db?.destroy() } finally {
        try { if (created) await admin.raw('DROP DATABASE ??', [schema]) } finally { await admin.destroy() }
      }
    })
    await admin.raw('CREATE DATABASE ??', [schema])
    created = true
    db = Knex({
      client: 'mysql2', connection: { ...connection, database: schema },
      migrations: { directory: path.join(__dirname, '../dist/src/migrations') }
    })
    await startControlDatabase(db, false)
    await db('projects').insert({ ...project, name: 'fixture', network: 'mainnet' })
    const fake = cluster()
    const execute = fake.execute.bind(fake)
    fake.afterCreate = () => { throw new Error('lost acknowledgement') }
    await assert.rejects(db.transaction(async trx => {
      await ensureProjectCallback(trx, project, execute)
      assert.equal((await trx(table)).length, 1)
      throw new Error('interrupted commit')
    }), /interrupted commit/)
    assert.deepEqual(await db(table), [])
    const value = Buffer.from(fake.secret.data.ARC_CALLBACK_TOKEN, 'base64').toString()
    assert.equal(isCallbackToken(value), true)
    assert.deepEqual(fake.secret, { ...example(), data: { ARC_CALLBACK_TOKEN: encode(value) } })
    const binding = { project_id: project.id, digest: digest(value) }
    await ensureProjectCallback(db, project, execute)
    assert.deepEqual(await db(table), [binding])
    // The previous server runs the original ten steps and sees no pending migration.
    assert.deepEqual((await db.migrate.latest())[1], [])
    assert.deepEqual(await db(table), [binding])
    await prepareControlUpgrade(db)
    await ensureProjectCallback(db, project, execute)
    assert.deepEqual(await db(table), [binding])
    assert.deepEqual(fake.calls.map(c => c.args[0]), ['get', 'create', 'get', 'get', 'get'])
    for (const { command, args, options } of fake.calls) {
      assert.equal(command, 'kubectl')
      if (args[0] === 'create') {
        assert.deepEqual(args, ['create', '-f', '-', '-n', namespace, '-o', 'name'])
        assert.deepEqual(JSON.parse(options.input), fake.secret)
      } else {
        assert.deepEqual(args, ['get', 'secret', 'cars-arc-callback', '-n', namespace, '--ignore-not-found', '-o', 'json'])
        assert.equal(options.input, undefined)
      }
      assert.ok(options.timeoutMs > 0)
    }
    await db('projects').where({ id: project.id }).delete()
    assert.deepEqual(await db(table), [])
  })
