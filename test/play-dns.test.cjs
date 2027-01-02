const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createHash } = require('node:crypto')
const dns = require('node:dns/promises')
const express = require('express')
process.env.NODE_ENV = 'test'
process.env.LOG_LEVEL = 'silent'
delete process.env.MYSQL_DATABASE_URL
const router = require('../dist/src/routes/projects').default
const email = require('../dist/src/utils/email')

const host = 'rain.play.bitgenius.net'
const id = 'b'.repeat(32)
const publisher = '02' + 'a'.repeat(64)
const expected = 'cars-project-verification=' + id + ':frontend'
const valid = { txt: [[expected]], a: ['64.6.44.2'], aaaa: 'ENODATA', cname: 'ENODATA', txtAlias: 'ENODATA' }

async function fixture(t, loopbackPort) {
  process.env.CARS_PLAY_SHARED_TLS = 'true'
  process.env.CARS_PLAY_AUTHORITATIVE_DNS = 'true'
  process.env.CARS_PLAY_PUBLISHER_SHA256 = createHash('sha256').update(publisher).digest('hex')
  const state = {
    user: { identity_key: publisher }, admin: true, project: { id: 7, project_uuid: id },
    attempts: [], recursive: [], writes: [], locks: [], replies: [], transactions: 0
  }
  const notices = t.mock.method(email, 'sendDomainChangeEmail', async () => {})
  const globalChange = t.mock.method(dns, 'setServers', () => { throw Error('unexpected global change') })
  const Resolver = dns.Resolver
  t.mock.method(dns, 'Resolver', function (options) {
    const probe = { options, names: {} }
    state.attempts.push(probe)
    if (loopbackPort) {
      const resolver = new Resolver(options)
      resolver.setServers = servers => {
        probe.servers = servers
        Resolver.prototype.setServers.call(resolver, ['127.0.0.1:' + loopbackPort])
      }
      return resolver
    }
    const records = { ...valid, ...state.replies.shift() }
    const read = async (key, name) => {
      probe.names[key] = name
      const value = records[key]
      if (typeof value === 'string') throw Object.assign(Error('synthetic DNS error'), { code: value })
      return value
    }
    return {
      setServers: servers => { probe.servers = servers },
      resolveTxt: name => read('txt', name),
      resolve4: name => read('a', name),
      resolve6: name => read('aaaa', name),
      resolveCname: name => read(name === host ? 'cname' : 'txtAlias', name),
      cancel: () => {}
    }
  })
  for (const method of ['resolveTxt', 'resolve4', 'resolve6']) {
    t.mock.method(dns, method, async name => {
      state.recursive.push([method, name])
      if (method === 'resolveTxt') return state.recursiveTxt ?? [['other'], [expected]]
      if (method === 'resolve6') return ['2001:db8::1']
      return []
    })
  }
  const db = table => ({
    where() { return this },
    whereIn() { return this },
    forUpdate() { state.locks.push(table); return this },
    first: async () => ({
      users: state.user, projects: state.project, project_admins: state.admin,
      deploys: state.active, cars_domain_claims: state.claim
    })[table],
    insert: async value => state.writes.push([table, value]),
    update: async value => state.writes.push([table, value]),
    join() { return this },
    select: async () => [{ email: 'owner@example.invalid' }]
  })
  db.transaction = async run => { state.transactions++; return run(db) }
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.auth = { identityKey: state.user?.identity_key }
    req.db = db
    next()
  })
  app.use('/project', router)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  async function request(domain = host, type = 'frontend') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/project/' + id + '/domains/' + type, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domain, dnsServer: '192.0.2.3', authoritative: true, publisher, expectedRecord: 'forged' }),
      signal: AbortSignal.timeout(3000)
    })
    await response.json()
    return response.status
  }
  t.after(() => assert.equal(globalChange.mock.callCount(), 0))
  return { request, state, notices }
}

