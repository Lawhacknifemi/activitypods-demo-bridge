const { MoleculerError } = require('moleculer').Errors;

module.exports = {
  name: 'identitybindings',
  settings: {
    dataset: 'identities'
  },
  dependencies: ['triplestore'],

  async started() {
    try {
      await this.broker.call('triplestore.dataset.create', { dataset: this.settings.dataset });
      this.logger.info('Created identities dataset successfully for identity bindings');
    } catch (error) {
      this.logger.info('Identities dataset already exists or creation failed:', error.message);
    }
  },

  actions: {
    /**
     * Create or update an identity binding.
     * Uses a deterministic resource URI per account: <webId>#identity-binding-atproto
     */
    upsert: {
      params: {
        canonicalAccountId: { type: 'string', min: 1 },
        webId: { type: 'string', min: 1 },
        atprotoDid: { type: 'string', optional: true },
        atprotoHandle: { type: 'string', optional: true },
        atSigningKeyRef: { type: 'string', optional: true },
        atRotationKeyRef: { type: 'string', optional: true }
      },
      async handler(ctx) {
        const {
          canonicalAccountId,
          webId,
          atprotoDid,
          atprotoHandle,
          atSigningKeyRef,
          atRotationKeyRef
        } = ctx.params;

        const resourceUri = `${webId}#identity-binding-atproto`;

        const query = `
          PREFIX apods: <https://activitypods.org/ns#>
          DELETE {
            <${resourceUri}> ?p ?o .
          }
          INSERT {
            <${resourceUri}> a <https://activitypods.org/ns#AtprotoIdentityBinding> ;
              apods:canonicalAccountId "${canonicalAccountId}" ;
              apods:webId "${webId}" ;
              apods:atprotoDid "${atprotoDid || ''}" ;
              apods:atprotoHandle "${atprotoHandle || ''}" ;
              apods:atSigningKeyRef "${atSigningKeyRef || ''}" ;
              apods:atRotationKeyRef "${atRotationKeyRef || ''}" .
          }
          WHERE {
            OPTIONAL { <${resourceUri}> ?p ?o }
          }
        `;

        try {
          await ctx.call('triplestore.update', {
            query,
            dataset: this.settings.dataset,
            webId: 'system'
          });
        } catch (error) {
          this.logger.error('Failed to upsert identity binding:', error);
          throw new MoleculerError('Database update failed', 500, 'DB_ERROR', { message: error.message });
        }

        return {
          id: resourceUri,
          canonicalAccountId,
          webId,
          atprotoDid: atprotoDid || null,
          atprotoHandle: atprotoHandle || null,
          atSigningKeyRef: atSigningKeyRef || null,
          atRotationKeyRef: atRotationKeyRef || null
        };
      }
    },

    /**
     * Get identity binding by canonicalAccountId.
     */
    getByCanonicalAccountId: {
      params: {
        canonicalAccountId: { type: 'string', min: 1 }
      },
      async handler(ctx) {
        const { canonicalAccountId } = ctx.params;
        const query = `
          PREFIX apods: <https://activitypods.org/ns#>
          SELECT ?id ?webId ?atprotoDid ?atprotoHandle ?atSigningKeyRef ?atRotationKeyRef
          WHERE {
            ?id a <https://activitypods.org/ns#AtprotoIdentityBinding> ;
                apods:canonicalAccountId "${canonicalAccountId}" ;
                apods:webId ?webId .
            OPTIONAL { ?id apods:atprotoDid ?atprotoDid }
            OPTIONAL { ?id apods:atprotoHandle ?atprotoHandle }
            OPTIONAL { ?id apods:atSigningKeyRef ?atSigningKeyRef }
            OPTIONAL { ?id apods:atRotationKeyRef ?atRotationKeyRef }
          }
        `;

        const result = await ctx.call('triplestore.query', {
          query,
          dataset: this.settings.dataset,
          webId: 'system'
        });

        const bindings = result.results?.bindings || result.bindings || result || [];
        if (bindings.length === 0) return null;
        const b = bindings[0];

        return {
          id: b.id?.value,
          canonicalAccountId,
          webId: b.webId?.value,
          atprotoDid: (b.atprotoDid?.value !== '') ? b.atprotoDid?.value : null,
          atprotoHandle: (b.atprotoHandle?.value !== '') ? b.atprotoHandle?.value : null,
          atSigningKeyRef: (b.atSigningKeyRef?.value !== '') ? b.atSigningKeyRef?.value : null,
          atRotationKeyRef: (b.atRotationKeyRef?.value !== '') ? b.atRotationKeyRef?.value : null
        };
      }
    },

    /**
     * Get identity binding by ATProto DID.
     */
    getByDid: {
      params: {
        did: { type: 'string', min: 1 }
      },
      async handler(ctx) {
        const { did } = ctx.params;
        const query = `
          PREFIX apods: <https://activitypods.org/ns#>
          SELECT ?id ?canonicalAccountId ?webId ?atprotoHandle ?atSigningKeyRef ?atRotationKeyRef
          WHERE {
            ?id a <https://activitypods.org/ns#AtprotoIdentityBinding> ;
                apods:atprotoDid "${did}" ;
                apods:canonicalAccountId ?canonicalAccountId ;
                apods:webId ?webId .
            OPTIONAL { ?id apods:atprotoHandle ?atprotoHandle }
            OPTIONAL { ?id apods:atSigningKeyRef ?atSigningKeyRef }
            OPTIONAL { ?id apods:atRotationKeyRef ?atRotationKeyRef }
          }
        `;

        const result = await ctx.call('triplestore.query', {
          query,
          dataset: this.settings.dataset,
          webId: 'system'
        });

        const bindings = result.results?.bindings || result.bindings || result || [];
        if (bindings.length === 0) return null;
        const b = bindings[0];

        return {
          id: b.id?.value,
          canonicalAccountId: b.canonicalAccountId?.value,
          webId: b.webId?.value,
          atprotoDid: did,
          atprotoHandle: (b.atprotoHandle?.value !== '') ? b.atprotoHandle?.value : null,
          atSigningKeyRef: (b.atSigningKeyRef?.value !== '') ? b.atSigningKeyRef?.value : null,
          atRotationKeyRef: (b.atRotationKeyRef?.value !== '') ? b.atRotationKeyRef?.value : null
        };
      }
    },

    /**
     * Get identity binding by ATProto handle.
     */
    getByHandle: {
      params: {
        handle: { type: 'string', min: 1 }
      },
      async handler(ctx) {
        const { handle } = ctx.params;
        const query = `
          PREFIX apods: <https://activitypods.org/ns#>
          SELECT ?id ?canonicalAccountId ?webId ?atprotoDid ?atSigningKeyRef ?atRotationKeyRef
          WHERE {
            ?id a <https://activitypods.org/ns#AtprotoIdentityBinding> ;
                apods:atprotoHandle "${handle}" ;
                apods:canonicalAccountId ?canonicalAccountId ;
                apods:webId ?webId .
            OPTIONAL { ?id apods:atprotoDid ?atprotoDid }
            OPTIONAL { ?id apods:atSigningKeyRef ?atSigningKeyRef }
            OPTIONAL { ?id apods:atRotationKeyRef ?atRotationKeyRef }
          }
        `;

        const result = await ctx.call('triplestore.query', {
          query,
          dataset: this.settings.dataset,
          webId: 'system'
        });

        const bindings = result.results?.bindings || result.bindings || result || [];
        if (bindings.length === 0) return null;
        const b = bindings[0];

        return {
          id: b.id?.value,
          canonicalAccountId: b.canonicalAccountId?.value,
          webId: b.webId?.value,
          atprotoDid: (b.atprotoDid?.value !== '') ? b.atprotoDid?.value : null,
          atprotoHandle: handle,
          atSigningKeyRef: (b.atSigningKeyRef?.value !== '') ? b.atSigningKeyRef?.value : null,
          atRotationKeyRef: (b.atRotationKeyRef?.value !== '') ? b.atRotationKeyRef?.value : null
        };
      }
    }
  }
};
