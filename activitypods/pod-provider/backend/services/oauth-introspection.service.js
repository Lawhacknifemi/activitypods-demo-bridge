'use strict';

/**
 * Token Introspection — Moleculer Service
 *
 * The sidecar (Tier 2) is a resource server: it must decide "who is this bearer
 * token, and what may they do?" without ever holding the means to mint a
 * session. It asks ActivityPods (Tier 1), which is the only party that can
 * validate the tokens it issues.
 *
 * Route: POST /api/internal/oauth/introspect
 * Auth:  Bearer ${ACTIVITYPODS_TOKEN}   (service-to-service, sidecar -> pod provider)
 * Body:  { token: string }
 * Reply: RFC 7662-style
 *        { active: false }
 *        { active: true, sub, canonical_account_id, scope, client_id, token_type, exp }
 *
 * Recognised tokens:
 *   - ActivityPods session tokens ("<payload>.<hmac>", first-party password login)
 *   - Solid-OIDC JWTs issued by this provider (ID token carrying `webid` + `azp`)
 * Anything else (including ATProto-OAuth DPoP tokens, which the sidecar's own
 * authorization server issues and verifies) is reported inactive.
 */

const crypto = require('crypto');
const { Errors: E } = require('moleculer-web');
const userSessionToken = require('../helpers/user-session-token');

function safeEquals(a, b) {
  const ab = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

module.exports = {
  name: 'oauth-introspection',

  dependencies: ['api', 'jwk'],

  settings: {
    // Must match ACTIVITYPODS_TOKEN in the sidecar's environment.
    serviceToken: process.env.ACTIVITYPODS_TOKEN || '',
  },

  async started() {
    const serviceToken = this.settings.serviceToken;

    if (!serviceToken) {
      this.logger.warn('[OAuthIntrospection] ACTIVITYPODS_TOKEN is not set — all requests will be rejected');
    }

    await this.broker.call('api.addRoute', {
      route: {
        path: '/api/internal/oauth',
        authorization: false,
        authentication: false,
        bodyParsers: { json: { strict: false, limit: '16kb' } },
        onBeforeCall(ctx, _route, req) {
          const [scheme, provided] = (req.headers['authorization'] || '').trim().split(/\s+/);
          if (scheme !== 'Bearer' || !serviceToken || !provided || !safeEquals(serviceToken, provided)) {
            throw new E.UnAuthorizedError(E.ERR_NO_TOKEN, null, 'Invalid service token');
          }
          ctx.meta.$responseHeaders = {
            ...(ctx.meta.$responseHeaders || {}),
            'Cache-Control': 'no-store',
            Pragma: 'no-cache',
          };
        },
        aliases: {
          'POST /introspect': 'oauth-introspection.introspect',
        },
      },
    });

    this.logger.info('[OAuthIntrospection] Route POST /api/internal/oauth/introspect registered');
  },

  actions: {
    async introspect(ctx) {
      const token = typeof ctx.params?.token === 'string' ? ctx.params.token.trim() : '';
      if (!token) {
        return { active: false };
      }

      const parts = token.split('.');

      // ActivityPods session token: exactly "<payload>.<signature>"
      if (parts.length === 2) {
        const secret = userSessionToken.getUserTokenSecret(this.settings.serviceToken);
        const session = userSessionToken.verifyUserToken(token, secret);
        if (!session) return { active: false };
        return {
          active: true,
          sub: session.actorUri,
          canonical_account_id: session.actorUri,
          // First-party password login: full access, not bound to a third-party client.
          scope: 'full',
          client_id: 'first-party:password',
          token_type: 'session',
          exp: Math.floor(session.exp / 1000),
        };
      }

      // Solid-OIDC JWT issued by this provider
      if (parts.length === 3) {
        let payload = null;
        try {
          payload = await ctx.call('jwk.verifyToken', { token });
        } catch (_err) {
          payload = null;
        }
        const webId = payload?.webid;
        if (!payload || typeof webId !== 'string' || !webId) return { active: false };
        if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return { active: false };
        return {
          active: true,
          sub: webId,
          canonical_account_id: webId,
          // Scopes are not yet enforced per client; see the auth design doc (phase 1).
          scope: typeof payload.scope === 'string' ? payload.scope : 'openid webid',
          client_id: payload.azp || null,
          token_type: 'oidc',
          exp: typeof payload.exp === 'number' ? payload.exp : undefined,
        };
      }

      return { active: false };
    },
  },
};
