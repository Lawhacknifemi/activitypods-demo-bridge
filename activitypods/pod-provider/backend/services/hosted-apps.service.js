'use strict';

/**
 * Hosted Apps — Moleculer Service (prototype)
 *
 * Publishes the SAI `interop:Application` document (and its access-need groups) of apps that
 * registered themselves dynamically at /.oidc/auth/reg, so a native/mobile client with no backend
 * and no website can still go through the normal ActivityPods app-registration flow
 * (auth-agent.registerApp -> grants -> WebACL, connected-apps list, uninstall).
 *
 *   GET /hosted-apps/:id                              -> interop:Application
 *   GET /hosted-apps/:id/access-needs/:necessity      -> interop:AccessNeedGroup (required|optional)
 *
 * Documents are rendered on demand from the registered OIDC client's stored metadata; nothing is
 * persisted here, so deleting the client removes the app. The routes are public, as an app's
 * description must be to a pod provider fetching it over the network.
 *
 * NOTE: the URL must NOT start with a dot ("/.xyz") — ldp.remote.isRemote() treats those as local
 * and the SAI code (ldp.remote.getNetwork) would refuse to fetch them.
 */

const CONFIG = require('../config/config');
const {
  HOSTED_APPS_PATH,
  NECESSITIES,
  buildAppUri,
  parseAppId,
  buildApplicationDocument,
  buildAccessNeedGroupDocument
} = require('../helpers/hosted-apps');

module.exports = {
  name: 'hosted-apps',

  // Deliberately NOT depending on 'solid-oidc': it mounts the OIDC provider route last (after a 10s
  // delay) because any api.addRoute() made after it overwrites that route. Depending on it would make
  // this service start later and break OIDC. solid-oidc is looked up lazily, per request, instead.
  dependencies: ['api'],

  settings: {
    baseUrl: CONFIG.BASE_URL
  },

  async started() {
    await this.broker.call('api.addRoute', {
      route: {
        path: `/${HOSTED_APPS_PATH}`,
        authorization: false,
        authentication: false,
        aliases: {
          'GET /:id': 'hosted-apps.getApplication',
          'GET /:id/access-needs/:necessity': 'hosted-apps.getAccessNeedGroup'
        }
      },
      toBottom: false
    });

    this.logger.info(`[HostedApps] Routes GET /${HOSTED_APPS_PATH}/:id registered`);
  },

  actions: {
    async getApplication(ctx) {
      const found = await this.loadClient(ctx, ctx.params.id);
      if (!found) return this.notFound(ctx);

      this.setLdHeaders(ctx);
      return buildApplicationDocument({ baseUrl: this.settings.baseUrl, appUri: found.appUri, client: found.client });
    },

    async getAccessNeedGroup(ctx) {
      const { id, necessity } = ctx.params;
      if (!NECESSITIES.includes(necessity)) return this.notFound(ctx);

      const found = await this.loadClient(ctx, id);
      if (!found) return this.notFound(ctx);

      const group = buildAccessNeedGroupDocument({
        baseUrl: this.settings.baseUrl,
        appUri: found.appUri,
        necessity,
        client: found.client
      });
      // A group that would grant nothing is not advertised by the Application, so it doesn't exist.
      if (group['apods:hasSpecialRights'].length === 0) return this.notFound(ctx);

      this.setLdHeaders(ctx);
      return group;
    }
  },

  methods: {
    async loadClient(ctx, id) {
      // Reject anything that isn't a well-formed id before it can reach the OIDC client lookup.
      const appUri = buildAppUri(this.settings.baseUrl, id);
      if (!parseAppId(this.settings.baseUrl, appUri)) return null;

      await this.broker.waitForServices(['solid-oidc'], 5000);
      const client = await ctx.call('solid-oidc.getClientMetadata', { clientId: appUri });
      return client ? { appUri, client } : null;
    },

    setLdHeaders(ctx) {
      ctx.meta.$responseType = 'application/ld+json; charset=utf-8';
      ctx.meta.$responseHeaders = { ...(ctx.meta.$responseHeaders || {}), 'Cache-Control': 'no-store' };
    },

    notFound(ctx) {
      ctx.meta.$statusCode = 404;
      return { error: 'not_found', message: 'No such hosted application' };
    }
  }
};
