const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { generatePackageJson, generateDockerfile } = require('../dist/src/utils.js')

function checkGeneratedRuntime(dependencies, shouldLoad) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cars-generated-runtime-'))
  try {
    const packageJson = generatePackageJson(dependencies)
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(packageJson))
    execFileSync('npm', ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: directory, timeout: 120000, stdio: 'pipe'
    })
    // Exercise the very command executed by the generated image build.
    const modern = dependencies['@bsv/overlay-express'] === '2.10.0'
    const file = generateDockerfile(false, modern)
    if (modern) {
      const command = JSON.parse(file.match(/^CMD (.+)$/m)[1])
      fs.writeFileSync(path.join(directory, 'index.ts'), "import OverlayExpress from '@bsv/overlay-express'; const server: any = OverlayExpress; if (!server.prototype.close) process.exit(1)")
      execFileSync(process.execPath, command.slice(6), { cwd: directory, timeout: 30000, stdio: 'pipe' })
    }
    const smokeCommand = file.match(/^RUN node --input-type=module -e "([^"]+)"$/m)
    assert.ok(smokeCommand, 'Generated image must check the ESM runtime before deployment')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', smokeCommand[1]], {
      cwd: directory, encoding: 'utf8', timeout: 30000
    })
    assert.ifError(result.error)
    if (shouldLoad) assert.equal(result.status, 0, result.stderr)
    else {
      assert.notEqual(result.status, 0)
      // The generated dependency graph may reach wallet-toolbox-client's
      // missing SDK import before the overlay's missing named export.
      assert.match(result.stderr, /does not provide an export named 'createPublicHTTPSFetch'|ERR_MODULE_NOT_FOUND.*@bsv\/sdk\/dist\/esm\/src\/primitives\/SafeRecord\.js' imported from .*@bsv\/wallet-toolbox-client\/out\/index\.client\.mjs/)
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test('generated backend preserves application pins and loads its actual ESM server', { timeout: 180000 }, () => {
  checkGeneratedRuntime({ '@bsv/sdk': '2.8.8', '@bsv/overlay': '2.6.2', mongodb: '7.6.0' }, true)
})

test('generated platform defaults load the current overlay dependency tree', { timeout: 180000 }, () => {
  checkGeneratedRuntime({}, true)
})

test('incompatible application pins fail the generated image build before rollout', { timeout: 180000 }, () => {
  checkGeneratedRuntime({ '@bsv/sdk': '2.6.0', '@bsv/overlay': '2.6.2' }, false)
})

test('generated backends accept an explicit 4.x SDK and matching published overlay family', { timeout: 180000 }, () => {
  checkGeneratedRuntime({
    '@bsv/sdk': '4.6.0', '@bsv/overlay': '2.9.0', '@bsv/overlay-express': '2.10.0',
    '@bsv/overlay-discovery-services': '2.2.13', mongodb: '7.10.1'
  }, true)
})
