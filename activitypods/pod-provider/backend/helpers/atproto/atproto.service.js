const { tidNow, hashToCid, cleanObject, dagCbor, Repo } = require('../../helpers/atproto/atproto-utils');
const { Errors: WebErrors } = require('moleculer-web');
const { appHasRight } = require('../app-grants');
const { MoleculerError } = require('moleculer').Errors;

const AtprotoService = {
  name: 'atproto',
  settings: {
    baseUri: null,
    podProvider: false,
    repositories: new Map(), // Store repositories by DID
    globalSeq: 0             // Global monotonic sequence counter for firehose
  },
  dependencies: ['triplestore', 'jsonld'],
  
  async started() {
    this.logger.info('Atproto service started with repository support!');
  },

  actions: {
    async hello(ctx) {
      return { message: 'Hello from atproto service!' };
    },

    // ---------------------------------------------------------------------------------------------
    // HTTP-facing writes. These are the ONLY write actions the API gateway exposes (see api.js), and
    // that route group requires SemApps authentication (authorization: true). They check that the
    // caller owns the DID's repo before delegating to the raw actions below, which stay in-process
    // only (bridge, internal-social-api) and trust their caller.
    // ---------------------------------------------------------------------------------------------
    async createRecordAuthed(ctx) {
      const { canonicalAccountId } = await this.authorizeWrite(ctx, ctx.params.did);
      // Identity comes from the account binding, never from the request body.
      return this.actions.createRecord({ ...ctx.params, canonicalAccountId }, { parentCtx: ctx });
    },

    async updateRecordAuthed(ctx) {
      const { canonicalAccountId } = await this.authorizeWrite(ctx, ctx.params.did);
      return this.actions.updateRecord({ ...ctx.params, canonicalAccountId }, { parentCtx: ctx });
    },

    async deleteRecordAuthed(ctx) {
      const { canonicalAccountId } = await this.authorizeWrite(ctx, ctx.params.did);
      return this.actions.deleteRecord({ ...ctx.params, canonicalAccountId }, { parentCtx: ctx });
    },

    // TODO: This is a basic implementation - will be enhanced later
    async createRecord(ctx) {
      // Handle both direct calls and REST API calls
      let { collection, record, rkey, did, canonicalAccountId, canonicalRefId } = ctx.params;


      // For REST API calls, moleculer-web merges URL params with request body
      // So ctx.params contains both URL parameters and the record data
      // We need to extract the record data by removing the URL parameters
      if (!record) {
        // Create a copy of ctx.params and remove the URL parameters
        const allParams = { ...ctx.params };
        delete allParams.did;
        delete allParams.collection;
        delete allParams.rkey;
        delete allParams.canonicalAccountId;

        // If there are remaining parameters, they are the record data
        if (Object.keys(allParams).length > 0) {
          record = allParams;
        }
      }

      // URL parameters are already in ctx.params from moleculer-web
      did = ctx.params.did || did;
      collection = ctx.params.collection || collection;
      rkey = ctx.params.rkey || rkey;
      canonicalAccountId = ctx.params.canonicalAccountId || canonicalAccountId;
      
      this.logger.info('Creating atproto record:', { collection, rkey, did });
      
      // Validation
      if (!collection || !record || !did) {
        throw new Error('Missing required parameters: collection, record, did');
      }
      
      // Generate rkey if not provided
      const recordKey = rkey || tidNow();
      // Interpolated into IRIs/SPARQL below.
      this.assertValidDid(did);
      this.assertValidRecordPath(collection, recordKey);
      
      // Clean the record to remove any undefined values
      const cleanedRecord = cleanObject(record);
      this.logger.info('Cleaned record:', cleanedRecord);
      
      // Encode the record using DAG-CBOR (like demo-pds-js)
      const recordBytes = await dagCbor.encode(cleanedRecord);
      const recordCid = await hashToCid(recordBytes);
      this.logger.info('Record CID:', recordCid.toString());
      
      canonicalAccountId = await this.requireSigningAccount(ctx, did, canonicalAccountId);
      const repo = await this.loadRepo(ctx, did, canonicalAccountId);
      
      // Add record to repository's MST (tree.add returns a new immutable tree)
      const previousTree = repo.tree;
      let commitResult;
      try {
        repo.tree = await previousTree.add(`${collection}/${recordKey}`, recordCid.toString());

        // Store every tree node this write created BEFORE createCommit, so the commit's root and
        // everything beneath it are present for CAR export.
        await repo.storeTreeDiff();

        // Create commit for this record
        commitResult = await repo.createCommit(collection, recordKey, recordCid.toString());
      } catch (error) {
        // The in-memory tree must never run ahead of what was actually committed.
        repo.tree = previousTree;
        throw error;
      }
      this.logger.info('Commit created:', commitResult.commitCid);

      // Store the record's raw DAG-CBOR bytes as a block
      await repo.storeBlock(recordCid.toString(), recordBytes);
      
      // Also store in RDF for compatibility - using simple RDF triples instead of JSON-LD
      const atprotoRecord = this.buildRecordTriples({
        did,
        collection,
        rkey: recordKey,
        cid: recordCid.toString(),
        commitResult,
        record: cleanedRecord,
        publishedAt: new Date().toISOString(),
        canonicalRefId
      });
      
      try {
        // Store in triplestore
        await ctx.call('triplestore.insert', {
          resource: atprotoRecord,
          contentType: 'application/n-triples',
          dataset: did,
          webId: 'system'
        });
        
        this.logger.info('Record stored in triplestore and repository successfully');
        
        // Create proper atproto firehose #commit frame
        // Format: two concatenated CBOR values — header + body
        let firehoseMsg = null;
        try {
          const { dagCbor: dc } = require('../../helpers/atproto/atproto-utils');
          const { CID } = await import('multiformats/cid');

          const headerBytes = await dc.encode({ op: 1, t: '#commit' });
          const bodyBytes = await dc.encode({
            ops: [{ action: 'create', cid: CID.parse(recordCid.toString()), path: `${collection}/${recordKey}` }],
            seq: ++this.settings.globalSeq,
            rev: commitResult.commitCid, // use commitCid as rev for now
            repo: did,
            time: new Date().toISOString(),
            blobs: [],
            blocks: new Uint8Array(0), // minimal — relay will fetch full CAR via getRepo
            commit: CID.parse(commitResult.commitCid),
            rebase: false,
            tooBig: false
          });
          firehoseMsg = Buffer.concat([headerBytes, bodyBytes]);
        } catch (e) {
          this.logger.warn('Failed to build firehose frame:', e.message);
        }
        
        // Emit event for bridge service
        const recordData = {
          uri: `at://${did}/${collection}/${recordKey}`,
          cid: recordCid.toString(),
          value: cleanedRecord,
          createdAt: new Date().toISOString(),
          firehoseMsg
        };
        
        ctx.emit('atproto.record.created', {
          record: recordData,
          did,
          collection,
          rkey: recordKey
        });

        // Queue the commit for RedPanda's at.commit.v1 topic — this is
        // what fedify-sidecar's AtFirehoseRuntime already consumes and
        // serves over com.atproto.sync.subscribeRepos to real relays.
        // Queued, not awaited: the write must not wait on RedPanda.
        // Replaces the old atproto.federation.broadcastToFirehose call,
        // which only broadcast to this service's own disconnected local
        // firehose port.
        try {
          const carBytes = await repo.getCheckout(commitResult.commitCid);
          await ctx.call('atproto.redpanda.queueCommit', {
            did,
            canonicalAccountId,
            repoVersion: 3,
            rev: commitResult.rev,
            commitCid: commitResult.commitCid,
            prevCommitCid: commitResult.prevCommitCid || null,
            prevDataCid: commitResult.prevDataCid || null,
            ops: [
              {
                action: 'create',
                collection,
                rkey: recordKey,
                uri: `at://${did}/${collection}/${recordKey}`,
                cid: recordCid.toString(),
                record: cleanedRecord
              }
            ],
            carSliceBase64: carBytes.toString('base64'),
            emittedAt: new Date().toISOString()
          });
        } catch (error) {
          this.logger.warn('Failed to queue commit for RedPanda:', error.message);
        }

        return {
          uri: `at://${did}/${collection}/${recordKey}`,
          cid: recordCid.toString(),
          commitCid: commitResult.commitCid,
          commitSeq: commitResult.commitSeq,
          success: true,
          message: 'Record created with proper atproto CID and repository storage'
        };
        
      } catch (error) {
        this.logger.error('Failed to store record:', error);
        throw new Error(`Failed to store record: ${error.message}`);
      }
    },

    /**
     * Resolves the real record CID for whatever AT record was created with
     * a given canonicalRefId (see createRecord's canonicalRefId param) —
     * the correlation needed to build a proper reply strongRef ({uri, cid})
     * instead of a placeholder CID, since AT record identity (rkey/CID) has
     * no inherent relationship to the ActivityPub URI a reply is made
     * against.
     */
    async getRecordCidByCanonicalRefId(ctx) {
      const { did, canonicalRefId } = ctx.params;
      if (!did || !canonicalRefId) {
        throw new Error('Missing required parameters: did, canonicalRefId');
      }

      const query = `
        PREFIX atproto: <https://atproto.com/ns#>
        SELECT ?cid WHERE {
          ?r atproto:canonicalRefId "${String(canonicalRefId).replace(/"/g, '\\"')}" ;
             atproto:hasCid ?cid .
        }
        LIMIT 1
      `;

      const result = await ctx.call('triplestore.query', {
        query,
        dataset: did,
        webId: 'system'
      });

      const bindings = Array.isArray(result) ? result : (result.results?.bindings || []);
      if (bindings.length === 0) {
        return { cid: null };
      }
      return { cid: bindings[0].cid?.value || null };
    },

    /**
     * Full repo CAR export, for com.atproto.sync.getRepo (relay backfill /
     * initial sync). Repo.getCheckout() already does the real work — it's
     * the same method createRecord already calls to build the CAR slice
     * published to RedPanda for every commit — this just exposes it over
     * HTTP for the sidecar to call. Doesn't need Repo.initialize()'s full
     * tree-reload path: getCheckout and getLatestCommit both read Fuseki
     * directly and never touch this.tree, so a throwaway Repo instance is
     * enough regardless of whether one's already warm in memory.
     */
    async getCheckout(ctx) {
      const did = ctx.params.did;
      if (!did) {
        throw new Error('Missing required parameter: did');
      }

      const storageCall = (action, params) => ctx.call(`triplestore.${action}`, params);
      const repo = new Repo(did, storageCall, null, null, null);

      const carBytes = await repo.getCheckout(ctx.params.commit || null);
      return { carBase64: carBytes.toString('base64') };
    },

    /**
     * Real collections present in a DID's repo — for
     * com.atproto.repo.describeRepo, whose sidecar-side route previously
     * read this from the same stale Redis registry as getRecord/
     * listRecords and fell back to a generic default list when empty.
     */
    async listCollections(ctx) {
      const did = ctx.params.did;
      if (!did) {
        throw new Error('Missing required parameter: did');
      }

      const query = `
        PREFIX atproto: <https://atproto.com/ns#>
        SELECT DISTINCT ?collection WHERE {
          ?r a atproto:Record ; atproto:hasCollection ?collection .
        }
      `;

      try {
        const result = await ctx.call('triplestore.query', { query, dataset: did, webId: 'system' });
        const bindings = Array.isArray(result) ? result : (result.results?.bindings || []);
        return { collections: bindings.map(b => b.collection?.value || b.collection).filter(Boolean) };
      } catch (error) {
        // Dataset not created yet (no records ever written for this DID) —
        // same "not an error" case listRecords already treats this way.
        return { collections: [] };
      }
    },

    // Enhanced getRecord with MST lookup
    async getRecord(ctx) {
      // Handle both direct calls and REST API calls
      let { collection, rkey, did } = ctx.params;
      
      // URL parameters are already in ctx.params from moleculer-web
      did = ctx.params.did || did;
      collection = ctx.params.collection || collection;
      rkey = ctx.params.rkey || rkey;

      this.logger.info('Getting atproto record:', { collection, rkey, did });

      // Validation
      if (!collection || !rkey || !did) {
        throw new Error('Missing required parameters: collection, rkey, did');
      }
      // Public route, and these are interpolated into SPARQL below: validate instead of trusting them.
      this.assertValidDid(did);
      this.assertValidRecordPath(collection, rkey);

      try {
        // Read from Fuseki directly rather than requiring the record's
        // repo to already be warm in this.settings.repositories — that
        // in-memory Map only ever gets populated by createRecord in the
        // current process's own lifetime, so getRecord would throw
        // "Repository not found" for any DID that hasn't been written to
        // since the last restart, even though the record is durably
        // sitting in Fuseki the whole time. listRecords (below) already
        // reads Fuseki-only for the same reason; this makes getRecord
        // consistent with it instead of being the one read path that
        // silently depends on process memory.
        const recordKey = `${collection}/${rkey}`;
        const query = `
          PREFIX atproto: <https://atproto.com/ns#>
          PREFIX as: <https://www.w3.org/ns/activitystreams#>
          
          SELECT ?uri ?cid ?recordData ?createdAt ?commitCid ?commitSeq
          WHERE {
            ?uri a atproto:Record ;
                 atproto:hasCollection "${collection}" ;
                 atproto:hasRkey "${rkey}" ;
                 atproto:hasCid ?cid ;
                 atproto:recordData ?recordData ;
                 atproto:hasCommitCid ?commitCid ;
                 atproto:hasCommitSeq ?commitSeq ;
                 as:published ?createdAt .
            FILTER(STRENDS(STR(?uri), "/${did}/${collection}/${rkey}"))
          }
        `;

        const result = await ctx.call('triplestore.query', {
          query,
          dataset: did,
          webId: 'system'
        });

        const bindings = Array.isArray(result) ? result : (result.results?.bindings || []);
        if (bindings.length === 0) {
          throw new MoleculerError(`Record not found: ${recordKey}`, 404, 'RECORD_NOT_FOUND');
        }

        const record = bindings[0];
        const cid = record.cid?.value || record.cid;
        const rdfMetadata = {
          createdAt: record.createdAt?.value || record.createdAt,
          commitCid: record.commitCid?.value || record.commitCid,
          commitSeq: parseInt(record.commitSeq?.value || record.commitSeq)
        };
        let recordValue = null;
        const rawRecordData = record.recordData?.value || record.recordData;
        if (rawRecordData) {
          try {
            recordValue = JSON.parse(rawRecordData);
          } catch (e) {
            this.logger.warn('Failed to parse recordData:', rawRecordData);
          }
        }

        return {
          uri: `at://${did}/${recordKey}`,
          cid,
          value: recordValue,
          createdAt: rdfMetadata.createdAt || new Date().toISOString(),
          commitCid: rdfMetadata.commitCid,
          commitSeq: rdfMetadata.commitSeq,
          success: true
        };

      } catch (error) {
        // Expected outcomes (404 not found, 400 invalid input) keep their status code.
        if (error instanceof MoleculerError) throw error;
        this.logger.error('Failed to get record:', error);
        throw new Error(`Failed to get record: ${error.message}`);
      }
    },

    // Enhanced updateRecord with commit chaining
    async updateRecord(ctx) {
      const { did, collection, rkey } = ctx.params;
      let { record, canonicalAccountId } = ctx.params;
      // Over REST the body is merged with the URL parameters: whatever else is left is the record.
      if (!record) {
        const { did: _d, collection: _c, rkey: _r, canonicalAccountId: _a, record: _x, ...rest } = ctx.params;
        if (Object.keys(rest).length > 0) record = rest;
      }
      if (!collection || !rkey || !did || !record) {
        throw new MoleculerError('Missing required parameters: collection, rkey, did, record', 400, 'MISSING_PARAMETERS');
      }
      this.assertValidDid(did);
      this.assertValidRecordPath(collection, rkey);

      // In-process callers are trusted, but the signing identity must still be the DID's own account.
      canonicalAccountId = await this.requireSigningAccount(ctx, did, canonicalAccountId);

      const path = `${collection}/${rkey}`;
      const repo = await this.loadRepo(ctx, did, canonicalAccountId);
      const oldCid = await repo.tree.get(path);
      if (!oldCid) {
        throw new MoleculerError(`Record not found: ${path}`, 404, 'RECORD_NOT_FOUND');
      }

      const { dagCbor, hashToCid } = require('../../helpers/atproto/atproto-utils');
      const cleanedRecord = cleanObject(record);
      const recordBytes = await dagCbor.encode(cleanedRecord);
      const cid = (await hashToCid(recordBytes)).toString();
      const uri = `at://${did}/${path}`;
      if (cid === oldCid) {
        return { uri, cid, success: true, message: 'Record unchanged' };
      }

      const update = query => ctx.call('triplestore.update', { query, dataset: did, webId: 'system' });
      const previousTree = repo.tree;
      let commitResult;
      try {
        repo.tree = await previousTree.update(path, cid);
        await repo.storeTreeDiff();
        await repo.storeBlock(cid, recordBytes);
        // createCommit inserts the new record reference, so the old one has to go first.
        await update(`DELETE WHERE { <${did}/records/${path}> ?p ?o }`);
        commitResult = await repo.createCommit(collection, rkey, cid, new Set(), { action: 'update' });
      } catch (error) {
        // The in-memory tree must never run ahead of what was actually committed.
        repo.tree = previousTree;
        this.logger.error('Failed to update record:', error);
        throw new Error(`Failed to update record: ${error.message}`);
      }

      // Replace what the read routes see, keeping the original publication date and cross-protocol link.
      await update(`
        PREFIX atproto: <https://atproto.com/ns#>
        PREFIX as: <https://www.w3.org/ns/activitystreams#>
        DELETE { ?s ?p ?o }
        WHERE {
          ?s a atproto:Record ; atproto:hasCollection "${collection}" ; atproto:hasRkey "${rkey}" ; ?p ?o .
          FILTER(?p != as:published && ?p != atproto:canonicalRefId)
        }`);
      await ctx.call('triplestore.insert', {
        resource: this.buildRecordTriples({ did, collection, rkey, cid, commitResult, record: cleanedRecord }),
        contentType: 'application/n-triples',
        dataset: did,
        webId: 'system'
      });
      await this.dropBlockIfUnused(ctx, repo, did, oldCid);
      await this.announceCommit(ctx, repo, { did, canonicalAccountId, commitResult }, [
        { action: 'update', collection, rkey, uri, cid, record: cleanedRecord }
      ]);

      return { uri, cid, commitCid: commitResult.commitCid, commitSeq: commitResult.commitSeq, success: true };
    },

    // Enhanced deleteRecord with tombstone handling
    /**
     * Delete a record: remove its key from the Merkle tree and publish a commit with a `delete` op.
     *
     * ATProto has no tombstone records. Deleting means the new tree no longer contains the key, and
     * the commit signs the new root. (The previous implementation committed a made-up "tombstone"
     * record, never touched the tree, and crashed reading `.cid` off the tree's string value.)
     */
    async deleteRecord(ctx) {
      let { collection, rkey, did, canonicalAccountId } = ctx.params;

      if (!collection || !rkey || !did) {
        throw new Error('Missing required parameters: collection, rkey, did');
      }
      // These are interpolated into SPARQL/IRIs below, so validate rather than escape.
      this.assertValidDid(did);
      this.assertValidRecordPath(collection, rkey);

      // In-process callers are trusted, but the signing identity must still be the DID's own account.
      canonicalAccountId = await this.requireSigningAccount(ctx, did, canonicalAccountId);

      const path = `${collection}/${rkey}`;
      const repo = await this.loadRepo(ctx, did, canonicalAccountId);

      // tree.get() returns the record's CID (a string), or null.
      const recordCid = await repo.tree.get(path);
      if (!recordCid) {
        throw new MoleculerError(`Record not found: ${path}`, 404, 'RECORD_NOT_FOUND');
      }

      const previousTree = repo.tree;
      let commitResult;
      try {
        repo.tree = await previousTree.delete(path);
        await repo.storeTreeDiff();
        commitResult = await repo.createCommit(collection, rkey, null, new Set(), { action: 'delete' });
      } catch (error) {
        // The in-memory tree must never run ahead of what was actually committed.
        repo.tree = previousTree;
        this.logger.error('Failed to delete record:', error);
        throw new Error(`Failed to delete record: ${error.message}`);
      }
      this.logger.info('Delete commit created:', commitResult.commitCid);

      // Remove what the read routes see (record + reference) and the record's content block.
      const update = query => ctx.call('triplestore.update', { query, dataset: did, webId: 'system' });
      await update(`
        PREFIX atproto: <https://atproto.com/ns#>
        DELETE { ?s ?p ?o }
        WHERE { ?s a atproto:Record ; atproto:hasCollection "${collection}" ; atproto:hasRkey "${rkey}" ; ?p ?o . }`);
      await update(`DELETE WHERE { <${did}/records/${path}> ?p ?o }`);
      await this.dropBlockIfUnused(ctx, repo, did, recordCid);
      await this.announceCommit(ctx, repo, { did, canonicalAccountId, commitResult }, [
        { action: 'delete', collection, rkey, uri: `at://${did}/${path}` }
      ]);

      return {
        uri: `at://${did}/${path}`,
        deletedCid: recordCid,
        commitCid: commitResult.commitCid,
        commitSeq: commitResult.commitSeq,
        success: true,
        message: 'Record deleted: removed from the repository tree and committed'
      };
    },

    // Enhanced listRecords with pagination
    async listRecords(ctx) {
      // Handle both direct calls and REST API calls
      let { collection, did, limit = 50, cursor = null, reverse = false } = ctx.params;
      
      // URL parameters are already in ctx.params from moleculer-web
      did = ctx.params.did || did;
      collection = ctx.params.collection || collection;

      this.logger.info('Listing atproto records:', { collection, did, limit, cursor, reverse });

      // Validation
      if (!collection || !did) {
        throw new Error('Missing required parameters: collection, did');
      }

      try {
        // Public route: validate before interpolating into SPARQL.
        this.assertValidDid(did);
        if (typeof collection !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)+$/.test(collection)) {
          throw new MoleculerError('Invalid collection', 400, 'INVALID_COLLECTION');
        }

        // The cap applies to RECORDS (subjects). It used to be `LIMIT 100` on the outer ?s ?p ?o rows,
        // and since each record is ~10 triples that silently truncated every listing to ~10 records.
        const query = `
          PREFIX atproto: <https://atproto.com/ns#>
          SELECT ?s ?p ?o WHERE {
            { SELECT ?s WHERE { ?s a atproto:Record ; atproto:hasCollection "${collection}" } LIMIT 5000 }
            ?s ?p ?o
          }
        `;

        let result;
        try {
          result = await ctx.call('triplestore.query', {
            query,
            dataset: did,
            webId: 'system'
          });
          
          this.logger.info('SPARQL query successful, processing results...');
          
        } catch (error) {
          this.logger.error('SPARQL query failed:', error);
          // If dataset doesn't exist, return empty records instead of error
          if (error.message.includes("doesn't exist")) {
            this.logger.info('Dataset does not exist yet, returning empty records');
            return {
              records: [],
              cursor: null,
              success: true,
              message: 'No records found (dataset not created yet)'
            };
          }
          return {
            records: [],
            cursor: null,
            success: false,
            message: `SPARQL query failed: ${error.message}`
          };
        }

        // Handle the actual result structure (array of triples)
        if (!Array.isArray(result)) {
          this.logger.error('Unexpected result structure:', result);
          return {
            records: [],
            cursor: null,
            success: true,
            message: 'No records found (unexpected result structure)'
          };
        }

        // Group results by URI and filter for our collection
        const uriGroups = {};
        result.forEach(binding => {
          const uri = binding.s.value;
          const predicate = binding.p.value;
          const object = binding.o.value;
          
          if (!uriGroups[uri]) {
            uriGroups[uri] = {};
          }
          uriGroups[uri][predicate] = object;
        });

        // Filter for our collection and build records
        let records = Object.entries(uriGroups)
          .filter(([uri, data]) => {
            return data['https://atproto.com/ns#hasCollection'] === collection;
          })
          .map(([uri, data]) => {
            const recordData = JSON.parse(data['https://atproto.com/ns#recordData'] || '{}');
            const recordRkey = data['https://atproto.com/ns#hasRkey'];
            return {
              // getRecord already constructs a real at://did/collection/rkey
              // URI; this used the RDF subject's own internal admin URI
              // (${baseUri}/atproto/...) instead, which isn't a valid AT
              // URI at all — fixed to match getRecord's shape.
              uri: `at://${did}/${collection}/${recordRkey}`,
              cid: data['https://atproto.com/ns#hasCid'],
              rkey: recordRkey,
              value: recordData,
              createdAt: data['https://www.w3.org/ns/activitystreams#published']
            };
          })
          .sort((a, b) => b.rkey.localeCompare(a.rkey)); // Sort by rkey descending

        // Apply cursor-based pagination
        if (cursor) {
          if (reverse) {
            records = records.filter(record => record.rkey > cursor);
          } else {
            records = records.filter(record => record.rkey < cursor);
          }
        }

        // Apply limit
        records = records.slice(0, limit);

        // Calculate next cursor
        const nextCursor = records.length > 0 ? records[records.length - 1].rkey : null;

        return {
          records,
          cursor: nextCursor,
          success: true,
          message: `Found ${records.length} records`
        };

      } catch (error) {
        if (error instanceof MoleculerError) throw error;
        this.logger.error('Failed to list records:', error);
        throw new Error(`Failed to list records: ${error.message}`);
      }
    }
  },

  methods: {
    assertValidDid(did) {
      if (typeof did !== 'string' || !/^did:(plc|web):[A-Za-z0-9._:%-]{1,256}$/.test(did)) {
        throw new MoleculerError('Invalid DID', 400, 'INVALID_DID');
      }
    },

    assertValidRecordPath(collection, rkey) {
      // NSID for the collection; record-key syntax per the atproto spec ('.' and '..' are not allowed).
      const okCollection = typeof collection === 'string' && /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)+$/.test(collection);
      const okRkey = typeof rkey === 'string' && /^[A-Za-z0-9._:~-]{1,512}$/.test(rkey) && rkey !== '.' && rkey !== '..';
      if (!okCollection || !okRkey) {
        throw new MoleculerError('Invalid collection or record key', 400, 'INVALID_RECORD_PATH');
      }
    },

    /** The account whose key signs this DID's commits. Writes are refused without one. */
    async requireSigningAccount(ctx, did, canonicalAccountId) {
      if (canonicalAccountId) return canonicalAccountId;
      const binding = await ctx.call('identitybindings.getByDid', { did });
      if (!binding?.canonicalAccountId) {
        throw new MoleculerError('No account on this server can sign for this DID', 422, 'SIGNING_UNAVAILABLE');
      }
      return binding.canonicalAccountId;
    },

    /** The N-triples the record read routes query. All literals are escaped. */
    buildRecordTriples({ did, collection, rkey, cid, commitResult, record, publishedAt, canonicalRefId }) {
      const subject = `<${this.settings.baseUri || 'https://example.com'}/atproto/${did}/${collection}/${rkey}>`;
      const literal = value =>
        `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
      const ns = 'https://atproto.com/ns#';
      const triple = (name, value) => `${subject} <${ns}${name}> ${literal(value)} .`;
      return [
        `${subject} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${ns}Record> .`,
        triple('hasCollection', collection),
        triple('hasRkey', rkey),
        triple('hasCid', cid),
        triple('hasCommitCid', commitResult.commitCid),
        triple('hasCommitSeq', commitResult.commitSeq),
        triple('did', did),
        triple('recordData', JSON.stringify(record)),
        publishedAt &&
          `${subject} <https://www.w3.org/ns/activitystreams#published> ${literal(publishedAt)}^^<http://www.w3.org/2001/XMLSchema#dateTime> .`,
        canonicalRefId && triple('canonicalRefId', canonicalRefId)
      ]
        .filter(Boolean)
        .join('\n');
    },

    /** Drop a record's content block, unless another record has identical content (and so the same CID). */
    async dropBlockIfUnused(ctx, repo, did, cid) {
      let stillReferenced = false;
      await repo.tree.walkLeaves((_key, value) => {
        if (value === cid) stillReferenced = true;
      });
      if (stillReferenced) return;
      await ctx.call('triplestore.update', {
        query: `DELETE WHERE { <https://atproto.com/blocks/${encodeURIComponent(did)}/${cid}> ?p ?o }`,
        dataset: did,
        webId: 'system'
      });
    },

    /** Queue a commit for RedPanda -> sidecar firehose, without waiting for it. Best effort. */
    async announceCommit(ctx, repo, { did, canonicalAccountId, commitResult }, ops) {
      try {
        const carBytes = await repo.getCheckout(commitResult.commitCid);
        await ctx.call('atproto.redpanda.queueCommit', {
          did,
          canonicalAccountId,
          repoVersion: 3,
          rev: commitResult.rev,
          commitCid: commitResult.commitCid,
          prevCommitCid: commitResult.prevCommitCid || null,
          prevDataCid: commitResult.prevDataCid || null,
          ops,
          carSliceBase64: carBytes.toString('base64'),
          emittedAt: new Date().toISOString()
        });
      } catch (error) {
        this.logger.warn('Failed to queue commit for RedPanda:', error.message);
      }
    },

    /**
     * Get the in-memory repository for a DID, creating it (and reloading its Merkle tree from stored
     * blocks) if this process has not seen it yet, e.g. after a restart. The signing identity is
     * (re)applied every time so a repository first created without one cannot keep committing unsigned.
     */
    async loadRepo(ctx, did, canonicalAccountId) {
      // Bound signing.signAtprotoCommit caller — in-process action calls don't go through moleculer-web,
      // so $headers isn't populated by an actual HTTP request; supply the shared-secret header manually,
      // matching how fedify-sidecar's SigningClient authenticates the same endpoint over HTTP.
      const signCall = canonicalAccountId
        ? params =>
            ctx.call('signing.signAtprotoCommit', params, {
              meta: { $headers: { authorization: `Bearer ${process.env.ACTIVITYPODS_TOKEN || ''}` } }
            })
        : null;

      let repo = this.settings.repositories.get(did);
      if (!repo) {
        try {
          await ctx.call('triplestore.dataset.create', { dataset: did });
          this.logger.info('Created dataset for DID:', did);
        } catch (error) {
          // Continue anyway - the dataset might already exist
          this.logger.warn(`Dataset creation failed for ${did}:`, error.message);
        }

        const storageCall = (action, params) => ctx.call(`triplestore.${action}`, params);
        repo = await Repo.initialize(did, storageCall, signCall, null, canonicalAccountId);
        this.settings.repositories.set(did, repo);
        this.logger.info('Created new repository for DID:', did);
      } else if (canonicalAccountId && !repo.canonicalAccountId) {
        repo.signCall = signCall;
        repo.canonicalAccountId = canonicalAccountId;
      }
      return repo;
    },

    /**
     * Decide whether the authenticated caller may write to this DID's repo.
     *
     * Caller identity comes from SemApps authentication (ctx.meta), exactly as for any other
     * authenticated route:
     *   - a user's own token:     ctx.meta.webId = the user
     *   - an app acting for them: ctx.meta.webId = the app (azp), ctx.meta.impersonatedUser = the user
     * The repo owner is the account bound to the DID in identitybindings. An app additionally needs
     * the user's SAI grant of the apods:PostOutbox special right.
     *
     * @returns {{ canonicalAccountId: string, userWebId: string }}
     */
    async authorizeWrite(ctx, did) {
      const caller = ctx.meta.webId;
      if (!caller || caller === 'anon') {
        throw new WebErrors.UnAuthorizedError(WebErrors.ERR_NO_TOKEN);
      }

      // identitybindings builds SPARQL by string interpolation, so never pass it an unvalidated DID.
      this.assertValidDid(did);

      const binding = await ctx.call('identitybindings.getByDid', { did });
      if (!binding) {
        throw new MoleculerError('No repository for this DID on this server', 404, 'REPO_NOT_FOUND');
      }

      const userWebId = ctx.meta.impersonatedUser || caller;
      if (userWebId !== binding.canonicalAccountId && userWebId !== binding.webId) {
        throw new WebErrors.ForbiddenError('You do not own this repository');
      }

      // Token belongs to an app acting on the user's behalf: it must hold PostOutbox for this user.
      if (ctx.meta.impersonatedUser && !(await appHasRight(ctx, caller, userWebId, 'apods:PostOutbox'))) {
        throw new WebErrors.ForbiddenError('This app has not been granted permission to post as you');
      }

      return { canonicalAccountId: binding.canonicalAccountId, userWebId };
    }
  }
};

module.exports = AtprotoService;
