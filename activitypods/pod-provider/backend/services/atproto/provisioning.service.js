'use strict';

/**
 * ATProto identity provisioning — Moleculer service
 *
 * Runs helpers/atproto/provisioning.js for an account (at signup) and retries pending accounts.
 * An account is "pending" while it has a provisioning record in the identities dataset; the record is
 * removed once its DID is bound. Accounts without a record are never touched.
 *
 * Single-instance: concurrent attempts are de-duplicated in this process only.
 */

const CONFIG = require('../../config/config');
const { provisionIdentity } = require('../../helpers/atproto/provisioning');
const { namedNode, quad } = require('@rdfjs/data-model');

const NS = 'https://activitypods.org/ns#';
const AS_ALSO_KNOWN_AS = 'https://www.w3.org/ns/activitystreams#alsoKnownAs';

/** Account URIs are interpolated into SPARQL, so refuse anything that could escape an IRI or literal. */
function assertAccountUri(webId) {
  if (typeof webId !== 'string' || !/^https?:\/\/[^\s<>"'{}|\\^`]+$/.test(webId)) {
    throw new Error('Invalid account URI');
  }
}

const recordUri = webId => `${webId}#atproto-provisioning`;

module.exports = {
  name: 'atproto.provisioning',

  dependencies: ['triplestore', 'identitybindings'],

  settings: {
    dataset: 'identities',
    retryIntervalMs: Number(process.env.ATPROTO_PROVISION_INTERVAL_MS) || 60_000,
    batchSize: 10
  },

  created() {
    this.inFlight = new Map();
    this.retrying = false;
  },

  async started() {
    this.timer = setInterval(() => {
      this.retryDue().catch(error => this.logger.warn(`[Provisioning] Retry pass failed: ${error.message}`));
    }, this.settings.retryIntervalMs);
    this.timer.unref?.();
  },

  async stopped() {
    clearInterval(this.timer);
  },

  actions: {
    /** Give this account an identity now, or leave it pending for the retry pass. */
    ensure: {
      params: { webId: { type: 'string', min: 1 } },
      handler(ctx) {
        return this.ensureOnce(ctx.params.webId);
      }
    },

    status: {
      params: { webId: { type: 'string', min: 1 } },
      async handler(ctx) {
        const { webId } = ctx.params;
        assertAccountUri(webId);
        const binding = await ctx.call('identitybindings.getByCanonicalAccountId', { canonicalAccountId: webId });
        if (binding?.atprotoDid) return { status: 'ready', did: binding.atprotoDid };
        const state = await this.loadState(webId);
        if (!state) return { status: 'none' };
        const { attempts, nextAttemptAt, lastError } = state;
        return { status: 'pending', attempts, nextAttemptAt, lastError };
      }
    }
  },

  methods: {
    ensureOnce(webId) {
      assertAccountUri(webId);
      if (!this.inFlight.has(webId)) {
        const attempt = this.attempt(webId).finally(() => this.inFlight.delete(webId));
        this.inFlight.set(webId, attempt);
      }
      return this.inFlight.get(webId);
    },

    async attempt(webId) {
      const url = new URL(webId);
      const username = url.pathname.replace(/^\//, '').split('/')[0];
      const result = await provisionIdentity(this.dependenciesFor(webId, username), `${username}.${url.hostname}`);
      if (result.status === 'ready') {
        // Fast-path cache for this process lifetime (see helpers/atproto/bridge.service.js).
        await this.broker
          .call('atproto.bridge.registerMapping', { actorUri: webId, did: result.did })
          .catch(error => this.logger.warn(`[Provisioning] Bridge mapping not cached: ${error.message}`));
        await this.publishDidOnActor(webId, username, result.did).catch(error =>
          this.logger.warn(`[Provisioning] DID not added to ${webId}'s profile: ${error.message}`)
        );
        this.logger.info(`[Provisioning] ${webId} -> ${result.did}`);
      } else {
        this.logger.warn(`[Provisioning] ${webId} is pending: ${result.error}`);
      }
      return result;
    },

    /**
     * Lists the DID in the actor's alsoKnownAs as at://<did>, so apps reading the profile can find the
     * Bluesky identity. Adding a triple that is already there changes nothing, so this is safe to repeat.
     */
    async publishDidOnActor(webId, username, did) {
      await this.broker.call(
        'ldp.resource.patch',
        {
          resourceUri: webId,
          triplesToAdd: [quad(namedNode(webId), namedNode(AS_ALSO_KNOWN_AS), namedNode(`at://${did}`))]
        },
        { meta: { webId: 'system', dataset: username, skipObjectsWatcher: true } }
      );
    },

    dependenciesFor(webId, username) {
      const call = (action, params, meta) => this.broker.call(action, params, meta && { meta });
      // In-process calls don't pass through the gateway, so supply the signing service's header.
      const signingMeta = { $headers: { authorization: `Bearer ${process.env.ACTIVITYPODS_TOKEN || ''}` } };
      const getBinding = () => call('identitybindings.getByCanonicalAccountId', { canonicalAccountId: webId });
      const generateKey = () =>
        call(
          'keys.generateSecp256k1Key',
          { webId, attachToWebId: false, publishKey: false },
          { dataset: username, webId: 'system' }
        );

      return {
        now: () => Date.now(),
        getBinding,
        saveBinding: async fields => {
          await call('identitybindings.upsert', { canonicalAccountId: webId, webId, ...fields });
        },
        createKeys: async () => {
          const [commit, rotation] = await Promise.all([generateKey(), generateKey()]);
          return { atSigningKeyRef: commit.keyRef, atRotationKeyRef: rotation.keyRef };
        },
        publicKey: async purpose =>
          (await call('signing.getAtprotoPublicKey', { canonicalAccountId: webId, purpose }, signingMeta))
            .publicKeyMultibase,
        prepareGenesis: ({ handle, commitKey, rotationKey }) =>
          call('atproto.identity.prepareGenesis', {
            handle,
            pdsServer: CONFIG.ATPROTO_PDS_ENDPOINT,
            canonicalAccountId: webId,
            commitPublicKeyMultibase: commitKey,
            rotationPublicKeyMultibase: rotationKey
          }),
        resolveDid: did => call('atproto.identity.resolveDid', { did }),
        publishGenesis: (did, operation) => call('atproto.identity.publishGenesis', { did, operation }),
        loadState: () => this.loadState(webId),
        saveState: state => this.saveState(webId, state),
        clearState: () => this.clearState(webId)
      };
    },

    async retryDue() {
      if (this.retrying) return;
      this.retrying = true;
      try {
        const result = await this.broker.call('triplestore.query', {
          query: `
            PREFIX apods: <${NS}>
            SELECT ?webId WHERE {
              ?record a apods:AtprotoProvisioning ; apods:webId ?webId ; apods:nextAttemptAt ?next .
              FILTER(?next <= ${Date.now()})
            } ORDER BY ?next LIMIT ${this.settings.batchSize}`,
          dataset: this.settings.dataset,
          webId: 'system'
        });
        const rows = Array.isArray(result) ? result : result.results?.bindings || [];
        for (const row of rows) {
          const webId = row.webId?.value ?? row.webId;
          // Never create an identity for an account that has since been removed.
          const account = await this.broker.call('auth.account.findByWebId', { webId });
          if (!account) await this.clearState(webId);
          else await this.ensureOnce(webId);
        }
      } finally {
        this.retrying = false;
      }
    },

    async loadState(webId) {
      const result = await this.broker.call('triplestore.query', {
        query: `PREFIX apods: <${NS}> SELECT ?state WHERE { <${recordUri(webId)}> apods:state ?state }`,
        dataset: this.settings.dataset,
        webId: 'system'
      });
      const rows = Array.isArray(result) ? result : result.results?.bindings || [];
      const value = rows[0]?.state?.value ?? rows[0]?.state;
      return value ? JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) : null;
    },

    async saveState(webId, state) {
      const record = `<${recordUri(webId)}>`;
      await this.broker.call('triplestore.update', {
        query: `
          PREFIX apods: <${NS}>
          DELETE { ${record} ?p ?o }
          INSERT {
            ${record} a apods:AtprotoProvisioning ;
              apods:webId "${webId}" ;
              apods:nextAttemptAt ${Math.trunc(state.nextAttemptAt)} ;
              apods:state "${Buffer.from(JSON.stringify(state)).toString('base64url')}" .
          }
          WHERE { OPTIONAL { ${record} ?p ?o } }`,
        dataset: this.settings.dataset,
        webId: 'system'
      });
    },

    async clearState(webId) {
      assertAccountUri(webId);
      await this.broker.call('triplestore.update', {
        query: `DELETE WHERE { <${recordUri(webId)}> ?p ?o }`,
        dataset: this.settings.dataset,
        webId: 'system'
      });
    }
  }
};
