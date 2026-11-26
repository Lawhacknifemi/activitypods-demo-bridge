// repo.js - Repository implementation for SemApps atproto package

const { EventEmitter } = require('events');
const { MST, MemoryStorage, tidNow, hashToCid, cleanObject } = require('./atproto-utils');

/**
 * Repository class for atproto
 * Manages commits, blocks, and record storage
 */
class Repo extends EventEmitter {
    constructor(did, storage, signCall, tree, canonicalAccountId) {
        super();
        this.did = did;
        this.storage = storage; // RDF storage instead of SQLite
        // signCall(params) -> Promise<{ signatureBase64Url }>, bound to
        // ctx.call('signing.signAtprotoCommit', params). Null in contexts
        // (e.g. tests) where no account/signing context is available —
        // commits are then left unsigned, same as historical behavior.
        this.signCall = signCall;
        this.canonicalAccountId = canonicalAccountId || null;
        this.tree = tree || MST.create(new MemoryStorage());
        this.commitSeq = 0;
        this.logger = console; // Simple console logger for now
    }

    /**
     * Initialize a new repository
     * @param {string} did - The DID for the repository
     * @param {any} storage - Storage backend
     * @param {Function|null} signCall - Bound signing.signAtprotoCommit caller
     * @param {MST} tree - Optional MST instance
     * @param {string} [canonicalAccountId] - Owning account, required for signing
     * @returns {Repo} Initialized repository
     */
    static async initialize(did, storage, signCall, tree, canonicalAccountId) {
        const repo = new Repo(did, storage, signCall, tree || MST.create(new MemoryStorage()), canonicalAccountId);

        // Create dataset if it doesn't exist
        try {
            await repo.createDataset();
        } catch (error) {
            repo.logger.warn(`Failed to create dataset for ${did}:`, error.message);
        }

        // Create initial commit if needed
        const initialCommit = await repo.getLatestCommit();
        if (!initialCommit) {
            await repo.createInitialCommit();
        } else if (!tree) {
            // BUGFIX: without this, every fresh Repo instance for a DID that
            // already has commits (e.g. after an ActivityPods process
            // restart — this.settings.repositories in atproto.service.js is
            // an in-memory Map, wiped on restart) started from an EMPTY MST,
            // silently losing track of every previously-added record even
            // though their blocks are still durably stored in Fuseki. The
            // next commit's `data` root would then only reflect records
            // added since the restart, producing a structurally incomplete
            // repo. Reload the actual tree from the last known root instead.
            const rootCidStr = repo._extractCidString(initialCommit.commit?.data);
            if (rootCidStr) {
                const { CID } = await import('multiformats/cid');
                repo.tree = await MST.load({ get: cid => repo.getBlock(cid) }, CID.parse(rootCidStr));
                repo.logger.info(`Reloaded existing MST for ${did} from root ${rootCidStr}`);
            }
        }

        return repo;
    }

    /**
     * Create the dataset for this DID if it doesn't exist
     */
    async createDataset() {
        this.logger.info('Creating dataset for DID:', this.did);
        
        // Check if dataset exists
        const datasetExists = await this.storage('query', {
            query: 'ASK WHERE { ?s ?p ?o }',
            dataset: this.did,
            webId: 'system'
        }).catch(() => false);
        
        if (!datasetExists) {
            // Create dataset using the dataset service
            // We need to call the dataset service directly since we're in a utility class
            // For now, we'll try to create it by inserting a simple triple
            const testRecord = {
                '@context': {
                    '@vocab': 'https://atproto.com/ns#'
                },
                '@id': `${this.did}/init`,
                '@type': ['Repository'],
                'hasDid': this.did,
                'createdAt': new Date().toISOString()
            };
            
            await this.storage('insert', {
                resource: testRecord,
                contentType: 'application/json',
                dataset: this.did,
                webId: 'system'
            });
            
            this.logger.info('Dataset created for DID:', this.did);
        } else {
            this.logger.info('Dataset already exists for DID:', this.did);
        }
    }

