// Tests for the repository tree (the ATProto Merkle Search Tree adapter).
// Run from the backend folder: node --test tests/repo-tree.test.js
//
// The oracle below builds the tree directly from the spec's definition, without using any tree code.
// A repo's commit signs the root CID, so after any sequence of writes the root must match it exactly.
// Spec: https://atproto.com/specs/repository#mst-structure

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { RepoTree } = require('../helpers/atproto/repo-tree');

let dagCbor;
let CID;
let createDigest;

test.before(async () => {
  dagCbor = await import('@ipld/dag-cbor');
  ({ CID } = await import('multiformats/cid'));
  ({ create: createDigest } = await import('multiformats/hashes/digest'));
});

// ── Oracle ───────────────────────────────────────────────────────────────────

const sha256 = data => crypto.createHash('sha256').update(data).digest();
const cidOf = bytes => CID.create(1, 0x71, createDigest(0x12, sha256(bytes)));

/** A key's layer: the number of leading zero 2-bit chunks in its SHA-256. */
function layerOf(key) {
  let layer = 0;
  for (const byte of sha256(key)) {
    for (const shift of [6, 4, 2, 0]) {
      if ((byte >> shift) & 3) return layer;
      layer += 1;
    }
  }
  return layer;
}

/** CID of the node at `layer` covering `keys` (sorted). `blocks` collects the encoded nodes. */
function buildNode(keys, values, layer, blocks) {
  const node = { l: null, e: [] };
  let gap = [];
  let previousKey = '';
  const closeGap = () => {
    if (gap.length === 0) return;
    const child = buildNode(gap, values, layer - 1, blocks);
    if (node.e.length === 0) node.l = child;
    else node.e[node.e.length - 1].t = child;
    gap = [];
  };
  for (const key of keys) {
    if (layerOf(key) !== layer) {
      gap.push(key);
      continue;
    }
    closeGap();
    let p = 0;
    while (p < previousKey.length && p < key.length && previousKey[p] === key[p]) p += 1;
    node.e.push({ p, k: new TextEncoder().encode(key.slice(p)), v: CID.parse(values.get(key)), t: null });
    previousKey = key;
  }
  closeGap();
  const bytes = dagCbor.encode(node);
  const cid = cidOf(bytes);
  blocks?.set(cid.toString(), bytes);
  return cid;
}

function canonicalRoot(values, blocks) {
  const keys = [...values.keys()].sort();
  const top = keys.reduce((max, key) => Math.max(max, layerOf(key)), 0);
  return buildNode(keys, values, top, blocks).toString();
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Deterministic random numbers, so a failure can be reproduced. */
function rng(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

// Random keys are mostly layer 0, so mix in a pool of higher-layer keys to exercise splits and merges.
const POOL = (() => {
  const byLayer = [[], [], [], [], []];
  for (let i = 0; i < 20000; i += 1) {
    const key = `app.bsky.feed.post/k${i.toString(36)}`;
    const bucket = byLayer[Math.min(layerOf(key), 4)];
    if (bucket.length < 150) bucket.push(key);
  }
  return byLayer;
})();

function pickKeys(random, count) {
  const chosen = new Set();
  while (chosen.size < count) {
    const bucket = POOL[Math.floor(random() * POOL.length)];
    if (bucket.length) chosen.add(bucket[Math.floor(random() * bucket.length)]);
  }
  return [...chosen];
}

const valueFor = key => cidOf(Buffer.from(`value:${key}`)).toString();
const rootOf = async tree => (await tree.getPointer()).toString();

/** A block store like the triplestore one: only what `persist` saved can be read back. */
function blockStore() {
  const blocks = new Map();
  const store = {
    blocks,
    reads: 0,
    read: async cid => {
      store.reads += 1;
      return blocks.get(cid) ?? null;
    },
    empty: () => RepoTree.empty(store.read),
    /** Save what a write created, as Repo.storeTreeDiff does. */
    persist: async tree => {
      const created = await tree.newBlocks();
      for (const [cid, bytes] of created) blocks.set(cid, bytes);
      return created.length;
    },
    reload: async tree => RepoTree.load(store.read, await rootOf(tree))
  };
  return store;
}

async function entriesOf(tree) {
  const entries = [];
  await tree.walkLeaves((key, value) => entries.push([key, value]));
  return entries;
}

const sorted = values => [...values].sort(([a], [b]) => (a < b ? -1 : 1));

// ── Tests ────────────────────────────────────────────────────────────────────

test('every insert produces the canonical tree, whatever the order', async () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const random = rng(seed);
    const store = blockStore();
    let tree = store.empty();
    const values = new Map();
    for (const key of pickKeys(random, 1 + Math.floor(random() * 25))) {
      values.set(key, valueFor(key));
      tree = await tree.add(key, values.get(key));
      await store.persist(tree);
      assert.strictEqual(await rootOf(tree), canonicalRoot(values), `seed ${seed}, after adding ${key}`);
    }
  }
});

