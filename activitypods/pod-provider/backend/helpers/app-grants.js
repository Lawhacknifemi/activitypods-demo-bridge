'use strict';

/** OIDC clients the operator treats as first-party (same list the consent gate uses). */
const trustedClientIds = () =>
  (process.env.OIDC_TRUSTED_CLIENT_IDS || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);

/** Whether the user's app registration (SAI access grant) gives `appUri` the special right `right`. */
async function appHasRight(ctx, appUri, userWebId, right) {
  const account = await ctx.call('auth.account.findByWebId', { webId: userWebId });
  const grants = await ctx.call(
    'access-grants.getForApp',
    { appUri, podOwner: userWebId },
    { meta: { dataset: account?.username } }
  );
  return (grants || []).some(grant => [].concat(grant['apods:hasSpecialRights'] || []).includes(right));
}

module.exports = { trustedClientIds, appHasRight };
