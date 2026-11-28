// Canonical-form tests for the ATProto Merkle Search Tree.
// Run from the backend folder: node --test tests/mst.test.js
//
// The oracle below builds the tree directly from the spec's definition, without using any MST code.
// A repo's commit signs the root CID, so after any sequence of writes the root must match it exactly.
// Spec: https://atproto.com/specs/repository#mst-structure

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

// atproto-utils must be loaded before anything else in helpers/atproto (circular require).
const { MST, MemoryStorage } = require('../helpers/atproto/atproto-utils');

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

/** CID of the node at `layer` covering `keys` (sorted). */
function buildNode(keys, values, layer) {
  const node = { l: null, e: [] };
  let gap = [];
  let previousKey = '';
  const closeGap = () => {
    if (gap.length === 0) return;
    const child = buildNode(gap, values, layer - 1);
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
  return cidOf(dagCbor.encode(node));
}

function canonicalRoot(values) {
  const keys = [...values.keys()].sort();
  const top = keys.reduce((max, key) => Math.max(max, layerOf(key)), 0);
  return buildNode(keys, values, top).toString();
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

async function reload(tree) {
  const storage = new MemoryStorage();
  for (const [, nodeData] of await tree.collectAllNodes()) await storage.put(nodeData);
  return MST.load(storage, await tree.getPointer());
}

// ── Tests ────────────────────────────────────────────────────────────────────

test('every insert produces the canonical tree, whatever the order', async () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const random = rng(seed);
    let tree = MST.create(new MemoryStorage());
    const values = new Map();
    for (const key of pickKeys(random, 1 + Math.floor(random() * 25))) {
      values.set(key, valueFor(key));
      tree = await tree.add(key, values.get(key));
      assert.strictEqual(await rootOf(tree), canonicalRoot(values), `seed ${seed}, after adding ${key}`);
    }
  }
});

test('mixed inserts, updates and deletes stay canonical, including after a reload', async () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const random = rng(seed + 1000);
    const keys = pickKeys(random, 20);
    let tree = MST.create(new MemoryStorage());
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
      assert.strictEqual(await rootOf(tree), canonicalRoot(values), `seed ${seed}, step ${step}, key ${key}`);
      if (step % 11 === 10) tree = await reload(tree);
    }
  }
});

test('a repo emptied by deletes accepts new records canonically', async () => {
  for (const high of POOL.slice(1).map(bucket => bucket[0]).filter(Boolean)) {
    const low = POOL[0][0];
    let tree = MST.create(new MemoryStorage());
    tree = await tree.add(high, valueFor(high));
    tree = await tree.delete(high);
    assert.strictEqual(await rootOf(tree), canonicalRoot(new Map()), `emptied after ${high}`);
    tree = await tree.add(low, valueFor(low));
    assert.strictEqual(await rootOf(tree), canonicalRoot(new Map([[low, valueFor(low)]])), `refilled after ${high}`);
  }
});

test('deleting or updating a missing key is an error', async () => {
  const tree = await MST.create(new MemoryStorage()).add(POOL[0][0], valueFor(POOL[0][0]));
  await assert.rejects(tree.delete(POOL[0][1]), /no record with key/);
  await assert.rejects(tree.update(POOL[0][1], valueFor(POOL[0][1])), /no record with key/);
});
