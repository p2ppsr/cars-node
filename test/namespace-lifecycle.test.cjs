const assert = require('node:assert/strict')
const test = require('node:test')

const {
  ensure,
  namespaceDocument,
  bindingDocument,
  networkPolicyDocument,
  bindingIsValid,
  namespaceIsValid,
  networkPolicyIsValid,
  verifyNamespaceLifecyclePermissions,
} = require('../dist/src/namespace-lifecycle-server.js')
const { assertProjectId } = require('../dist/src/namespace-lifecycle.js')

const projectId = '0123456789abcdef0123456789abcdef'

test('lifecycle documents bind only the canonical CARS runtime identity', () => {
  const namespace = namespaceDocument(projectId)
  const binding = bindingDocument(projectId)
  const policy = networkPolicyDocument(projectId)
  assert.equal(namespace.metadata.name, `cars-project-${projectId}`)
  assert.equal(namespace.metadata.labels['cars.bsv.io/project-id'], projectId)
  assert.equal(namespace.metadata.labels['pod-security.kubernetes.io/enforce'], 'baseline')
  assert.equal(namespace.metadata.labels['pod-security.kubernetes.io/audit'], 'restricted')
  assert.equal(namespaceIsValid(namespace, projectId), true)
  assert.equal(binding.metadata.namespace, namespace.metadata.name)
  assert.equal(binding.roleRef.kind, 'ClusterRole')
  assert.equal(binding.roleRef.name, 'cars-project-runtime')
  assert.deepEqual(binding.subjects, [{
    kind: 'ServiceAccount',
    name: 'cars-operator-node',
    namespace: 'cars-operator-system',
  }])
  assert.equal(bindingIsValid(binding, projectId), true)
  assert.equal(policy.metadata.name, 'cars-tenant-baseline')
  assert.equal(policy.metadata.namespace, namespace.metadata.name)
  assert.deepEqual(policy.spec.podSelector, {})
  assert.deepEqual(policy.spec.policyTypes, ['Ingress', 'Egress'])
  assert.equal(policy.spec.egress.some(rule => rule.to?.some(peer => peer.ipBlock?.cidr === '0.0.0.0/0')), true)
  assert.equal(policy.spec.egress.some(rule => rule.ports?.some(port => port.port === 3306)), true)
  assert.equal(policy.spec.egress.some(rule => rule.ports?.some(port => port.port === 27017)), true)
  assert.equal(networkPolicyIsValid(policy, projectId), true)
  const kubernetesNormalized = structuredClone(policy)
  kubernetesNormalized.spec.egress[1] = {
    ports: kubernetesNormalized.spec.egress[1].ports,
    to: kubernetesNormalized.spec.egress[1].to,
  }
  assert.equal(networkPolicyIsValid(kubernetesNormalized, projectId), true)
  policy.spec.egress[policy.spec.egress.length - 1].ports.push({ protocol: 'TCP', port: 22 })
  assert.equal(networkPolicyIsValid(policy, projectId), false)
  binding.subjects.push({ kind: 'ServiceAccount', name: 'unexpected', namespace: 'default' })
  assert.equal(bindingIsValid(binding, projectId), false)
  delete namespace.metadata.labels['pod-security.kubernetes.io/enforce']
  assert.equal(namespaceIsValid(namespace, projectId), false)
})

test('lifecycle rejects names outside the 32-hex project boundary', () => {
  assert.doesNotThrow(() => assertProjectId(projectId))
  assert.throws(() => assertProjectId('../kube-system'))
  assert.throws(() => assertProjectId('ABCDEF0123456789ABCDEF0123456789'))
})

test('lifecycle permission readiness is bounded and concurrent', async () => {
  let active = 0
  let maximumActive = 0
  let calls = 0
  await verifyNamespaceLifecyclePermissions(async () => {
    calls += 1
    active += 1
    maximumActive = Math.max(maximumActive, active)
    await new Promise(resolve => setImmediate(resolve))
    active -= 1
    return 'yes\n'
  })
  assert.equal(calls, 12)
  assert.equal(maximumActive, 12)

  await assert.rejects(
    verifyNamespaceLifecyclePermissions(async check => check[0] === 'delete' ? 'no\n' : 'yes\n'),
    /ServiceAccount cannot delete namespaces/,
  )
})


test('kubectl JSON waits for stdout and stderr to close after process exit', async t => {
  const { EventEmitter } = require('node:events')
  const { PassThrough } = require('node:stream')
  const cp = require('node:child_process')
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  t.mock.method(cp, 'spawn', () => child)
  const { runKubectl } = require('../dist/src/namespace-lifecycle-server.js')
  let finished = false
  const output = runKubectl(['get', 'namespaces', '-o', 'json'], undefined, 1000)
    .then(value => { finished = true; return value })
  child.stdout.write('{"items":[')
  child.emit('exit', 0, null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false, 'process exit must not publish an incomplete JSON document')
  child.stdout.end('{"metadata":{"name":"owned"}}]}')
  child.stderr.end()
  child.emit('close', 0, null)
  assert.deepEqual(JSON.parse(await output), { items: [{ metadata: { name: 'owned' } }] })
})


