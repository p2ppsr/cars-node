const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { BuildQueue } = require('../dist/src/build-queue.js');

test('simultaneous builds reserve one slot before validation and transfer it in order', async () => {
  const queue = new BuildQueue();
  const first = queue.acquire(new EventEmitter());
  const second = queue.acquire(new EventEmitter());
  const third = queue.acquire(new EventEmitter());
  assert.equal(queue.active, true);
  assert.equal(queue.depth, 2);
  assert.equal(await queue.acquire(new EventEmitter()), undefined, 'full queue refuses immediately');

  const release = await first;
  release();
  release(); // A stale owner cannot release its successor's slot.
  assert.equal(queue.active, true, 'maintenance must not see an idle gap');
  assert.equal(queue.depth, 1);
  const fourth = queue.acquire(new EventEmitter());
  assert.equal(queue.depth, 2, 'new arrivals cannot bypass a handoff');
  (await second)();
  assert.equal(queue.depth, 1);
  (await third)();
  assert.equal(queue.depth, 0);
  (await fourth)();
  assert.equal(queue.active, false);
});

test('a disconnected waiter is removed without affecting the writer or the next waiter', async () => {
  const queue = new BuildQueue();
  const writer = new EventEmitter();
  const release = await queue.acquire(writer);
  const disconnected = new EventEmitter();
  const abandoned = queue.acquire(disconnected);
  const remaining = new EventEmitter();
  const next = queue.acquire(remaining);
  disconnected.emit('close');
  writer.emit('close');
  assert.equal(await abandoned, undefined);
  assert.equal(queue.depth, 1);
  assert.equal(queue.active, true);
  assert.equal(disconnected.listenerCount('close'), 0);
  release();
  (await next)();
  assert.equal(remaining.listenerCount('close'), 0);
  assert.equal(queue.active, false);
  assert.equal(await queue.acquire({ destroyed: true }), undefined);
  assert.equal(queue.active, false);
});

test('a long build times out only its waiters and frees queue capacity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = new BuildQueue();
  const release = await queue.acquire(new EventEmitter());
  const response = new EventEmitter();
  const expired = queue.acquire(response);
  t.mock.timers.tick(44_999);
  assert.equal(queue.depth, 1);
  const next = queue.acquire(new EventEmitter());
  t.mock.timers.tick(1);
  assert.equal(await expired, undefined);
  assert.equal(response.listenerCount('close'), 0);
  assert.equal(queue.depth, 1);
  assert.equal(queue.active, true);
  release();
  (await next)();
  assert.equal(queue.active, false);
});
