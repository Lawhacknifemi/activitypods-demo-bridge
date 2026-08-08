const path = require('path');
const urlJoin = require('url-join');
const { AuthLocalService } = require('@semapps/auth');
const CONFIG = require('../../config/config');
const transport = require('../../config/transport');

module.exports = {
  mixins: [AuthLocalService],
  settings: {
    baseUrl: CONFIG.BASE_URL,
    jwtPath: path.resolve(__dirname, '../../jwt'),
    accountsDataset: CONFIG.AUTH_ACCOUNTS_DATASET,
    reservedUsernames: CONFIG.AUTH_RESERVED_USER_NAMES,
    minPasswordLength: 8, // Same as frontend requirement
    minUsernameLength: 2,
    webIdSelection: ['nick', 'schema:knowsLanguage'],
    formUrl: CONFIG.FRONTEND_URL ? urlJoin(CONFIG.FRONTEND_URL, 'login') : undefined,
    podProvider: true,
    mail: {
      from: `${CONFIG.FROM_NAME} <${CONFIG.FROM_EMAIL}>`,
      transport,
      defaults: {
        locale: CONFIG.DEFAULT_LOCALE,
        frontUrl: CONFIG.FRONTEND_URL
      }
    }
  },
  hooks: {
    after: {
      async signup(ctx, res) {
        const { webId } = res;

        await ctx.call('auth-agent.waitForResourceCreation', { webId });
        await ctx.call('agent-registry.waitForResourceCreation', { webId });
        await ctx.call('auth-registry.waitForResourceCreation', { webId });
        await ctx.call('data-registry.waitForResourceCreation', { webId });

        await ctx.call('activitypub.actor.awaitCreateComplete', {
          actorUri: webId,
          additionalKeys: [
            'pim:storage',
            'pim:preferencesFile',
            'interop:hasAuthorizationAgent',
            'interop:hasRegistrySet',
            'solid:publicTypeIndex'
          ]
        });

        // Wait until all data and type registrations are created
        // This is necessary for the data provider to be able to load all containers
        await ctx.call('data-registry.awaitCreateComplete', { webId });
        await ctx.call('type-indexes.awaitCreateComplete', { webId });

        // Auto-generate a real, publicly-registered did:plc and register
        // mapping for ATProto.
        //
        // Order matters here: a did:plc genesis operation's DID is derived
        // from a hash of the operation itself, which must already reference
        // the account's real public keys — so the keys have to exist before
        // atproto.identity.createDid is called, not after.
        try {
          const url = new URL(webId);
          const username = url.pathname.replace(/^\//, '').split('/')[0];
          const hostname = url.hostname;
          const handle = `${username}.${hostname}`;

          const [commitKey, rotationKey] = await Promise.all([
            ctx.call('keys.generateSecp256k1Key', { webId, attachToWebId: false, publishKey: false }),
            ctx.call('keys.generateSecp256k1Key', { webId, attachToWebId: false, publishKey: false })
          ]);

          // Partial binding (keys, no DID yet) — signAtprotoPlcOp's genesis
          // path needs atRotationKeyRef to sign the genesis operation.
          await ctx.call('identitybindings.upsert', {
            canonicalAccountId: webId,
            webId,
            atSigningKeyRef: commitKey.keyRef,
            atRotationKeyRef: rotationKey.keyRef
          });

          ctx.broker.logger.info(`[Auth] Auto-creating real did:plc for signup: ${handle}`);

          const didResult = await ctx.call('atproto.identity.createDid', {
            handle,
            pdsServer: CONFIG.ATPROTO_PDS_ENDPOINT,
            canonicalAccountId: webId,
            commitPublicKeyMultibase: commitKey.publicKeyMultibase,
            rotationPublicKeyMultibase: rotationKey.publicKeyMultibase
          });

          if (didResult && didResult.did) {
            // Fast-path cache for this process lifetime (see helpers/atproto/bridge.service.js).
            await ctx.call('atproto.bridge.registerMapping', {
              actorUri: webId,
              did: didResult.did
            });

            // Finalize the durable identity binding now that the real DID
            // is known and published.
            await ctx.call('identitybindings.upsert', {
              canonicalAccountId: webId,
              webId,
              atprotoDid: didResult.did,
              atprotoHandle: handle,
              atSigningKeyRef: commitKey.keyRef,
              atRotationKeyRef: rotationKey.keyRef
            });

            ctx.broker.logger.info(
              `[Auth] Registered durable ATProto identity binding: ${webId} -> ${didResult.did}`
            );
          }
        } catch (error) {
          // Do not fail signup over this — the account itself is created;
          // only the ATProto identity is missing, and AT projection for
          // this account will fail closed (see helpers/atproto/bridge.service.js)
          // rather than break the underlying AP post.
          ctx.broker.logger.error('[Auth] Failed to auto-create ATProto identity:', error.message);
        }

        return res;
      }
    }
  }
};
