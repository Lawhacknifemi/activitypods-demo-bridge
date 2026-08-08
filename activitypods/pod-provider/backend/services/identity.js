// BUGFIX: this file used to be a full standalone duplicate of
// helpers/atproto/identity.service.js — same service name (atproto.identity),
// same action names, but its OWN independent (and, until this session, fake)
// createDid implementation. Because this file lives directly under services/
// and matches the moleculer-runner glob, it was the copy that actually
// registered and ran; helpers/atproto/identity.service.js was silently dead
// code, edited but never loaded. Consolidated into a single mixin wrapper,
// matching the established pattern used for the sibling atproto/bridge
// services (see services/core/atproto.js, services/core/bridge.js).
const IdentityService = require('../helpers/atproto/identity.service');

module.exports = {
  mixins: [IdentityService]
};
