// Run from the backend folder: node --test tests/commit-queue.test.js

const test = require('node:test');
const assert = require('node:assert');
const { createCommitQueue } = require('../helpers/atproto/commit-queue');

const silent = { warn() {} };
const commit = (did, n) => ({ did, commitCid: `${did}-${n}`, rev: n });
const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('enqueue returns before the send finishes', async () => {
  const gate = deferred();
  const queue = createCommitQueue({ send: () => gate.promise, logger: silent });
  assert.strictEqual(queue.enqueue('did:a', commit('did:a', 1)), true);
  assert.strictEqual(queue.pending, 1);
  gate.resolve();
  assert.strictEqual(await queue.drain(1000), true);
  assert.strictEqual(queue.pending, 0);
});

test('commits for one DID are sent one at a time, in order', async () => {
  const sent = [];
  const gates = [deferred(), deferred(), deferred()];
  let inFlight = 0;
  let maxInFlight = 0;
  const queue = createCommitQueue({
    send: async event => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await gates[event.rev - 1].promise;
      sent.push(event.rev);
      inFlight -= 1;
    },
    logger: silent
  });
  [1, 2, 3].forEach(n => queue.enqueue('did:a', commit('did:a', n)));
  // Release out of order: the queue must still send 1, 2, 3.
  gates[2].resolve();
  gates[1].resolve();
  await tick();
  assert.deepStrictEqual(sent, []);
  gates[0].resolve();
  await queue.drain(1000);
  assert.deepStrictEqual(sent, [1, 2, 3]);
  assert.strictEqual(maxInFlight, 1);
});

test('a slow DID does not hold up another DID', async () => {
  const slow = deferred();
  const sent = [];
  const queue = createCommitQueue({
    send: async event => {
      if (event.did === 'did:slow') await slow.promise;
      sent.push(event.commitCid);
    },
    logger: silent
  });
  queue.enqueue('did:slow', commit('did:slow', 1));
  queue.enqueue('did:fast', commit('did:fast', 1));
  await tick();
  assert.deepStrictEqual(sent, ['did:fast-1']);
  slow.resolve();
  await queue.drain(1000);
  assert.deepStrictEqual(sent, ['did:fast-1', 'did:slow-1']);
});

test('a failed send is logged and the next commit still goes out', async () => {
  const warnings = [];
  const sent = [];
  const queue = createCommitQueue({
    send: async event => {
      if (event.rev === 1) throw new Error('Connection error');
      sent.push(event.rev);
    },
    logger: { warn: message => warnings.push(message) }
  });
  queue.enqueue('did:a', commit('did:a', 1));
  queue.enqueue('did:a', commit('did:a', 2));
  assert.strictEqual(await queue.drain(1000), true);
  assert.deepStrictEqual(sent, [2]);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /did:a-1.*Connection error/);
});

test('beyond maxPending, commits are dropped with a warning instead of piling up', async () => {
  const gate = deferred();
  const warnings = [];
  const queue = createCommitQueue({
    send: () => gate.promise,
    logger: { warn: message => warnings.push(message) },
    maxPending: 2
  });
  assert.strictEqual(queue.enqueue('did:a', commit('did:a', 1)), true);
  assert.strictEqual(queue.enqueue('did:b', commit('did:b', 1)), true);
  assert.strictEqual(queue.enqueue('did:a', commit('did:a', 2)), false);
  assert.match(warnings[0], /dropped commit did:a-2/);
  gate.resolve();
  await queue.drain(1000);
  assert.strictEqual(queue.enqueue('did:a', commit('did:a', 3)), true);
  await queue.drain(1000);
});

test('drain gives up after its timeout and reports what is left', async () => {
  const queue = createCommitQueue({ send: () => new Promise(() => {}), logger: silent });
  queue.enqueue('did:a', commit('did:a', 1));
  const started = Date.now();
  assert.strictEqual(await queue.drain(50), false);
  assert.ok(Date.now() - started < 1000);
  assert.strictEqual(queue.pending, 1);
});