    /**
     * Sign an unsigned commit object (if a signing callback is available) and
     * return the final commit bytes/CID computed from the SIGNED bytes, per
     * the atproto commit signing spec. Falls back to leaving the commit
     * unsigned when no signCall/canonicalAccountId is configured (e.g. in
     * tests), matching the historical unsigned behavior.
     * @param {Object} unsignedCommit - Commit object without `sig`
     * @param {string} rev - The commit's TID revision
     * @returns {{ commit: Object, commitBlob: Uint8Array, commitCid: any }}
     */
    async _finalizeCommit(unsignedCommit, rev) {
        let finalCommit = unsignedCommit;

        if (this.signCall && this.canonicalAccountId) {
            const unsignedBytes = await this.encodeCommit(unsignedCommit);
            const { signatureBase64Url } = await this.signCall({
                canonicalAccountId: this.canonicalAccountId,
                did: this.did,
                unsignedCommitBytesBase64: Buffer.from(unsignedBytes).toString('base64'),
                rev
            });
            finalCommit = cleanObject({
                ...unsignedCommit,
                sig: Buffer.from(signatureBase64Url, 'base64url')
            });
        } else {
            this.logger.warn(
                `Repo ${this.did}: signing commit unsigned — no signCall/canonicalAccountId configured`
            );
        }

        // commitCid MUST be computed from the final (signed, if available) bytes.
        const commitBlob = await this.encodeCommit(finalCommit);
        const commitCid = await hashToCid(commitBlob);

        return { commit: finalCommit, commitBlob, commitCid };
    }

    /**
     * Create the initial commit for an empty repository
     */
    async createInitialCommit() {
        this.logger.info('Creating initial commit for repository:', this.did);

        // Get the root node's CID and serialized data
        const entries = await this.tree.getEntries();

        // For initial commit, data should be null if MST is empty
        let rootCid = null;
        let rootSerialized = null;

        if (entries.length > 0) {
            rootCid = await this.tree.getPointer();
            const nodeData = await this.tree.serializeNodeData(entries);
            rootSerialized = await this.tree.encodeNodeData(nodeData);
        }

        const initialRev = tidNow();
        const unsignedCommit = cleanObject({
            version: 3,
            data: rootCid,
            rev: initialRev,
            did: this.did,
            prev: null
        });

        const { commit, commitBlob, commitCid } = await this._finalizeCommit(unsignedCommit, initialRev);

        // Store commit in RDF
        await this.storeCommit(0, commitCid.toString(), commit);
        
        // Store root block if it exists
        if (rootCid && rootSerialized) {
            await this.storeBlock(rootCid.toString(), rootSerialized);
        }
        
        // Store commit block
        await this.storeBlock(commitCid.toString(), commitBlob);
        
        this.commitSeq = 0;
        this.logger.info('Initial commit created:', commitCid.toString());
    }

    /**
     * Create a new commit for a record operation
     * @param {string} collection - The collection name
     * @param {string} rkey - The record key
     * @param {string} valueCid - The record value CID
     * @param {Set} referencedBlobs - Set of referenced blob CIDs
     * @returns {Object} Commit result with firehose message
     */
    async createCommit(collection, rkey, valueCid, referencedBlobs = new Set(), options = {}) {
        // 'delete' commits the tree with the key removed; there is no record value (valueCid is null).
        const action = options.action || 'create';
        this.logger.info(`Creating ${action} commit for record:`, rkey);
        
        const latestCommit = await this.getLatestCommit();
        const prevCommitSeq = latestCommit ? latestCommit.seq : -1;
        const prevCommit = latestCommit ? latestCommit.commit : null;
        
        const newCommitRev = tidNow();

        // BUGFIX: `data` and `prev` are CID-links per the commit spec and
        // must stay real CID objects (not strings) so @ipld/dag-cbor encodes
        // them as CBOR tag-42 links — the same class of bug as
        // AtFirehoseEventEncoder.ts's `commit`/`ops[].cid` fields, just on
        // the write side. `.toString()`-ing `data` and passing `prev` as a
        // plain string (from the SPARQL-stored commitCid) produced commits
        // that failed real-relay parsing ("expected byte array").
        const multiformats = await import('multiformats');
        const CID = multiformats.CID;
        const prevCid = prevCommit?.cid ? CID.parse(prevCommit.cid) : null;

        // Create unsigned commit first (without signature)
        const unsignedCommit = cleanObject({
            version: 3,
            data: await this.tree.getPointer(),
            rev: newCommitRev,
            prev: prevCid,
            did: this.did
        });

        const { commit, commitBlob: commitBytes, commitCid } = await this._finalizeCommit(unsignedCommit, newCommitRev);

        const recordKey = `${collection}/${rkey}`;
        const uri = `at://${this.did}/${recordKey}`;

        // Store commit in RDF
        await this.storeCommit(prevCommitSeq + 1, commitCid.toString(), commit);

        // Store commit block
        await this.storeBlock(commitCid.toString(), commitBytes);

        // Store record reference (a delete has none: the record is gone)
        if (action !== 'delete') {
            await this.storeRecord(recordKey, valueCid.toString(), commitCid.toString());
        }

        // Update commit sequence
        this.commitSeq = prevCommitSeq + 1;

        // Create firehose message
        const firehoseMsg = await this.createFirehoseMessage(
            collection, rkey, valueCid, commitCid, this.commitSeq, newCommitRev, referencedBlobs, action
        );

        this.logger.info('Commit created successfully:', commitCid.toString());

        return {
            firehoseMsg,
            uri,
            cid: valueCid || null,
            commitCid: commitCid.toString(),
            commitSeq: this.commitSeq,
            rev: newCommitRev,
            prevCommitCid: prevCommit ? prevCommit.cid : null,
            // The PREVIOUS commit's MST root ("data" field) — distinct from
            // prevCommitCid (the previous commit block's own CID). A relay
            // needs this specifically for MST-inversion verification of
            // non-genesis commits; see AtRepoDiffBuilder.ts (fedify-sidecar).
            prevDataCid: prevCommit ? this._extractCidString(prevCommit.data) : null
        };
    }

