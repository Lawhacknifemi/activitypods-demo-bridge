// Run from the backend folder: node --test tests/provisioning.test.js

const test = require('node:test');
const assert = require('node:assert');
const { provisionIdentity, retryDelay, RETRY_DELAYS_MS } = require('../helpers/atproto/provisioning');

const HANDLE = 'alice.pod.example';

/** An account, its stored state and a PLC directory, all in memory. */
function world() {
  const w = {
    binding: null,
    state: null,
    directory: new Map(),
    keysCreated: 0,
    signed: 0,
    published: [],
    directoryDown: false,
    reject: false,
    failBindingDid: false
  };
  const copy = value => (value ? JSON.parse(JSON.stringify(value)) : value);
  w.deps = {
    now: () => 1_000_000,
    getBinding: async () => copy(w.binding),
    saveBinding: async fields => {
      if (fields.atprotoDid && w.failBindingDid) throw new Error('triplestore unavailable');
      w.binding = { ...fields };
    },
    createKeys: async () => {
      w.keysCreated += 1;
      return { atSigningKeyRef: 'commit-ref', atRotationKeyRef: 'rotation-ref' };
    },
    publicKey: async purpose => `z-${purpose}`,
    prepareGenesis: async ({ handle, commitKey }) => {
      w.signed += 1;
      return { did: `did:plc:attempt${w.signed}`, operation: { handle, commitKey, sig: `sig${w.signed}` } };
    },
    resolveDid: async did => {
      if (w.directoryDown) throw new Error('directory unreachable');
      return w.directory.get(did) || null;
    },
    publishGenesis: async (did, operation) => {
      w.published.push({ did, operation });
      if (w.reject) throw Object.assign(new Error('rejected'), { data: { rejected: true } });
      w.directory.set(did, {
        id: did,
        alsoKnownAs: [`at://${operation.handle}`],
        verificationMethod: [{ id: `${did}#atproto`, publicKeyMultibase: operation.commitKey }]
      });
    },
    loadState: async () => copy(w.state),
    saveState: async state => {
      w.state = copy(state);
    },
    clearState: async () => {
      w.state = null;
    }
  };
  w.run = () => provisionIdentity(w.deps, HANDLE);
  return w;
}

test('a reachable directory gives a ready account', async () => {
  const w = world();
  assert.deepStrictEqual(await w.run(), { status: 'ready', did: 'did:plc:attempt1' });
  assert.strictEqual(w.binding.atprotoDid, 'did:plc:attempt1');
  assert.strictEqual(w.binding.atSigningKeyRef, 'commit-ref');
  assert.strictEqual(w.state, null);
});

test('while the directory is down the account is pending; retries reuse keys and the signed operation', async () => {
  const w = world();
  w.directoryDown = true;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    assert.strictEqual((await w.run()).status, 'pending');
    assert.strictEqual(w.state.attempts, attempt);
    assert.ok(w.state.nextAttemptAt > 1_000_000);
    assert.strictEqual(w.binding.atprotoDid, undefined);
  }
  w.directoryDown = false;
  assert.deepStrictEqual(await w.run(), { status: 'ready', did: 'did:plc:attempt1' });
  assert.deepStrictEqual([w.keysCreated, w.signed, w.published.length], [1, 1, 1]);
});

test('an operation that arrived is adopted, not sent again', async () => {
  const w = world();
  w.failBindingDid = true;
  assert.strictEqual((await w.run()).status, 'pending');
  w.failBindingDid = false;
  assert.strictEqual((await w.run()).did, 'did:plc:attempt1');
  assert.deepStrictEqual([w.signed, w.published.length], [1, 1]);
});

test('a refused operation is replaced by a newly signed one', async () => {
  const w = world();
  w.reject = true;
  assert.strictEqual((await w.run()).status, 'pending');
  assert.strictEqual(w.state.operation, undefined);
  w.reject = false;
  assert.strictEqual((await w.run()).did, 'did:plc:attempt2');
  assert.strictEqual(w.keysCreated, 1);
});

test('a published document that names another key is not accepted', async () => {
  const w = world();
  const publish = w.deps.publishGenesis;
  w.deps.publishGenesis = (did, operation) => publish(did, { ...operation, commitKey: 'z-someone-else' });
  const result = await w.run();
  assert.strictEqual(result.status, 'pending');
  assert.match(result.error, /does not match/);
  assert.strictEqual(w.binding.atprotoDid, undefined);
});

test('an account that already has a DID is left alone', async () => {
  const w = world();
  w.binding = { atprotoDid: 'did:plc:existing' };
  w.state = { attempts: 2 };
  assert.deepStrictEqual(await w.run(), { status: 'ready', did: 'did:plc:existing' });
  assert.deepStrictEqual([w.keysCreated, w.signed, w.published.length, w.state], [0, 0, 0, null]);
});

test('retry delays grow and then stay at the last step', () => {
  const exact = attempts => retryDelay(attempts, () => 0.5);
  assert.deepStrictEqual([1, 2, 3, 4, 5, 50].map(exact), [...RETRY_DELAYS_MS, RETRY_DELAYS_MS.at(-1)]);
});
