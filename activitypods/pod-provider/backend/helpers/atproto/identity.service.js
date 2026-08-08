const base64url = require('base64url');
const crypto = require('crypto');
const { dagCbor } = require('./atproto-utils');

const IdentityService = {
  name: 'atproto.identity',

  settings: {
    plcServer: 'https://plc.directory',
    pdsServer: null, // Will be set from config
    baseUrl: null
  },

  async started() {
    this.logger.info('Atproto Identity service started!');
  },

  actions: {
    /**
     * Create a new DID by building, signing, and submitting a real did:plc
     * genesis operation to the PLC directory (settings.plcServer — the real
     * production https://plc.directory by default). The resulting DID is
     * publicly resolvable by any relay/PDS/client, matching how a real
     * account is provisioned on the network.
     *
     * Requires the caller to have already generated the account's commit
     * and rotation secp256k1 keys and to pass their public keys in
     * multibase form (see services/core/auth.js's signup hook) — a
     * genesis operation's DID is derived from a hash of the operation
     * itself, which must already reference the real public keys.
     */
    async createDid(ctx) {
      const {
        handle,
        pdsServer,
        canonicalAccountId,
        commitPublicKeyMultibase,
        rotationPublicKeyMultibase
      } = ctx.params;

      if (!handle) throw new Error('Handle is required');
      if (!pdsServer) throw new Error('PDS server is required');
      if (!canonicalAccountId) throw new Error('canonicalAccountId is required');
      if (!commitPublicKeyMultibase) throw new Error('commitPublicKeyMultibase is required');
      if (!rotationPublicKeyMultibase) throw new Error('rotationPublicKeyMultibase is required');

      this.logger.info('Creating real did:plc for handle:', handle);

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

      this.logger.info('Computed real did:plc:', did);

      // 4. Submit to the PLC directory (same JSON representation used for hashing).
      const plcUrl = `${this.settings.plcServer}/${did}`;
      const response = await fetch(plcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signedOp)
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`PLC directory rejected genesis operation (HTTP ${response.status}): ${text}`);
      }

      this.logger.info('Published to PLC directory:', plcUrl);

      // 5. Persist locally too, for the existing listDids/getDid actions.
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

      return {
        did,
        handle,
        pdsServer,
        success: true,
        message: 'did:plc genesis operation created, signed, and published to the PLC directory'
      };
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