    /**
     * Get the latest commit
     * @returns {Object|null} Latest commit or null
     */
    async getLatestCommit() {
        // Query RDF for latest commit
        const query = `
            PREFIX atproto: <https://atproto.com/ns#>
            
            SELECT ?seq ?commitCid ?commitData
            WHERE {
                ?commit a atproto:Commit ;
                        atproto:hasSeq ?seq ;
                        atproto:hasCid ?commitCid ;
                        atproto:hasData ?commitData .
            }
            ORDER BY DESC(?seq)
            LIMIT 1
        `;
        
        this.logger.info('Querying for latest commit with query:', query);
        
        try {
            const result = await this.storage('query', { query, dataset: this.did, webId: 'system' });
            this.logger.info('Query result:', JSON.stringify(result, null, 2));
            
            // Handle both array format and results.bindings format
            let bindings = [];
            if (Array.isArray(result)) {
                bindings = result;
            } else if (result.results && result.results.bindings) {
                bindings = result.results.bindings;
            }
            
            if (bindings.length > 0) {
                const binding = bindings[0];
                this.logger.info('Found commit binding:', binding);
                return {
                    seq: parseInt(binding.seq.value),
                    cid: binding.commitCid.value,
                    commit: JSON.parse(binding.commitData.value)
                };
            } else {
                this.logger.warn('No commit bindings found in result');
            }
        } catch (error) {
            this.logger.error('Error querying for commits:', error);
        }
        
        return null;
    }

    /**
     * Store a commit in RDF
     * @param {number} seq - Commit sequence number
     * @param {string} cid - Commit CID
     * @param {Object} commit - Commit data
     */
    async storeCommit(seq, cid, commit) {
        const commitRecord = {
            '@context': {
                '@vocab': 'https://atproto.com/ns#'
            },
            '@id': `https://atproto.com/commits/${encodeURIComponent(this.did)}/${seq}`,
            '@type': ['Commit'],
            'hasSeq': seq,
            'hasCid': cid,
            'hasData': JSON.stringify(commit),
            'hasDid': this.did,
            'createdAt': new Date().toISOString()
        };
        
        await this.storage('insert', {
            resource: commitRecord,
            contentType: 'application/ld+json',
            dataset: this.did,
            webId: 'system'
        });
    }

    /**
     * Store a block in RDF
     * @param {string} cid - Block CID
     * @param {Uint8Array} data - Block data
     */
    async storeBlock(cid, data) {
        const blockRecord = {
            '@context': {
                '@vocab': 'https://atproto.com/ns#'
            },
            '@id': `https://atproto.com/blocks/${encodeURIComponent(this.did)}/${cid}`,
            '@type': ['Block'],
            'hasCid': cid,
            'hasData': Buffer.from(data).toString('base64'),
            'hasDid': this.did,
            'createdAt': new Date().toISOString()
        };
        
        await this.storage('insert', {
            resource: blockRecord,
            contentType: 'application/ld+json',
            dataset: this.did,
            webId: 'system'
        });
    }

    /**
     * Fetch a block's decoded DAG-CBOR content by CID from Fuseki. This is
     * the storage adapter MST.load() needs to lazily read tree nodes that
     * aren't already in memory (see initialize()'s reload-on-restart path).
     * @param {string|import('multiformats/cid').CID} cidOrString
     * @returns {Promise<any>} decoded node data
     */
    async getBlock(cidOrString) {
        const cidStr = typeof cidOrString === 'string' ? cidOrString : cidOrString.toString();
        const query = `
            PREFIX atproto: <https://atproto.com/ns#>
            SELECT ?data
            WHERE {
                ?block a atproto:Block ;
                       atproto:hasCid "${cidStr}" ;
                       atproto:hasData ?data .
            }
            LIMIT 1
        `;

        const result = await this.storage('query', { query, dataset: this.did, webId: 'system' });
        const bindings = Array.isArray(result) ? result : (result.results?.bindings || []);
        if (bindings.length === 0) {
            throw new Error(`MST block not found in Fuseki: ${cidStr}`);
        }

        const dataBase64 = bindings[0].data?.value ?? bindings[0].data;
        const bytes = Buffer.from(dataBase64, 'base64');
        const { dagCbor } = require('./atproto-utils');
        return await dagCbor.decode(bytes);
    }