test('a missing proof gets one fresh, fixed-authority check before the existing claim transaction and email', async t => {
  const { request, state, notices } = await fixture(t)
  state.replies.push({ txt: 'ENODATA' }, { txt: [[expected.slice(0, 20), expected.slice(20)]] })
  assert.equal(await request(host.toUpperCase()), 200)
  assert.equal(state.attempts.length, 2)
  for (const attempt of state.attempts) {
    assert.deepEqual(attempt.servers, ['64.6.44.5'])
    assert.equal(attempt.options.tries, 1)
    assert.ok(attempt.options.timeout > 0 && attempt.options.timeout <= 1000)
    assert.deepEqual(attempt.names, { txt: 'cars_project.' + host, a: host, aaaa: host, cname: host, txtAlias: 'cars_project.' + host })
  }
  assert.deepEqual(state.recursive, [])
  assert.deepEqual(state.locks, ['projects', 'cars_domain_claims'])
  assert.deepEqual(state.writes.slice(0, 2), [
    ['cars_domain_claims', { domain: host, project_id: 7 }],
    ['projects', { frontend_custom_domain: host }]
  ])
  assert.equal(state.writes[2][0], 'logs')
  assert.equal(state.transactions, 1)
  assert.equal(notices.mock.callCount(), 1)
})

test('conflicts and resolver failures fail closed, without mixing answers, recursive fallback or mutations', async t => {
  const { request, state, notices } = await fixture(t)
  const log = t.mock.method(require('../dist/src/logger').default, 'info', () => {})
  for (const bad of [
    { txt: [[expected + 'other']] }, { txt: [[expected], [expected]] }, { txt: [[expected], ['other']] },
    { txt: [[expected, 'other']] }, { txt: [['wrong-project']] }, { a: ['192.0.2.1'] }, { a: [...valid.a, ...valid.a] },
    { aaaa: ['2001:db8::1'] }, { aaaa: 'ENOTFOUND' }, { aaaa: 'ETIMEOUT' }, { txt: 'ESERVFAIL' },
    { a: 'EREFUSED' }, { a: 'ENODATA', txt: [['wrong']] }, { cname: ['alias.invalid'] }, { txtAlias: ['alias.invalid'] }
  ]) {
    const count = state.attempts.length
    state.replies.push(bad)
    assert.equal(await request(), 400)
    assert.equal(state.attempts.length, count + 1)
  }
  const count = state.attempts.length
  state.replies.push({ txt: 'ENODATA' }, { a: 'ENODATA' })
  assert.equal(await request(), 400)
  assert.equal(state.attempts.length, count + 2)
  assert.deepEqual(state.recursive, [])
  assert.equal(state.transactions, 0)
  assert.equal(notices.mock.callCount(), 0)
  assert.equal(log.mock.callCount(), state.attempts.length)
  for (const { arguments: [fields, message] } of log.mock.calls) {
    assert.equal(message, 'Play authoritative DNS verification')
    assert.deepEqual(Object.keys(fields).sort(), ['attempt', 'elapsedMs', 'outcome'])
    assert.ok(['missing', 'conflict', 'unavailable'].includes(fields.outcome))
  }
})

test('registration and project membership, publisher, shared TLS, frontend and one-label gates precede DNS', async t => {
  const { request, state } = await fixture(t)
  const user = state.user
  state.user = undefined
  assert.equal(await request(), 401)
  state.user = user
  state.admin = false
  assert.equal(await request(), 403)
  state.admin = true
  state.project.deletion_requested_at = 'pending'
  assert.equal(await request(), 409)
  delete state.project.deletion_requested_at
  state.user.identity_key = '03' + 'b'.repeat(64)
  assert.equal(await request(), 403)
  state.user.identity_key = publisher
  assert.equal(await request(host, 'backend'), 403)
  assert.equal(await request('deep.' + host), 403)
  assert.equal(await request('play.bitgenius.net'), 403)
  process.env.CARS_PLAY_SHARED_TLS = 'false'
  assert.equal(await request(), 403)
  assert.deepEqual([state.attempts, state.recursive, state.writes], [[], [], []])
})

