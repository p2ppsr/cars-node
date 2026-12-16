const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

test('runtime tool transfer binds both clients and their checkout', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-tools-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const tools = path.join(dir, 'runtime-tools')
  fs.mkdirSync(tools)
  const script = path.join(__dirname, '..', 'scripts/k8s/runtime-tools.sh')
  const run = (mode, digest, revision = 'a'.repeat(40)) => {
    fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\necho ' + revision + '\n', { mode: 0o700 })
    return spawnSync(script, [mode], {
      cwd: dir,
      env: { PATH: dir + ':' + process.env.PATH, EXPECTED_TOOL_DIGEST: digest },
      encoding: 'utf8',
    })
  }
  const sha = value => createHash('sha256').update(value).digest('hex')
  const expected = sha('a'.repeat(40) + '\n' +
    sha('first') + '  runtime-tools/helm\n' + sha('second') + '  runtime-tools/kubectl\n')
  fs.writeFileSync(path.join(tools, 'helm'), 'first')
  assert.notEqual(run('digest').status, 0)
  fs.writeFileSync(path.join(tools, 'kubectl'), 'second')
  assert.equal(run('digest').stdout.trim(), expected)
  assert.equal(run('verify', expected).status, 0)
  assert.notEqual(run('verify').status, 0)
  assert.notEqual(run('verify', expected, 'b'.repeat(40)).status, 0)
  fs.writeFileSync(path.join(tools, 'helm'), 'changed')
  assert.notEqual(run('verify', expected).status, 0)
  fs.unlinkSync(path.join(tools, 'helm'))
  fs.symlinkSync('kubectl', path.join(tools, 'helm'))
  assert.notEqual(run('digest').status, 0)
})
