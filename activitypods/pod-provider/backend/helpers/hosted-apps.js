'use strict';

/**
 * Provider-hosted SAI "Application" documents for self-registered OIDC clients.
 *
 * Solid Application Interoperability (SAI) identifies an app by the URI of an
 * `interop:Application` resource that the pod provider *fetches over the network* when a user
 * registers the app (see sai/auth-agent.js registerApp). Normally the app developer must run a
 * backend that publishes that resource. A native/mobile client that registers itself dynamically
 * (POST /.oidc/auth/reg) has no server, so the provider publishes the document on its behalf —
 * rendered on demand from the registered OIDC client's metadata, so there is no second store to
 * keep in sync and deleting the client makes the document disappear.
 *
 * Self-registered apps are unverified by definition, so they may only request a restricted set of
 * special rights (no WebID updates, no WAC group management).
 */

const urlJoin = require('url-join');

const HOSTED_APPS_PATH = 'hosted-apps';

// Special rights a self-registered (unverified) app is allowed to request.
const SELF_REGISTRATION_ALLOWED_RIGHTS = [
  'apods:ReadInbox',
  'apods:ReadOutbox',
  'apods:PostOutbox',
  'apods:SendNotification'
];

const NECESSITIES = ['required', 'optional'];

// Same two-part context every provider-created resource uses. Both are needed: ActivityStreams
// defines the `id`/`type` keywords-aliases, the provider context defines the interop:/apods:/oidc:
// prefixes. With only the second, `id` and `type` are dropped and the document yields no triples
// (ldp.remote.store then caches nothing and applications.attach fails).
const buildContext = baseUrl => ['https://www.w3.org/ns/activitystreams', urlJoin(baseUrl, '.well-known/context.jsonld')];

/** `http://host/hosted-apps/<id>` — the URI that doubles as the OIDC client_id and the SAI app URI. */
function buildAppUri(baseUrl, id) {
  return urlJoin(baseUrl, HOSTED_APPS_PATH, id);
}

/** Extract the opaque id from a hosted app URI, or null if it isn't one of ours. */
function parseAppId(baseUrl, appUri) {
  const prefix = urlJoin(baseUrl, HOSTED_APPS_PATH) + '/';
  if (typeof appUri !== 'string' || !appUri.startsWith(prefix)) return null;
  const id = appUri.slice(prefix.length);
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}

function buildGroupUri(appUri, necessity) {
  return urlJoin(appUri, 'access-needs', necessity);
}

function rightsFor(clientMetadata, necessity) {
  const key = necessity === 'required' ? 'requested_rights' : 'optional_rights';
  return Array.isArray(clientMetadata[key]) ? clientMetadata[key] : [];
}

/**
 * Validate the self-registration extension metadata. Returns an error message or null.
 */
function validateRightsMetadata(key, value) {
  if (!Array.isArray(value)) return `${key} must be an array of special rights`;
  const unknown = value.filter(r => !SELF_REGISTRATION_ALLOWED_RIGHTS.includes(r));
  if (unknown.length > 0) {
    return `${key} contains rights a self-registered app may not request: ${unknown.join(', ')} (allowed: ${SELF_REGISTRATION_ALLOWED_RIGHTS.join(', ')})`;
  }
  return null;
}

/**
 * Render the interop:Application document. Keys are the prefixed forms the provider's SAI code
 * reads (`interop:hasAccessNeedGroup`, ...), with the pod provider's own JSON-LD context.
 */
function buildApplicationDocument({ baseUrl, appUri, client }) {
  const groups = NECESSITIES.filter(n => rightsFor(client, n).length > 0).map(n => buildGroupUri(appUri, n));

  return {
    '@context': buildContext(baseUrl),
    id: appUri,
    type: ['Application', 'interop:Application'],
    name: client.client_name,
    'interop:applicationName': client.client_name,
    'interop:applicationDescription': client.client_name,
    ...(client.logo_uri && { 'interop:applicationThumbnail': client.logo_uri }),
    // The app's own redirect, used by the authorize page once registration is accepted.
    ...(client.redirect_uris?.[0] && { 'interop:hasAuthorizationCallbackEndpoint': client.redirect_uris[0] }),
    'interop:hasAccessNeedGroup': groups,
    // Not verified by anyone: the authorize screen uses the TrustedApp list for the verified badge.
    'apods:selfRegistered': true,
    'oidc:client_name': client.client_name,
    'oidc:redirect_uris': client.redirect_uris,
    ...(client.client_uri && { 'oidc:client_uri': client.client_uri }),
    ...(client.tos_uri && { 'oidc:tos_uri': client.tos_uri }),
    ...(client.logo_uri && { 'oidc:logo_uri': client.logo_uri })
  };
}

/**
 * Render one interop:AccessNeedGroup. Self-registered apps only ever ask for special rights, so
 * `interop:hasAccessNeed` is empty (no shape-tree data access).
 */
function buildAccessNeedGroupDocument({ baseUrl, appUri, necessity, client }) {
  return {
    '@context': buildContext(baseUrl),
    id: buildGroupUri(appUri, necessity),
    type: 'interop:AccessNeedGroup',
    'interop:accessNecessity': necessity === 'required' ? 'interop:AccessRequired' : 'interop:AccessOptional',
    'interop:accessScenario': 'interop:PersonalAccess',
    'interop:authenticatedAs': 'interop:SocialAgent',
    'interop:hasAccessNeed': [],
    'apods:hasSpecialRights': rightsFor(client, necessity)
  };
}

module.exports = {
  HOSTED_APPS_PATH,
  SELF_REGISTRATION_ALLOWED_RIGHTS,
  NECESSITIES,
  buildAppUri,
  parseAppId,
  buildGroupUri,
  validateRightsMetadata,
  buildApplicationDocument,
  buildAccessNeedGroupDocument
};