test('disabled and unrelated domains retain recursive TXT matching and IPv6 support', async t => {
  const { request, state } = await fixture(t)
  assert.equal(await request('customer.example'), 200)
  delete process.env.CARS_PLAY_AUTHORITATIVE_DNS
  assert.equal(await request(), 200)
  process.env.CARS_PLAY_AUTHORITATIVE_DNS = 'false'
  state.recursiveTxt = [['wrong']]
  assert.equal(await request(), 400)
  assert.deepEqual(state.attempts, [])
  assert.deepEqual(state.recursive, [
    ['resolveTxt', 'cars_project.customer.example'], ['resolve4', 'customer.example'], ['resolve6', 'customer.example'],
    ['resolveTxt', 'cars_project.' + host], ['resolve4', host], ['resolve6', host], ['resolveTxt', 'cars_project.' + host]
  ])
})

test('a replacement cannot release an existing serving domain or claim the new name', async t => {
  const { request, state, notices } = await fixture(t)
  state.project.frontend_custom_domain = 'old.example.org'
  assert.equal(await request('new.example.org'), 409)
  assert.deepEqual(state.writes, [])
  assert.equal(notices.mock.callCount(), 0)
  assert.equal(await request('old.example.org'), 200)
})

test('valid authoritative proof cannot override a busy project or another project’s claim', async t => {
  const { request, state, notices } = await fixture(t)
  state.active = { id: 8 }
  assert.equal(await request(), 409)
  state.active = null
  state.claim = { project_id: 9 }
  assert.equal(await request(), 409)
  assert.equal(state.attempts.length, 2)
  assert.deepEqual(state.writes, [])
  assert.equal(notices.mock.callCount(), 0)
})

test('the native resolver accepts the owned A and TXT with authoritative NODATA, and rejects a competing IPv6 route', async t => {
  // A test-only authority bound to loopback. Return the original question,
  // no other sections, and at most one exact answer with a 30-second TTL.
  const socket = require('node:dgram').createSocket('udp4')
  socket.bind(0, '127.0.0.1')
  await once(socket, 'listening')
  t.after(() => socket.close())
  const { request, state } = await fixture(t, socket.address().port)
  let ipv6 = false, dropAAAA = false
  const queries = []
  socket.on('message', (packet, origin) => {
    const end = packet.indexOf(0, 12) + 5
    const type = packet.readUInt16BE(end - 4)
    const labels = []
    for (let i = 12; packet[i]; i += packet[i] + 1) labels.push(packet.toString('ascii', i + 1, i + 1 + packet[i]))
    const name = labels.join('.').toLowerCase()
    queries.push([type, name])
    if (type === 28 && dropAAAA) return
    let value
    if (type === 1 && name === host) value = Buffer.from([64, 6, 44, 2])
    if (type === 16 && name === 'cars_project.' + host) value = Buffer.from(String.fromCharCode(expected.length) + expected)
    if (type === 28 && ipv6 && name === host) value = Buffer.from('20010db8000000000000000000000001', 'hex')
    const question = Buffer.from(packet.subarray(0, end))
    question.writeUInt16BE(0x8400, 2) // authoritative response
    question.writeUInt16BE(value ? 1 : 0, 6)
    question.fill(0, 8, 12)
    const answer = value ? Buffer.concat([Buffer.from([0xc0, 12, 0, type, 0, 1, 0, 0, 0, 30, 0, value.length]), value]) : Buffer.alloc(0)
    socket.send(Buffer.concat([question, answer]), origin.port, '127.0.0.1')
  })
  assert.equal(await request(), 200)
  assert.deepEqual(queries.sort(), [[1, host], [16, 'cars_project.' + host], [28, host], [5, host], [5, 'cars_project.' + host]].sort())
  ipv6 = true
  assert.equal(await request(), 400)
  dropAAAA = true
  assert.equal(await request(), 400, 'a timed out IPv6 check is not proof of absence')
  assert.equal(state.attempts.length, 3)
  assert.equal(state.transactions, 1)
  assert.deepEqual(state.recursive, [])
})
