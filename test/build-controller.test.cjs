const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const test = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { createBuildControllerApp } = require('../dist/src/build-controller-server.js');
const { deploymentWorkspaceRoot } = require('../dist/src/deployment-workspace.js');
const commands = require('../dist/src/process.js');

test('controller holds the slot through a failed build and cleanup, then runs a queued upload once',
  { timeout: 10_000 }, async t => {
    // Use the real HTTP handler with isolated, in-memory workspaces and no registry or Buildah.
    const previous = process.env;
    const token = 'controller-test-only'.repeat(2);
    process.env = { ...previous, CARS_BUILD_CONTROLLER_TOKEN: token, DOCKER_REGISTRY: 'registry.test' };
    t.after(() => { process.env = previous; });
    const projectId = 'ab'.repeat(16);
    const digest = 'sha256:' + 'a'.repeat(64);
    const cleanupStarted = Promise.withResolvers();
    const finishCleanup = Promise.withResolvers();
    const actions = [];
    t.mock.method(fs, 'realpath', async p => p);
    t.mock.method(fs, 'rm', async () => {});
    t.mock.method(fs, 'readFile', async () => digest);
    t.mock.method(commands, 'runCommand', async (_, [action]) => {
      if (action === '--version') return '';
      actions.push(action);
      if (actions.length === 1) throw new Error('synthetic build failure');
      if (action === 'rmi') {
        cleanupStarted.resolve();
        await finishCleanup.promise;
      }
    });

    const app = createBuildControllerApp({ authFile: '/mock/auth', certDir: '/mock/certs' });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => {
      finishCleanup.resolve();
      server.close();
      server.closeAllConnections();
    });
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const health = () => fetch(url + '/health/ready').then(r => r.json());
    const submit = deploymentId => fetch(url + '/v1/build', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'frontend', projectId, deploymentId,
        contextDir: deploymentWorkspaceRoot(projectId, deploymentId) + '/source/frontend',
        image: `registry.test/cars-project-${projectId}/frontend:${deploymentId}`,
      }),
    });

    const failed = submit('11'.repeat(16));
    await cleanupStarted.promise;
    const next = submit('22'.repeat(16));
    let state = await health();
    // The two requests use separate loopback connections.
    for (let i = 0; !state.queuedBuilds && i < 10; i++) {
      await wait(20);
      state = await health();
    }
    assert.equal(state.buildActive, true);
    assert.equal(state.queuedBuilds, 1);
    assert.deepEqual(actions, ['build', 'rmi']);
    finishCleanup.resolve();
    assert.equal((await failed).status, 500);
    const response = await next;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).digest, digest);
    assert.deepEqual(actions, ['build', 'rmi', 'build', 'push', 'rmi']);
    assert.equal((await health()).buildActive, false);
  });
