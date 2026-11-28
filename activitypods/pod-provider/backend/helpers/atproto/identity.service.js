const base64url = require('base64url');
const crypto = require('crypto');
const { MoleculerError } = require('moleculer').Errors;
const { dagCbor } = require('./atproto-utils');

const PLC_TIMEOUT_MS = 15_000;

const IdentityService = {
  name: 'atproto.identity',

  settings: {
    // Overridable so development and tests never publish to the public directory.
    plcServer: process.env.ATPROTO_PLC_URL || 'https://plc.directory',
    pdsServer: null, // Will be set from config
    baseUrl: null
  },

  async started() {
    this.logger.info('Atproto Identity service started!');
  },

  methods: {
    assertPlcDid(did) {
      if (typeof did !== 'string' || !/^did:plc:[a-z2-7]{24}$/.test(did)) {
        throw new MoleculerError('Invalid did:plc', 400, 'INVALID_DID');
      }
    }
  },

  actions: {
    /**
     * Build and sign a did:plc genesis operation, without publishing it. The DID is derived from the
     * signed operation, so the caller must store both before publishing (see
     * helpers/atproto/provisioning.js): signing again would give a different DID.
     *
     * Requires the account's commit and rotation secp256k1 public keys in multibase form.
     */
    async prepareGenesis(ctx) {
      const { handle, pdsServer, canonicalAccountId, commitPublicKeyMultibase, rotationPublicKeyMultibase } =
        ctx.params;

      if (!handle) throw new Error('Handle is required');
      if (!pdsServer) throw new Error('PDS server is required');
      if (!canonicalAccountId) throw new Error('canonicalAccountId is required');
      if (!commitPublicKeyMultibase) throw new Error('commitPublicKeyMultibase is required');
      if (!rotationPublicKeyMultibase) throw new Error('rotationPublicKeyMultibase is required');

      // 1. Build the unsigned genesis operation per the did:plc spec
      //    (https://github.com/did-method-plc/did-method-plc).
      const unsignedOp = {
        type: 'plc_operation',
        rotationKeys: [`did:key:${rotationPublicKeyMultibase}`],
        verificationMethods: { atproto: `did:key:${commitPublicKeyMultibase}` },
        alsoKnownAs: [`at://${handle}`],
        services: {
          atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: pdsServer }
        },
        prev: null
      };

      // 2. Sign the DAG-CBOR-encoded unsigned operation with the rotation key.
      const unsignedOpBytes = await dagCbor.encode(unsignedOp);
      const signResult = await ctx.call(
        'signing.signAtprotoPlcOp',
        {
          canonicalAccountId,
          did: '',
          operationBytesBase64: Buffer.from(unsignedOpBytes).toString('base64'),
          isGenesis: true
        },
        // In-process action calls don't go through moleculer-web, so
        // $headers isn't populated by a real HTTP request — supply the
        // shared-secret header manually (see the matching signCall in
        // atproto.service.js#createRecord for the same pattern).
        { meta: { $headers: { authorization: `Bearer ${process.env.ACTIVITYPODS_TOKEN || ''}` } } }
      );
      // 3. The DID is derived from the SHA-256 hash of the DAG-CBOR-encoded
      //    SIGNED operation, base32-encoded (RFC4648, lowercase, unpadded)
      //    and truncated to 24 characters. Per spec, `sig` is included in
      //    this hashed form as a base64url STRING, not raw bytes — using
      //    raw bytes here (an earlier version of this code) computes a
      //    different hash than the real PLC directory does, and it will
      //    reject the operation with "Hash of genesis operation does not
      //    match DID identifier".
      const signedOp = { ...unsignedOp, sig: signResult.signatureBase64Url };
      const signedOpBytes = await dagCbor.encode(signedOp);
      const opHash = crypto.createHash('sha256').update(Buffer.from(signedOpBytes)).digest();
      const { base32 } = await import('multiformats/bases/base32');
      const did = 'did:plc:' + base32.baseEncode(opHash).slice(0, 24);

      return { did, operation: signedOp };
    },

    /** The DID document the directory serves for `did`, or null if it has none. */
    async resolveDid(ctx) {
      const { did } = ctx.params;
      this.assertPlcDid(did);
      const response = await fetch(`${this.settings.plcServer}/${did}`, {
        signal: AbortSignal.timeout(PLC_TIMEOUT_MS)
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`PLC directory lookup failed (HTTP ${response.status})`);
      return response.json();
    },

    /** Publish a prepared genesis operation. The default directory is the public plc.directory. */
    async publishGenesis(ctx) {
      const { did, operation } = ctx.params;
      this.assertPlcDid(did);
      const response = await fetch(`${this.settings.plcServer}/${did}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(operation),
        signal: AbortSignal.timeout(PLC_TIMEOUT_MS)
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const rejected = response.status >= 400 && response.status < 500 && response.status !== 429;
        throw new MoleculerError(
          `PLC directory rejected genesis operation (HTTP ${response.status}): ${text.slice(0, 200)}`,
          502,
          'PLC_PUBLISH_FAILED',
          { rejected }
        );
      }
      this.logger.info('Published to PLC directory:', did);

      const handle = String(operation.alsoKnownAs?.[0] || '').replace(/^at:\/\//, '').replace(/["\\\r\n]/g, '');
      const pdsServer = String(operation.services?.atproto_pds?.endpoint || '').replace(/["\\\r\n]/g, '');
      const signedOp = operation;
      // Persist locally too, for the existing listDids/getDid actions.
      try {
        await ctx.call('triplestore.dataset.create', { dataset: 'identities' });
      } catch (error) {
        this.logger.info('Identities dataset already exists or creation failed:', error.message);
      }

      const createdAt = new Date().toISOString();
      await ctx.call('triplestore.insert', {
        resource: `
          <${did}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://atproto.com/ns#Identity> .
          <${did}> <https://atproto.com/ns#hasHandle> "${handle}" .
          <${did}> <https://atproto.com/ns#hasPdsServer> "${pdsServer}" .
          <${did}> <https://atproto.com/ns#hasGenesisOperation> "${base64url.encode(JSON.stringify(signedOp))}" .
          <${did}> <https://www.w3.org/ns/activitystreams#published> "${createdAt}"^^<http://www.w3.org/2001/XMLSchema#dateTime> .
        `,
        contentType: 'application/n-triples',
        dataset: 'identities',
        webId: 'system'
      });

      return { did };
    },

    /**
     * List all created DIDs
     */
    async listDids(ctx) {
      try {
        // Create the identities dataset if it doesn't exist
        try {
          await ctx.call('triplestore.dataset.create', { dataset: 'identities' });
          this.logger.info('Created identities dataset');
        } catch (error) {
          this.logger.info('Identities dataset already exists or creation failed:', error.message);
        }

        const result = await ctx.call('triplestore.query', {
          query: `
            SELECT ?did ?handle ?pdsServer ?displayName ?description ?createdAt
            WHERE {
              ?did <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://atproto.com/ns#Identity> .
              ?did <https://atproto.com/ns#hasHandle> ?handle .
              ?did <https://atproto.com/ns#hasPdsServer> ?pdsServer .
              OPTIONAL { ?did <https://atproto.com/ns#hasDisplayName> ?displayName }
              OPTIONAL { ?did <https://atproto.com/ns#hasDescription> ?description }
              ?did <https://www.w3.org/ns/activitystreams#published> ?createdAt .
            }
            ORDER BY DESC(?createdAt)
          `,
          dataset: 'identities',
          webId: 'system'
        });

        return {
          dids: result.results.bindings.map(binding => ({
            did: binding.did.value,
            handle: binding.handle.value,
            pdsServer: binding.pdsServer.value,
            displayName: binding.displayName?.value || '',
            description: binding.description?.value || '',
            createdAt: binding.createdAt.value
          })),
          success: true
        };

      } catch (error) {
        this.logger.error('Failed to list DIDs:', error);
        throw new Error(`Failed to list DIDs: ${error.message}`);
      }
    },

    /**
     * Get DID details
     */
    async getDid(ctx) {
      const { did } = ctx.params;
      
      if (!did) {
        throw new Error('DID is required');
      }

      try {
        const result = await ctx.call('triplestore.query', {
          query: `
            SELECT ?handle ?pdsServer ?displayName ?description ?createdAt
            WHERE {
              <${did}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://atproto.com/ns#Identity> .
              <${did}> <https://atproto.com/ns#hasHandle> ?handle .
              <${did}> <https://atproto.com/ns#hasPdsServer> ?pdsServer .
              OPTIONAL { <${did}> <https://atproto.com/ns#hasDisplayName> ?displayName }
              OPTIONAL { <${did}> <https://atproto.com/ns#hasDescription> ?description }
              <${did}> <https://www.w3.org/ns/activitystreams#published> ?createdAt .
            }
          `,
          dataset: 'identities',
          webId: 'system'
        });

        if (result.results.bindings.length === 0) {
          throw new Error('DID not found');
        }

        const binding = result.results.bindings[0];
        return {
          did: did,
          handle: binding.handle.value,
          pdsServer: binding.pdsServer.value,
          displayName: binding.displayName?.value || '',
          description: binding.description?.value || '',
          createdAt: binding.createdAt.value,
          success: true
        };

      } catch (error) {
        this.logger.error('Failed to get DID:', error);
        throw new Error(`Failed to get DID: ${error.message}`);
      }
    }
  }
};

module.exports = IdentityService;
