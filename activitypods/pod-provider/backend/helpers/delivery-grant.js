'use strict';

/**
 * Delivery grants: permission to publish ONE post for ONE user, later.
 *
 * The sidecar accepts a post, answers the app immediately and syncs it in the background, when the
 * user's request (and token) are gone. While it still holds the user's token it asks ActivityPods for
 * a grant naming that actor and that post, and the background worker presents the grant instead.
 * A grant cannot read anything, act for anyone else, or create any other post.
 *
 * Format: "dg1.<base64url payload>.<hmac>". Signed with a key derived from USER_TOKEN_SECRET, which
 * only ActivityPods holds, and distinct from the session-token key so neither passes as the other.
 */

const crypto = require('crypto');

const PREFIX = 'dg1';
const GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const sign = (payload, secret) => {
  const key = crypto.createHmac('sha256', secret).update('delivery-grant').digest();
  return crypto.createHmac('sha256', key).update(payload).digest('base64url');
};

const isDeliveryGrant = token => typeof token === 'string' && token.startsWith(`${PREFIX}.`);

function issueDeliveryGrant({ actorUri, ref }, secret, now = Date.now()) {
  if (!secret) throw new Error('A signing secret is required');
  const exp = now + GRANT_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ actorUri, ref, exp })).toString('base64url');
  return { grant: `${PREFIX}.${payload}.${sign(payload, secret)}`, exp };
}

/** @returns {{ actorUri: string, ref: string, exp: number } | null} */
function verifyDeliveryGrant(token, secret, now = Date.now()) {
  if (!secret || !isDeliveryGrant(token)) return null;
  const [, payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(payload, secret));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof grant.actorUri !== 'string' || typeof grant.ref !== 'string' || !(grant.exp > now)) return null;
    return grant;
  } catch {
    return null;
  }
}

/** A post URI an actor may be granted: it lives under that actor's own path, e.g. /alice/data/note/<id>. */
function isOwnPostUri(actorUri, ref) {
  try {
    const actor = new URL(actorUri);
    const post = new URL(ref);
    const owner = actor.pathname.replace(/\/+$/, '');
    return owner.length > 1 && !post.hash && !post.search && post.pathname.startsWith(`${owner}/data/`);
  } catch {
    return false;
  }
}

const absentOr = (value, expected) => value === undefined || value === expected;

/** Whether `activity` is exactly the post the grant was issued for. */
function grantCoversActivity(grant, activity) {
  const object = activity?.object;
  if (activity?.type !== 'Create' || !object || typeof object !== 'object' || Array.isArray(object)) return false;
  const ids = [object.id, object['@id']].filter(id => id !== undefined);
  return (
    ids.length > 0 &&
    ids.every(id => id === grant.ref) &&
    absentOr(activity.actor, grant.actorUri) &&
    absentOr(object.attributedTo, grant.actorUri)
  );
}

module.exports = {
  GRANT_TTL_MS,
  isDeliveryGrant,
  issueDeliveryGrant,
  verifyDeliveryGrant,
  isOwnPostUri,
  grantCoversActivity
};