    /**
     * Extract a plain CID string from a commit's `data`/`prev` field as
     * stored (JSON.stringify'd) in RDF — a real CID's toJSON() produces
     * { '/': '<cidstring>' }, so a round-tripped commit's data field looks
     * like that object, not a plain string.
     */
    _extractCidString(value) {
        if (!value) return null;
        if (typeof value === 'string') return value;
        if (typeof value === 'object' && value['/']) return value['/'];
        return null;
    }

    /**
     * Store the MST nodes that exist now but did not exist in `previousTree`.
     *
     * A write can change nodes at several levels (every node on the path to the key, plus any that were
     * split or merged), and a CAR export needs all of them. Storing only the root left the repo's CAR
     * incomplete once the tree had more than one level.
     */
    async storeTreeDiff(previousTree) {
        const { dagCbor } = require('./atproto-utils');
        const known = new Set();
        if (previousTree) {
            for (const [ptr] of await previousTree.collectAllNodes()) known.add(ptr.toString());
        }
        for (const [ptr, nodeData] of await this.tree.collectAllNodes()) {
            if (known.has(ptr.toString())) continue;
            await this.storeBlock(ptr.toString(), await dagCbor.encode(nodeData));
        }
    }

    /**
     * Store a record reference in RDF
     * @param {string} recordKey - Record key
     * @param {string} recordCid - Record CID
     * @param {string} commitCid - Commit CID
     */
    async storeRecord(recordKey, recordCid, commitCid) {
        const recordRef = {
            '@context': {
                '@vocab': 'https://atproto.com/ns#'
            },
            '@id': `${this.did}/records/${recordKey}`,
            '@type': ['RecordReference'],
            'hasKey': recordKey,
            'hasCid': recordCid,
            'hasCommitCid': commitCid,
            'hasDid': this.did,
            'createdAt': new Date().toISOString()
        };
        
        await this.storage('insert', {
            resource: recordRef,
            contentType: 'application/ld+json',
            dataset: this.did,
            webId: 'system'
        });
    }

    /**
     * Encode a commit object
     * @param {Object} commit - Commit object
     * @returns {Uint8Array} Encoded commit
     */
    async encodeCommit(commit) {
        const { dagCbor } = require('./atproto-utils');
        return await dagCbor.encode(commit);
    }

    /**
     * Create a firehose message
     * @param {string} collection - Collection name
     * @param {string} rkey - Record key
     * @param {string} valueCid - Value CID
     * @param {string} commitCid - Commit CID
     * @param {number} seq - Sequence number
     * @param {string} rev - Revision
     * @param {Set} referencedBlobs - Referenced blobs
     * @returns {Buffer} Firehose message
     */
    async createFirehoseMessage(collection, rkey, valueCid, commitCid, seq, rev, referencedBlobs, action = 'create') {
        const { dagCbor } = require('./atproto-utils');
        
        const ops = [{ action, cid: action === 'delete' ? null : valueCid, path: `${collection}/${rkey}` }];
        const header = { t: '#commit', op: 1 };
        
        const body = {
            ops: ops,
            seq: seq,
            rev: rev,
            since: rev, // TODO: Get previous rev
            repo: this.did,
            time: new Date().toISOString(),
            blobs: Array.from(referencedBlobs),
            blocks: [], // TODO: Implement block serialization
            commit: commitCid,
            rebase: false,
            tooBig: false,
        };
        
        const headerBytes = await dagCbor.encode(header);
        const bodyBytes = await dagCbor.encode(body);
        
        return Buffer.concat([headerBytes, bodyBytes]);
    }

    /**
     * Get a record from the repository
     * @param {string} collection - Collection name
     * @param {string} rkey - Record key
     * @returns {Object|null} Record or null
     */
    async getRecord(collection, rkey) {
        const recordKey = `${collection}/${rkey}`;
        
        const query = `
            PREFIX atproto: <https://atproto.com/ns#>
            
            SELECT ?recordCid ?commitCid
            WHERE {
                ?ref a atproto:RecordReference ;
                     atproto:hasKey "${recordKey}" ;
                     atproto:hasCid ?recordCid ;
                     atproto:hasCommitCid ?commitCid .
            }
        `;
        
        try {
            const result = await this.storage('query', { query, dataset: this.did, webId: 'system' });
            if (result.results && result.results.bindings.length > 0) {
                const binding = result.results.bindings[0];
                return {
                    cid: binding.recordCid.value,
                    commitCid: binding.commitCid.value
                };
            }
        } catch (error) {
            this.logger.warn('Record not found:', recordKey);
        }
        
        return null;
    }

