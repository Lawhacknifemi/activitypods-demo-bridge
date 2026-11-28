// mst.js - Canonical atproto MST implementation for SemApps
// Ported from demo-pds-js/mst.js (ES module) to CommonJS
// Spec: https://atproto.com/specs/repository#mst-structure

const { hashToCid } = require('./atproto-utils');

// ─── Helpers ────────────────────────────────────────────────────────────────

function countPrefixLen(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

async function leadingZerosOnHash(key) {
  const crypto = require('node:crypto');
  const hash = crypto.createHash('sha256').update(Buffer.from(key)).digest();
  let total = 0;
  for (const byte of hash) {
    if (byte & 0xc0) break;
    if (byte === 0x00) { total += 4; continue; }
    if ((byte & 0xfc) === 0x00)      total += 3;
    else if ((byte & 0xf0) === 0x00) total += 2;
    else                              total += 1;
    break;
  }
  return total;
}

function isValidMstKey(key) {
  if (key.length > 256) return false;
  const parts = key.split('/');
  if (parts.length !== 2 || parts[1].length === 0) return false;
  return /^[a-zA-Z0-9_:.-]+$/.test(parts[0]) && /^[a-zA-Z0-9_:.-]+$/.test(parts[1]);
}

function ensureValidMstKey(key) {
  if (!isValidMstKey(key)) throw new Error(`Not a valid MST key: ${key}`);
}

// ─── NodeEntry ───────────────────────────────────────────────────────────────

class NodeEntry {
  constructor(kind, key = '', val = null, tree = null) {
    this.kind = kind; // 'leaf' | 'tree' | 'undefined'
    this.key  = key;
    this.val  = val;
    this.tree = tree;
  }
  isLeaf()      { return this.kind === 'leaf'; }
  isTree()      { return this.kind === 'tree'; }
  isUndefined() { return this.kind === 'undefined'; }
}

// ─── MemoryStorage ───────────────────────────────────────────────────────────

class MemoryStorage {
  constructor() { this.data = new Map(); }

  async put(nodeData) {
    const { dagCbor } = require('./atproto-utils');
    const bytes = await dagCbor.encode(nodeData);
    const cid   = await hashToCid(bytes);
    this.data.set(cid.toString(), { data: nodeData, bytes });
    return cid;
  }

  async get(cid) {
    const key   = typeof cid === 'string' ? cid : cid.toString();
    const entry = this.data.get(key);
    if (!entry) throw new Error(`CID not found in MemoryStorage: ${key}`);
    return entry.data;
  }
}

// ─── MST ─────────────────────────────────────────────────────────────────────

class MST {
  constructor(storage = null, entries = [], layer = 0) {
    this.storage   = storage;
    this.entries   = entries;
    this.layer     = layer;
    this._pointer  = null;
    this._validPtr = false;
  }

  static create(storage) {
    return new MST(storage, [], 0);
  }

  static async load(storage, cid) {
    const mst = new MST(storage, null, -1);
    mst._pointer  = cid;
    mst._validPtr = true;
    return mst;
  }

  // ── Layer ──────────────────────────────────────────────────────────────────

  async getLayer() {
    if (this.layer >= 0) return this.layer;
    const entries = await this.getEntries();
    for (const e of entries) {
      if (e.isLeaf()) { this.layer = await leadingZerosOnHash(e.key); return this.layer; }
    }
    for (const e of entries) {
      if (e.isTree()) {
        const cl = await e.tree.getLayer();
        if (cl >= 0) { this.layer = cl + 1; return this.layer; }
      }
    }
    return 0;
  }

  // ── Entries ────────────────────────────────────────────────────────────────

  async getEntries() {
    if (this.entries !== null) return this.entries;
    if (this._pointer) {
      const data = await this.storage.get(this._pointer);
      this.entries = await this.deserializeNodeData(data);
      return this.entries;
    }
    throw new Error('MST: no entries or pointer available');
  }

  setEntries(entries) { this.entries = entries; }

  // ── Pointer / CID ──────────────────────────────────────────────────────────

  async getPointer() {
    if (this._validPtr && this._pointer) return this._pointer;
    const entries  = await this.getEntries();
    const nodeData = await this.serializeNodeData(entries);
    const { dagCbor } = require('./atproto-utils');
    const bytes    = await dagCbor.encode(nodeData);
    this._pointer  = await hashToCid(bytes);
    this._validPtr = true;
    return this._pointer;
  }

  // ── Serialization (canonical atproto format) ───────────────────────────────
  //
  // Node CBOR map: { e: [ {p, k, v, t} ... ], l: CID|null }
  //   l  = left-most subtree CID (or null)
  //   e  = array of entries, each:
  //     p = prefix length shared with previous key (int)
  //     k = key suffix bytes (Uint8Array)
  //     v = record CID
  //     t = right subtree CID (or null)

  async serializeNodeData(entries) {
    let i        = 0;
    let lastKey  = '';
    let eArr     = [];
    let leftPtr  = null;

    // Optional leading tree node becomes `l`
    if (entries.length > 0 && entries[0].isTree()) {
      leftPtr = await entries[0].tree.getPointer();
      i++;
    }

    for (; i < entries.length; i++) {
      const entry = entries[i];

      if (entry.isLeaf()) {
        const prefixLen  = countPrefixLen(lastKey, entry.key);
        const keySuffix  = entry.key.slice(prefixLen);
        const kBytes     = new TextEncoder().encode(keySuffix);

        // val: store as CID object if it looks like a CID string
        let v = entry.val;
        if (typeof v === 'string' && /^bafy[a-z2-7]+$/.test(v)) {
          try {
            const { CID } = await import('multiformats/cid');
            v = CID.parse(v);
          } catch (_) {}
        }

        eArr.push({ p: prefixLen, k: kBytes, v, t: null });
        lastKey = entry.key;

      } else if (entry.isTree()) {
        // Tree after a leaf → right subtree of the previous entry
        if (eArr.length === 0) throw new Error('MST serialize: tree in invalid position');
        eArr[eArr.length - 1].t = await entry.tree.getPointer();

      } else {
        throw new Error('MST serialize: undefined entry');
      }
    }

    return { e: eArr, l: leftPtr };
  }

  async deserializeNodeData(data) {
    const eArr    = data.e || [];
    const leftPtr = data.l || null;
    const entries = [];
    let lastKey   = '';

    if (leftPtr) {
      entries.push(new NodeEntry('tree', '', null, await MST.load(this.storage, leftPtr)));
    }

    for (const item of eArr) {
      const suffix = new TextDecoder().decode(item.k);
      const key    = lastKey.slice(0, item.p) + suffix;

      let v = item.v;
      if (v && typeof v === 'object' && v.asCID) v = v.toString();

      entries.push(new NodeEntry('leaf', key, v));

      if (item.t) {
        entries.push(new NodeEntry('tree', key, null, await MST.load(this.storage, item.t)));
      }

      lastKey = key;
    }

    return entries;
  }

  // ── Mutation ───────────────────────────────────────────────────────────────

  async add(key, val, knownZeros = -1) {
    ensureValidMstKey(key);
    if (val === null || val === undefined) throw new Error('MST.add: value cannot be null');

    const keyZeros = knownZeros >= 0 ? knownZeros : await leadingZerosOnHash(key);
    const layer    = await this.getLayer();
    const newLeaf  = new NodeEntry('leaf', key, val);

    if (keyZeros === layer)  return this._addToLayer(newLeaf);
    if (keyZeros < layer)    return this._addToLowerLayer(key, val, keyZeros);
    return this._addToHigherLayer(key, val, keyZeros);
  }

  async _addToLayer(newLeaf) {
    const entries = await this.getEntries();
    const layer   = await this.getLayer();
    const idx     = this._findGtOrEqualLeafIndex(entries, newLeaf.key);

    if (idx < entries.length && entries[idx].isLeaf() && entries[idx].key === newLeaf.key) {
      throw new Error(`MST: key already exists: ${newLeaf.key}`);
    }

    const prev = entries[idx - 1];
    if (!prev || prev.isLeaf()) {
      // Far left, or preceded by a leaf: the new leaf simply goes here.
      const newEntries = [...entries];
      newEntries.splice(idx, 0, newLeaf);
      return new MST(this.storage, newEntries, layer);
    }

    // Preceded by a subtree whose key range straddles the new key: split it around the key and put
    // the leaf between the halves (reference: replaceWithSplit).
    const [subLeft, subRight] = await prev.tree._splitAround(newLeaf.key);
    const replacement = [];
    if (subLeft)  replacement.push(new NodeEntry('tree', '', null, subLeft));
    replacement.push(newLeaf);
    if (subRight) replacement.push(new NodeEntry('tree', '', null, subRight));
    return new MST(this.storage, [...entries.slice(0, idx - 1), ...replacement, ...entries.slice(idx)], layer);
  }

  async _addToLowerLayer(key, val, keyZeros) {
    const entries = await this.getEntries();
    const idx     = this._findGtOrEqualLeafIndex(entries, key);
    const prev    = idx > 0 ? entries[idx - 1] : new NodeEntry('undefined');

    let newEntries;
    if (prev.isTree()) {
      const newSub = await prev.tree.add(key, val, keyZeros);
      newEntries   = [...entries];
      newEntries[idx - 1] = new NodeEntry('tree', '', null, newSub);
    } else {
      const sub    = new MST(this.storage, [], this.layer - 1);
      const newSub = await sub.add(key, val, keyZeros);
      newEntries   = [...entries];
      newEntries.splice(idx, 0, new NodeEntry('tree', '', null, newSub));
    }
    return new MST(this.storage, newEntries, this.layer);
  }

  async _addToHigherLayer(key, val, keyZeros) {
    let [left, right] = await this._splitAround(key);
    const newLeaf     = new NodeEntry('leaf', key, val);

    // The first extra layer is the new root itself; every further layer between the old root and the
    // new key's layer needs a node of its own wrapping each side (reference: createParent).
    const extraLayers = keyZeros - (await this.getLayer());
    for (let i = 1; i < extraLayers; i++) {
      if (left)  left  = new MST(this.storage, [new NodeEntry('tree', '', null, left)],  (await left.getLayer())  + 1);
      if (right) right = new MST(this.storage, [new NodeEntry('tree', '', null, right)], (await right.getLayer()) + 1);
    }

    const newEntries = [];
    if (left)  newEntries.push(new NodeEntry('tree', '', null, left));
    newEntries.push(newLeaf);
    if (right) newEntries.push(new NodeEntry('tree', '', null, right));

    return new MST(this.storage, newEntries, keyZeros);
  }

  _findGtOrEqualLeafIndex(entries, key) {
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].isLeaf() && entries[i].key >= key) return i;
    }
    return entries.length;
  }

  // Split this node into the keys < `key` and the keys >= `key`. If a subtree straddles `key` it is
  // split too (recursively) — slicing entries alone leaves keys on the wrong side of the split.
  async _splitAround(key) {
    const entries  = await this.getEntries();
    const layer    = await this.getLayer();
    const idx      = this._findGtOrEqualLeafIndex(entries, key);
    let leftData   = entries.slice(0, idx);
    let rightData  = entries.slice(idx);

    const lastInLeft = leftData[leftData.length - 1];
    if (lastInLeft && lastInLeft.isTree()) {
      leftData = leftData.slice(0, -1);
      const [subLeft, subRight] = await lastInLeft.tree._splitAround(key);
      if (subLeft)  leftData  = [...leftData, new NodeEntry('tree', '', null, subLeft)];
      if (subRight) rightData = [new NodeEntry('tree', '', null, subRight), ...rightData];
    }

    const left  = leftData.length  > 0 ? new MST(this.storage, leftData,  layer) : null;
    const right = rightData.length > 0 ? new MST(this.storage, rightData, layer) : null;
    return [left, right];
  }

  // ── Update ─────────────────────────────────────────────────────────────────

  // Replace the value of an existing key. The tree's shape depends only on the keys, so only the
  // nodes on the path to this one change.
  async update(key, val) {
    ensureValidMstKey(key);
    if (val === null || val === undefined) throw new Error('MST.update: value cannot be null');
    const entries = await this.getEntries();
    const idx     = this._findGtOrEqualLeafIndex(entries, key);
    const found   = entries[idx];

    if (found && found.isLeaf() && found.key === key) {
      return this._newTree([...entries.slice(0, idx), new NodeEntry('leaf', key, val), ...entries.slice(idx + 1)]);
    }
    const prev = entries[idx - 1];
    if (prev && prev.isTree()) {
      const sub = await prev.tree.update(key, val);
      return this._newTree([...entries.slice(0, idx - 1), new NodeEntry('tree', '', null, sub), ...entries.slice(idx)]);
    }
    throw new Error(`MST: no record with key: ${key}`);
  }

  // ── Deletion ───────────────────────────────────────────────────────────────
  //
  // Ported from the reference atproto MST (@atproto/repo). The result must be *canonical*: exactly the
  // tree you would get by inserting the remaining keys into an empty tree, because the root CID is
  // what every commit signs. That is why removing a leaf between two subtrees merges them, an emptied
  // subtree is dropped, and a root left with a single child tree is collapsed (trimTop).

  async delete(key) {
    ensureValidMstKey(key);
    const altered = await this._deleteRecurse(key);
    return altered._trimTop();
  }

  async _newTree(entries) {
    return new MST(this.storage, entries, await this.getLayer());
  }

  async _deleteRecurse(key) {
    const entries = await this.getEntries();
    const idx     = this._findGtOrEqualLeafIndex(entries, key);
    const found   = entries[idx];

    // The key is a leaf at this level: remove it.
    if (found && found.isLeaf() && found.key === key) {
      const prev = entries[idx - 1];
      const next = entries[idx + 1];
      if (prev && prev.isTree() && next && next.isTree()) {
        // The two subtrees that flanked the leaf are now adjacent: they must become one.
        const merged = await prev.tree._appendMerge(next.tree);
        return this._newTree([
          ...entries.slice(0, idx - 1),
          new NodeEntry('tree', '', null, merged),
          ...entries.slice(idx + 2)
        ]);
      }
      return this._newTree([...entries.slice(0, idx), ...entries.slice(idx + 1)]);
    }

    // Otherwise it can only be inside the subtree just before idx.
    const prev = entries[idx - 1];
    if (prev && prev.isTree()) {
      const sub        = await prev.tree._deleteRecurse(key);
      const subEntries = await sub.getEntries();
      if (subEntries.length === 0) {
        return this._newTree([...entries.slice(0, idx - 1), ...entries.slice(idx)]);
      }
      return this._newTree([
        ...entries.slice(0, idx - 1),
        new NodeEntry('tree', '', null, sub),
        ...entries.slice(idx)
      ]);
    }

    throw new Error(`MST: no record with key: ${key}`);
  }

  // Concatenate two same-layer nodes (every key in `other` is greater than every key in `this`).
  async _appendMerge(other) {
    const a = await this.getEntries();
    const b = await other.getEntries();
    const lastA  = a[a.length - 1];
    const firstB = b[0];
    if (lastA && firstB && lastA.isTree() && firstB.isTree()) {
      const merged = await lastA.tree._appendMerge(firstB.tree);
      return this._newTree([...a.slice(0, -1), new NodeEntry('tree', '', null, merged), ...b.slice(1)]);
    }
    return this._newTree([...a, ...b]);
  }

  // A root whose only entry is a subtree is that subtree.
  async _trimTop() {
    const entries = await this.getEntries();
    // An emptied tree must forget its old height, or the next insert lands under empty layers.
    if (entries.length === 0) return MST.create(this.storage);
    if (entries.length === 1 && entries[0].isTree()) return entries[0].tree._trimTop();
    return this;
  }

  // ── Walk / Query ───────────────────────────────────────────────────────────

  async walkLeaves(callback) {
    const entries = await this.getEntries();
    for (const e of entries) {
      if (e.isLeaf())       await callback(e.key, e.val);
      else if (e.isTree())  await e.tree.walkLeaves(callback);
    }
  }

  async getKeys() {
    const keys = [];
    await this.walkLeaves(k => keys.push(k));
    return keys.sort();
  }

  async get(key) {
    const entries = await this.getEntries();
    for (const e of entries) {
      if (e.isLeaf() && e.key === key) return e.val;
      if (e.isTree()) {
        const r = await e.tree.get(key);
        if (r !== null) return r;
      }
    }
    return null;
  }

  // Collect all reachable nodes (for CAR completeness)
  async collectAllNodes() {
    const seen  = new Set();
    const nodes = [];
    const walk  = async node => {
      const ptr = await node.getPointer();
      const key = ptr.toString();
      if (seen.has(key)) return;
      seen.add(key);
      const entries  = await node.getEntries();
      const nodeData = await node.serializeNodeData(entries);
      nodes.push([ptr, nodeData]);
      for (const e of entries) {
        if (e.isTree()) await walk(e.tree);
      }
    };
    await walk(this);
    return nodes;
  }
}

module.exports = { MST, MemoryStorage, NodeEntry, leadingZerosOnHash, isValidMstKey, ensureValidMstKey };