test('kubectl failure includes trailing stderr after process exit', async t => {
  const { EventEmitter } = require('node:events')
  const { PassThrough } = require('node:stream')
  const child = new EventEmitter()
  for (const stream of ['stdin', 'stdout', 'stderr']) child[stream] = new PassThrough()
  child.kill = () => true
  t.mock.method(require('node:child_process'), 'spawn', () => child)
  const { runKubectl } = require('../dist/src/namespace-lifecycle-server.js')
  const output = runKubectl(['get', 'namespaces'], undefined, 1000)
  child.emit('exit', 1, null)
  child.stderr.end('last diagnostic')
  child.stdout.end()
  child.emit('close', 1, null)
  await assert.rejects(output, /exit 1.*last diagnostic/)
})

test('kubectl timeout remains a failure when SIGTERM exits zero', async t => {
  const { EventEmitter } = require('node:events')
  const { PassThrough } = require('node:stream')
  const child = new EventEmitter()
  for (const stream of ['stdin', 'stdout', 'stderr']) child[stream] = new PassThrough()
  const signals = []
  child.kill = signal => {
    signals.push(signal)
    queueMicrotask(() => {
      child.stdout.end('{}')
      child.stderr.end()
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
    })
    return true
  }
  t.mock.method(require('node:child_process'), 'spawn', () => child)
  const { runKubectl } = require('../dist/src/namespace-lifecycle-server.js')
  await assert.rejects(runKubectl(['get', 'namespaces'], undefined, 5), /timed out after 5ms/)
  assert.deepEqual(signals, ['SIGTERM'])
})

test('ensure applies in order, then overlaps only the exact namespaced readbacks', async () => {
  const namespace = namespaceDocument(projectId)
  const binding = bindingDocument(projectId)
  const policy = networkPolicyDocument(projectId)
  const commands = []
  const pending = []
  const run = ensure(projectId, (args, body) => {
    commands.push({ args, body })
    return new Promise(resolve => pending.push(resolve))
  })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const apply = ['apply', '--server-side', '--field-manager=cars-namespace-lifecycle', '-f', '-']
  for (const [index, body] of [namespace, binding, policy].entries()) {
    assert.equal(commands.length, index + 1)
    assert.deepEqual(commands[index], { args: apply, body })
    pending[index]('')
    await tick()
  }
  assert.deepEqual(commands.slice(3), [
    { args: ['-n', namespace.metadata.name, 'get', 'rolebinding', binding.metadata.name, '-o', 'json'], body: undefined },
    { args: ['-n', namespace.metadata.name, 'get', 'networkpolicy', policy.metadata.name, '-o', 'json'], body: undefined },
  ])
  pending[4](JSON.stringify(policy))
  pending[3](JSON.stringify(binding))
  await run
})

test('ensure stops on an invalid project or failed admission without starting later operations', async () => {
  let calls = 0
  await assert.rejects(ensure('malformed', async () => { calls++ }), /Invalid CARS project id/)
  assert.equal(calls, 0)
  for (const failure of [1, 2, 3]) {
    calls = 0
    await assert.rejects(ensure(projectId, async () => {
      if (++calls === failure) throw new Error('admission denied')
    }), /admission denied/)
    assert.equal(calls, failure)
  }
})

test('ensure rejects failed reads, malformed responses and drift in either object', async () => {
  for (const type of ['rolebinding', 'networkpolicy']) {
    for (const mode of ['denied', 'truncated', 'drift']) {
      const error = mode === 'denied' ? /forbidden/ : mode === 'truncated' ? SyntaxError :
        type === 'rolebinding' ? /RoleBinding verification failed/ : /NetworkPolicy verification failed/
      await assert.rejects(ensure(projectId, async args => {
        if (args[0] === 'apply') return ''
        if (args[3] === type) {
          if (mode === 'denied') throw new Error('forbidden')
          return mode === 'truncated' ? '{' : '{}'
        }
        return JSON.stringify(args[3] === 'rolebinding' ? bindingDocument(projectId) : networkPolicyDocument(projectId))
      }), error)
    }
  }
})

test('ensure waits for both reads and retains the first role binding failure', async () => {
  let settlePolicy
  let done = false
  const check = assert.rejects(ensure(projectId, async args => {
    if (args[0] === 'apply') return ''
    if (args[3] === 'rolebinding') throw new Error('binding unavailable')
    return new Promise((resolve, reject) => { settlePolicy = () => reject(new Error('policy unavailable')) })
  }), /binding unavailable/).then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  settlePolicy()
  await check
})
