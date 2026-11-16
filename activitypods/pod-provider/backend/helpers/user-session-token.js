'use strict';

/**
 * ActivityPods-issued user session tokens ("<base64url payload>.<hmac>").
 *
 * These are minted by internal-social-api's password login and are meant to be
 * verifiable ONLY by ActivityPods (Tier 1). The signing secret is
 * USER_TOKEN_SECRET and must never be shared with the sidecar (Tier 2): the
 * sidecar verifies tokens by asking ActivityPods to introspect them
 * (POST /api/internal/oauth/introspect), so it can neither mint nor locally
 * validate a session.
 *
 * Previously these were signed with the shared master bearer
 * (ACTIVITYPODS_TOKEN), which the sidecar also holds — letting a compromised
 * sidecar forge a session for any user.
 */

const crypto = require('crypto');

const DEV_PLACEHOLDER = 'local-dev-user-token-secret';
const USER_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

let warnedFallback = false;

/**
 * Resolve the signing secret. Fails closed in production if it is missing,
 * equal to the master bearer, or still the dev placeholder.
 */
function getUserTokenSecret(masterBearer = '') {
  const secret = process.env.USER_TOKEN_SECRET || '';
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    if (!secret || secret === masterBearer || secret === DEV_PLACEHOLDER) {
      throw new Error(
        'USER_TOKEN_SECRET must be set to a unique secret (distinct from ACTIVITYPODS_TOKEN) in production'
      );
    }
    return secret;
  }

  if (secret) return secret;

  // Non-production only: keep working without config, but say so loudly.
  if (!warnedFallback) {
    warnedFallback = true;
    console.warn(
      '[user-session-token] USER_TOKEN_SECRET is not set — falling back to the master bearer. ' +
        'This lets any holder of ACTIVITYPODS_TOKEN (including the sidecar) forge user sessions. Dev only.'
    );
  }
  return masterBearer;
}

function generateUserToken(actorUri, secret) {
  const payload = JSON.stringify({ actorUri, exp: Date.now() + USER_TOKEN_TTL_MS });
  const base64Payload = Buffer.from(payload).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(base64Payload).digest('base64url');
  return `${base64Payload}.${signature}`;
}

/**
 * @returns {{ actorUri: string, exp: number } | null}
 */
function verifyUserToken(token, secret) {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [base64Payload, signature] = parts;

    const expected = crypto.createHmac('sha256', secret).update(base64Payload).digest('base64url');
    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;

    const payload = JSON.parse(Buffer.from(base64Payload, 'base64url').toString('utf8'));
    if (!payload.actorUri || typeof payload.exp !== 'number') return null;
    if (payload.exp < Date.now()) return null;

    return { actorUri: payload.actorUri, exp: payload.exp };
  } catch {
    return null;
  }
}

module.exports = { getUserTokenSecret, generateUserToken, verifyUserToken, DEV_PLACEHOLDER };
