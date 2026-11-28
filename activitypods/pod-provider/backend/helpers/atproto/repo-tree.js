'use strict';

/**
 * A repository's Merkle Search Tree, backed by the official ATProto implementation (@atproto/repo).
 *
 * This adapter only bridges the differences with the rest of this backend: the library is an ES
 * module (loaded on first use), it reads blocks through its own storage class, and it has its own CID
 * type. Callers here pass record CIDs as strings and get multiformats CIDs for tree roots.
 *
 * Trees are immutable: add/update/delete return a new RepoTree.
 */

let libraryPromise;
function loadLibrary() {
  if (!libraryPromise) {
    libraryPromise = Promise.all([import('@atproto/repo'), import('@atproto/lex-data'), import('multiformats/cid')]).then(
      ([repo, lexData, multiformats]) => ({ repo, lexData, CID: multiformats.CID })
    );
  }
  return libraryPromise;
}

/** @param {(cid: string) => Promise<Uint8Array|null>} readBytes - returns null for an unknown block */
function createStorage({ repo, lexData }, readBytes) {
  class Blocks extends repo.ReadableBlockstore {
    async getBytes(cid) {
      const bytes = await readBytes(cid.toString());
      if (bytes && !(await lexData.isCidForBytes(cid, bytes))) {
        throw new Error(`Stored block does not match its CID: ${cid}`);
      }
      return bytes;
    }

    async has(cid) {
      return (await readBytes(cid.toString())) !== null;
    }

    async getBlocks(cids) {
      const blocks = new repo.BlockMap();
      const missing = [];
      for (const cid of cids) {
        const bytes = await this.getBytes(cid);
        if (bytes) blocks.set(cid, bytes);
        else missing.push(cid);
      }
      return { blocks, missing };
    }
  }
  return new Blocks();
}

class RepoTree {
  constructor(readBytes, rootCid = null, node = null) {
    this.readBytes = readBytes;
    this.rootCid = rootCid;
    this._node = node;
  }

  /** A tree with no records. */
  static empty(readBytes) {
    return new RepoTree(readBytes);
  }

  /** The stored tree under `rootCid`; nodes are read only when needed. */
  static load(readBytes, rootCid) {
    return new RepoTree(readBytes, String(rootCid));
  }

  async node() {
    if (!this._node) {
      const library = await loadLibrary();
      const storage = createStorage(library, this.readBytes);
      this._node = this.rootCid
        ? library.repo.MST.load(storage, library.lexData.parseCid(this.rootCid))
        : await library.repo.MST.create(storage);
    }
    return this._node;
  }

  async add(key, value) {
    const node = await this.node();
    const { lexData } = await loadLibrary();
    return new RepoTree(this.readBytes, null, await node.add(key, lexData.parseCid(String(value))));
  }

  async update(key, value) {
    const node = await this.node();
    const { lexData } = await loadLibrary();
    return new RepoTree(this.readBytes, null, await node.update(key, lexData.parseCid(String(value))));
  }

  async delete(key) {
    const node = await this.node();
    const next = await node.delete(key);
    // The library leaves an emptied tree at its old height, so the next record added to it in memory
    // would land under empty layers and give the wrong root. Start again from a truly empty tree.
    if ((await next.getEntries()).length === 0) return RepoTree.empty(this.readBytes);
    return new RepoTree(this.readBytes, null, next);
  }

  /** The record CID stored at `key`, as a string, or null. */
  async get(key) {
    const value = await (await this.node()).get(key);
    return value ? value.toString() : null;
  }

  /** The root CID, as the multiformats CID that commit encoding expects. */
  async getPointer() {
    const pointer = await (await this.node()).getPointer();
    const { CID } = await loadLibrary();
    return CID.parse(pointer.toString());
  }

  /** Calls back with every (key, record CID string) in key order. Reads the whole tree. */
  async walkLeaves(callback) {
    for await (const leaf of (await this.node()).walkLeavesFrom('')) {
      await callback(leaf.key, leaf.value.toString());
    }
  }

  /**
   * Tree blocks that are not stored yet, as [cid, bytes] pairs with children before parents, so a
   * write interrupted part-way never leaves a stored node pointing at missing ones. Only changed
   * branches are read.
   */
  async newBlocks() {
    const { blocks } = await (await this.node()).getUnstoredBlocks();
    return [...blocks].map(([cid, bytes]) => [cid.toString(), bytes]).reverse();
  }
}

module.exports = { RepoTree };