    /**
     * List records for a collection
     * @param {Object} params - Parameters
     * @param {string} params.collection - Collection name
     * @param {number} params.limit - Limit
     * @param {string} params.cursor - Cursor
     * @param {boolean} params.reverse - Reverse order
     * @returns {Object} Records list
     */
    async listRecordsForCollection({ collection, limit = 50, cursor = null, reverse = false }) {
        let query = `
            PREFIX atproto: <https://atproto.com/ns#>
            
            SELECT ?rkey ?recordCid ?commitCid
            WHERE {
                ?ref a atproto:RecordReference ;
                     atproto:hasKey ?recordKey ;
                     atproto:hasCid ?recordCid ;
                     atproto:hasCommitCid ?commitCid .
                FILTER(STRSTARTS(?recordKey, "${collection}/"))
                BIND(REPLACE(?recordKey, "${collection}/", "") AS ?rkey)
            }
        `;
        
        if (cursor) {
            if (reverse) {
                query += ` FILTER(?rkey > "${cursor}")`;
            } else {
                query += ` FILTER(?rkey < "${cursor}")`;
            }
        }
        
        query += ` ORDER BY ?rkey ${reverse ? 'ASC' : 'DESC'}`;
        query += ` LIMIT ${limit}`;
        
        try {
            const result = await this.storage('query', { query, dataset: this.did, webId: 'system' });
            const records = result.results.bindings.map(binding => ({
                rkey: binding.rkey.value,
                cid: binding.recordCid.value,
                commitCid: binding.commitCid.value
            }));
            
            const nextCursor = records.length > 0 ? records[records.length - 1].rkey : null;
            
            return {
                records,
                cursor: nextCursor
            };
        } catch (error) {
            this.logger.warn('Error listing records:', error);
            return { records: [], cursor: null };
        }
    }

    /**
     * Get the current MST tree
     * @returns {MST} Current MST tree
     */
    getTree() {
        return this.tree;
    }

    /**
     * Get the current commit sequence
     * @returns {number} Current commit sequence
     */
    getCommitSeq() {
        return this.commitSeq;
    }

    /**
     * Get repository checkout as CAR file
     * @param {CID} commit - Optional commit CID, defaults to latest
     * @returns {Buffer} CAR file data
     */
    async getCheckout(commit = null) {
        try {
            const { serialise } = require('./carfile.js');
            const multiformats = await import('multiformats');
            const CID = multiformats.CID;

            // Resolve commit CID
            let commitCid;
            if (!commit) {
                const latestCommit = await this.getLatestCommit();
                if (!latestCommit) throw new Error('No commits found');
                commitCid = CID.parse(latestCommit.cid);
            } else if (typeof commit === 'string') {
                commitCid = CID.parse(commit);
            } else {
                commitCid = commit; // already a CID object
            }

            this.logger.info('Building CAR for commit:', commitCid.toString());

            // Fetch all blocks stored in Fuseki for this DID
            const query = `
                PREFIX atproto: <https://atproto.com/ns#>
                SELECT ?cid ?data
                WHERE {
                    ?block a atproto:Block ;
                           atproto:hasCid ?cid ;
                           atproto:hasData ?data .
                    FILTER(str(?block) != "")
                }
            `;

            const result = await this.storage('query', { query, dataset: this.did, webId: 'system' });
            this.logger.info('Blocks found in Fuseki:', Array.isArray(result) ? result.length : 0);

            const carBlocks = [];
            if (Array.isArray(result)) {
                for (const binding of result) {
                    const cidStr = binding.cid?.value ?? binding.cid;
                    const dataBase64 = binding.data?.value ?? binding.data;

                    const cid = CID.parse(cidStr);
                    const data = Buffer.from(dataBase64, 'base64');

                    carBlocks.push([new Uint8Array(cid.bytes), new Uint8Array(data)]);
                }
            }

            // Serialize to CAR v1 format
            const carBytes = await serialise([commitCid], carBlocks);
            return Buffer.from(carBytes);
        } catch (err) {
            this.logger.error('Error in getCheckout:', err);
            throw err;
        }
    }
}

module.exports = {
    Repo
};
