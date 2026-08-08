/**
 * ATProto Identity API
 *
 * Exposes the logged-in user's own atprotoDid/atprotoHandle to the frontend.
 *
 * This fills a real gap: the frontend's OIDC callback (memory/frontend's
 * oidc.ts) used to try reading `atprotoDid` off the user's WebID profile
 * document — but nothing ever writes that field there. The actual binding
 * lives in the `identitybindings` service's own Fuseki dataset, which was
 * only reachable via the internal, bearer-token-gated API meant for
 * server-to-server calls (internal-identity-projection-api.service.js) —
 * not something the browser has credentials for.
 *
 * This route uses the SAME `authentication: true` mechanism as any other
 * authenticated frontend-facing route (see app-status.js) — the OIDC
 * access token the frontend already holds after sign-in is enough;
 * ctx.meta.webId is populated by the standard auth middleware, exactly
 * like it is for a normal LDP resource request. No new credential type,
 * no extra token exchange.
 */
const AtprotoIdentityApiService = {
  name: 'atproto-identity-api',
  dependencies: ['api', 'identitybindings'],
  started() {
    this.broker.call('api.addRoute', {
      route: {
        name: 'atproto-identity-api',
        path: '/.well-known/atproto-identity',
        authentication: true,
        aliases: {
          'GET /': 'atproto-identity-api.get'
        }
      }
    });
  },
  actions: {
    async get(ctx) {
      const webId = ctx.meta.impersonatedUser || ctx.meta.webId;
      if (!webId) {
        return { atprotoDid: null, atprotoHandle: null };
      }

      const binding = await ctx.call('identitybindings.getByCanonicalAccountId', {
        canonicalAccountId: webId
      });

      return {
        atprotoDid: binding?.atprotoDid || null,
        atprotoHandle: binding?.atprotoHandle || null
      };
    }
  }
};

module.exports = AtprotoIdentityApiService;