test('mixed writes stay canonical, and what is stored can always be reloaded', async () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const random = rng(seed + 1000);
    const keys = pickKeys(random, 20);
    const store = blockStore();
    let tree = store.empty();
    const values = new Map();
    for (let step = 0; step < 80; step += 1) {
      const key = keys[Math.floor(random() * keys.length)];
      if (values.has(key) && random() < 0.3) {
        values.set(key, valueFor(`${key}#${step}`));
        tree = await tree.update(key, values.get(key));
      } else if (values.has(key)) {
        values.delete(key);
        tree = await tree.delete(key);
      } else {
        values.set(key, valueFor(key));
        tree = await tree.add(key, values.get(key));
      }
      await store.persist(tree);
      assert.strictEqual(await rootOf(tree), canonicalRoot(values), `seed ${seed}, step ${step}, key ${key}`);
      if (step % 11 === 10) {
        tree = await store.reload(tree);
        assert.deepStrictEqual(await entriesOf(tree), sorted(values), `seed ${seed}, reload at step ${step}`);
      }
    }
  }
});

test('a repo emptied by deletes accepts new records canonically', async () => {
  for (const high of POOL.slice(1).map(bucket => bucket[0]).filter(Boolean)) {
    const low = POOL[0][0];
    const store = blockStore();
    let tree = await store.empty().add(high, valueFor(high));
    await store.persist(tree);
    tree = await tree.delete(high);
    await store.persist(tree);
    assert.strictEqual(await rootOf(tree), canonicalRoot(new Map()), `emptied after ${high}`);
    tree = await tree.add(low, valueFor(low));
    assert.strictEqual(await rootOf(tree), canonicalRoot(new Map([[low, valueFor(low)]])), `refilled after ${high}`);
  }
});

test('trees stored in the spec encoding (as earlier versions wrote them) load and accept writes', async () => {
  const store = blockStore();
  const values = new Map(pickKeys(rng(7), 60).map(key => [key, valueFor(key)]));
  const root = canonicalRoot(values, store.blocks);
  let tree = RepoTree.load(store.read, root);
  assert.deepStrictEqual(await entriesOf(tree), sorted(values));
  const [first] = values.keys();
  values.delete(first);
  tree = await (await RepoTree.load(store.read, root)).delete(first);
  assert.strictEqual(await rootOf(tree), canonicalRoot(values));
});

test('a write reads and stores only the changed branch', async () => {
  const store = blockStore();
  let tree = store.empty();
  for (let i = 0; i < 600; i += 1) {
    const key = `app.bsky.feed.post/n${i}`;
    tree = await tree.add(key, valueFor(key));
    await store.persist(tree);
  }
  tree = await store.reload(tree);
  store.reads = 0;
  const key = 'app.bsky.feed.post/extra';
  const created = await store.persist(await tree.add(key, valueFor(key)));
  assert.ok(created <= 12, `stored ${created} blocks`);
  assert.ok(store.reads <= 60, `read ${store.reads} blocks of ${store.blocks.size}`);
});

test('a stored block that does not match its CID is rejected', async () => {
  const store = blockStore();
  const [key, other] = POOL[0];
  const tree = await store.empty().add(key, valueFor(key));
  await store.persist(tree);
  const root = await rootOf(tree);
  const wrong = new Map();
  canonicalRoot(new Map([[other, valueFor(other)]]), wrong);
  store.blocks.set(root, [...wrong.values()][0]);
  await assert.rejects((await RepoTree.load(store.read, root)).get(key), /does not match its CID/);
});

test('deleting or updating a missing key, or adding a present one, is an error', async () => {
  const [present, missing] = POOL[0];
  const tree = await blockStore().empty().add(present, valueFor(present));
  await assert.rejects(tree.delete(missing), /Could not find a record/);
  await assert.rejects(tree.update(missing, valueFor(missing)), /Could not find a record/);
  await assert.rejects(tree.add(present, valueFor(present)), /already a value/);
});
