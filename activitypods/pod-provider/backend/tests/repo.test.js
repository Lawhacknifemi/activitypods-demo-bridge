// Repository commits over a stand-in for the triplestore.
// Run from the backend folder: node --test tests/repo.test.js

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

// atproto-utils must be loaded before repo.js (they require each other).
const { Repo, hashToCid, dagCbor } = require('../helpers/atproto/atproto-utils');

const DID = 'did:plc:testtesttesttesttesttest';
const EMPTY_TREE = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm';

/** Answers the two queries Repo makes: a block by CID, and the latest commit. */
function triplestore() {
  const blocks = new Map();
  const commits = [];
  const storage = async (action, { resource, query }) => {
    if (action === 'insert') {
      if (resource['@type'].includes('Block')) blocks.set(resource.hasCid, resource.hasData);
      if (resource['@type'].includes('Commit')) commits.push(resource);
      return {};
    }
    if (action === 'query' && query.includes('atproto:Block')) {
      const cid = query.match(/atproto:hasCid "([^"]+)"/)[1];
      return blocks.has(cid) ? [{ data: { value: blocks.get(cid) } }] : [];
    }
    if (action === 'query') {
      const latest = commits[commits.length - 1];
      if (!latest) return [];
      return [{ seq: { value: String(latest.hasSeq) }, commitCid: { value: latest.hasCid }, commitData: { value: latest.hasData } }];
    }
    return {};
  };
  return { storage, blocks, commits };
}

const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
const signCall = async ({ unsignedCommitBytesBase64 }) => ({
  signatureBase64Url: crypto
    .sign('sha256', Buffer.from(unsignedCommitBytesBase64, 'base64'), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url')
});

const open = store => Repo.initialize(DID, store.storage, signCall, null, 'https://pod.example/alice');
const decodeBlock = async (store, cid) => dagCbor.decode(Buffer.from(store.blocks.get(cid), 'base64'));

async function write(repo, path, record) {
  const bytes = await dagCbor.encode(record);
  const cid = (await hashToCid(bytes)).toString();
  repo.tree = await repo.tree.add(path, cid);
  await repo.storeTreeDiff();
  const [collection, rkey] = path.split('/');
  const result = await repo.createCommit(collection, rkey, cid);
  await repo.storeBlock(cid, bytes);
  return { cid, result };
}

test.before(() => {
  console.log = () => {};
  console.info = () => {};
  console.warn = () => {};
});

test('the first commit of an empty repository links to a stored empty tree', async () => {
  const store = triplestore();
  await open(store);
  const commit = await decodeBlock(store, store.commits[0].hasCid);
  assert.strictEqual(String(commit.data), EMPTY_TREE);
  assert.strictEqual(commit.sig.length, 64);
  assert.deepStrictEqual(await decodeBlock(store, EMPTY_TREE), { e: [], l: null });
});

test('after a restart the tree is reloaded and further writes build on it', async () => {
  const store = triplestore();
  const first = await open(store);
  const written = new Map();
  for (let i = 0; i < 40; i += 1) {
    const path = `app.bsky.feed.post/r${i}`;
    written.set(path, (await write(first, path, { text: `post ${i}` })).cid);
  }

  const restarted = await open(store);
  assert.strictEqual(String(await restarted.tree.getPointer()), String(await first.tree.getPointer()));
  for (const [path, cid] of written) assert.strictEqual(await restarted.tree.get(path), cid);

  const { result } = await write(restarted, 'app.bsky.feed.post/after', { text: 'after restart' });
  const commit = await decodeBlock(store, result.commitCid);
  assert.strictEqual(String(commit.data), String(await restarted.tree.getPointer()));
  assert.ok(store.blocks.has(String(commit.data)), 'new root is stored');
  const { sig, ...unsigned } = commit;
  assert.ok(
    crypto.verify('sha256', Buffer.from(await dagCbor.encode(unsigned)), { key: keys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig)),
    'commit signature verifies'
  );
});

test('without a signing key nothing is committed', async () => {
  const store = triplestore();
  await assert.rejects(Repo.initialize(DID, store.storage, null, null, null), { type: 'SIGNING_UNAVAILABLE' });
  await assert.rejects(Repo.initialize(DID, store.storage, async () => ({}), null, 'https://pod.example/alice'), {
    type: 'SIGNING_FAILED'
  });
  assert.strictEqual(store.commits.length, 0);
});

test('a failed read of the latest commit does not start a new repository', async () => {
  const store = triplestore();
  await open(store);
  const flaky = async (action, params) => {
    if (action === 'query' && !params.query.includes('atproto:Block')) throw new Error('triplestore unavailable');
    return store.storage(action, params);
  };
  await assert.rejects(Repo.initialize(DID, flaky, signCall, null, 'https://pod.example/alice'), /unavailable/);
  assert.strictEqual(store.commits.length, 1);
});

