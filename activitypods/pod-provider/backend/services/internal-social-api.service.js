'use strict';

/**
 * Internal Social API — ActivityPods Backend
 *
 * Provides internal HTTP endpoints that your app backend calls to perform
 * social actions on behalf of users.
 *
 * Who may call (Bearer token):
 *   - The user's own token (password-login session, or Solid-OIDC) acts for that user only. A
 *     third-party OIDC app additionally needs the matching SAI access grant.
 *   - A delivery grant (see helpers/delivery-grant.js) publishes the one post it names.
 *   - The service token (ACTIVITYPODS_TOKEN) CANNOT act for a user. It only verifies passwords and
 *     reads public data (GET /actor, GET /record-cid).
 * Actions run with ctx.meta.webId = actorUri so ActivityPods enforces per-actor permissions.
 *
 *   POST /delivery-grant   (user token) Body: { actorUri: string; ref: string }
 *        → 201 { grant: string; expiresAt: string }
 *
 * Routes registered under /api/internal/social:
 *
 *   POST /outbox
 *        Body: { actorUri: string; activity: object; targetProtocol?: 'all' | 'activitypods' | 'atproto' }
 *        → 201 { activityUri: string; activity: object }
 *        Post any ActivityPub activity to an actor's outbox.
 *        Handles Create(Note), Follow, Like, Announce, Undo, etc.
 *        A public Create, Announce, Like or Undo also gets, in `cc`, the followers
 *        and/or author who should receive it (see helpers/audience.js).
 *        targetProtocol defaults to 'all' (mirrored to ATProto too, same as
 *        always). Pass 'activitypods' to suppress the ATProto mirror for
 *        this activity — see atproto.bridge's handleActivityPubPost, which
 *        reads the marker this sets. Callers that want ATProto ONLY should
 *        use POST /atproto-post instead of this route.
 *
 *   POST /atproto-post
 *        Body: { actorUri: string; content: string; createdAt?: string;
 *                tags?: {name,href}[]; attachments?: object[];
 *                canonicalRefId?: string;
 *                replyToUri?: string; replyToCid?: string }
 *        → 201 { atUri: string; did: string }
 *        Create an app.bsky.feed.post record directly, without creating any
 *        ActivityPub resource or activity. For posts (and replies, via
 *        replyToUri + replyToCid — both required together, or neither is
 *        used) targeted at ATProto only. canonicalRefId correlates this
 *        record back to an ActivityPub object URI, so a later reply to it
 *        can resolve its real CID via GET /record-cid below.
 *
 *   POST /atproto-record
 *        Body: { actorUri: string; collection: string; record: object;
 *                canonicalRefId?: string }
 *        → 201 { atUri: string; did: string }
 *        Creates an arbitrary AT record directly — the ATProto-only path
 *        for record types other than app.bsky.feed.post (likes, reposts).
 *        Callers resolve any subject strongRef's real CID themselves via
 *        GET /record-cid first; this endpoint takes the record as-is.
 *
 *   GET  /record-cid?actorUri={uri}&canonicalRefId={apObjectUri}
 *        → 200 { cid: string | null }
 *        Resolves the real AT record CID for whatever record was created
 *        against a given ActivityPub object URI. Used to build a proper
 *        reply strongRef before calling /outbox or /atproto-post — a
 *        strongRef needs the parent's real CID, not just its URI.
 *
 *   GET  /actor?actorUri={uri}
 *        → AP actor document (profile)
 *
 *   GET  /inbox?actorUri={uri}&page={n}&pageSize={n}
 *        → { items: object[], totalItems: number, nextPage: number|null }   (newest first)
 *
 *   GET  /outbox?actorUri={uri}&page={n}&pageSize={n}[&type={ActivityType}][&object={uri}]
 *        → { items: object[], totalItems: number, nextPage: number|null }   (newest first)
 *        type / object list only matching activities, e.g. the actor's Announce of one post.
 *
 *   PUT  /profile
 *        Body: { actorUri: string; displayName?: string; summary?: string }
 *        → 200 { ok: true }
 *        Update an actor's profile fields.
 *
 *   POST /auth/verify
 *        Body: { canonicalAccountId: string; password: string }
 *        → 200 { ok: true; scope: "full" | "app_password_restricted" }
 *        → 401 { ok: false; reason: "invalid_password" }
 *        → 404 { ok: false; reason: "account_not_found" }
 *        Verify a user's password. Used by your app for login.
 */

const crypto = require('crypto');
const { Errors: WebErrors } = require('moleculer-web');
const { MoleculerError } = require('moleculer').Errors;
const userSessionToken = require('../helpers/user-session-token');
const deliveryGrant = require('../helpers/delivery-grant');
const { trustedClientIds, appHasRight } = require('../helpers/app-grants');
const { readCollectionPage } = require('../helpers/collection-reader');
const { completeAudience, authorOf } = require('../helpers/audience');
const { MIME_TYPES } = require('@semapps/mime-types');

const AS_CONTEXT = 'https://www.w3.org/ns/activitystreams';
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
// Looking up an author may mean asking another server; posting must not hang on it.
const AUTHOR_LOOKUP_TIMEOUT_MS = 5000;

module.exports = {
  name: 'internal-social-api',

  dependencies: [
    'api',
    'activitypub.outbox',
    'activitypub.actor',
    'activitypub.collection',
    'auth.account',
    'atproto',
    'identitybindings',
    'oauth-introspection',
  ],

  settings: {
    auth: {
      bearerToken:
        process.env.ACTIVITYPODS_TOKEN ||
        process.env.INTERNAL_API_TOKEN ||
        process.env.SIDECAR_TOKEN ||
        '',
    },
    routePath: '/api/internal/social',
  },

  async started() {
    const bearerToken = this.settings.auth.bearerToken;

    if (!bearerToken) {
      this.logger.warn(
        '[InternalSocialApi] No internal bearer token configured; all requests will be rejected',
      );
    }

    await this.broker.call('api.addRoute', {
      route: {
        name: 'social-internal',
        path: this.settings.routePath,
        authorization: false,
        authentication: false,
        bodyParsers: { json: { strict: false, limit: '256kb' } },
        onBeforeCall: async (ctx, _route, req) => {
          const authHeader = (
            req.headers.authorization ||
            req.headers.Authorization ||
            ''
          ).trim();
          const token = this.parseBearerToken(authHeader);
          if (!token) {
            throw new WebErrors.UnAuthorizedError(
              WebErrors.ERR_INVALID_TOKEN,
              null,
              'Unauthorized',
            );
          }

          if (this.safeTokenEquals(bearerToken, token)) {
            ctx.meta.isMasterCall = true;
          } else {
            await this.authenticateCaller(ctx, token);
          }

          ctx.meta.$responseHeaders = {
            ...(ctx.meta.$responseHeaders || {}),
            'Cache-Control': 'no-store',
            Pragma: 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          };
        },
        aliases: {
          'POST /outbox':        'internal-social-api.postToOutbox',
          'POST /atproto-post':  'internal-social-api.postAtprotoOnly',
          'POST /atproto-record':'internal-social-api.postAtprotoRecord',
          'GET  /record-cid':    'internal-social-api.getRecordCid',
          'GET  /actor':       'internal-social-api.getActor',
          'GET  /inbox':       'internal-social-api.getInbox',
          'GET  /outbox':      'internal-social-api.getOutbox',
          'PUT  /profile':     'internal-social-api.updateProfile',
          'POST /auth/verify': 'internal-social-api.verifyPassword',
          'POST /delivery-grant': 'internal-social-api.issueDeliveryGrant',
        },
      },
      toBottom: false,
    });

    this.logger.info(
      '[InternalSocialApi] Routes registered under ' + this.settings.routePath,
    );
  },

  actions: {

    // =========================================================================
    // POST /outbox
    // Body: { actorUri: string; activity: object }
    // =========================================================================
    postToOutbox: {
      async handler(ctx) {
        const actorUri = this.requireString(ctx.params?.actorUri, 'actorUri');
        ctx.meta.dataset = this.getDataset(actorUri);
        const activity = ctx.params?.activity;
        const targetProtocol = ctx.params?.targetProtocol === 'activitypods' ? 'activitypods' : 'all';

        if (!activity || typeof activity !== 'object' || Array.isArray(activity)) {
          throw new MoleculerError('activity must be an object', 400, 'INVALID_INPUT');
        }
        if (ctx.meta.deliveryGrant) {
          this.requireGrant(ctx, actorUri, deliveryGrant.grantCoversActivity(ctx.meta.deliveryGrant, activity));
        } else {
          await this.requireActor(ctx, actorUri, 'apods:PostOutbox');
        }
        if (activity.actor !== undefined && activity.actor !== actorUri) {
          throw new MoleculerError('activity.actor must be the requested actor', 403, 'FORBIDDEN');
        }

        this.validateHttpUrl(actorUri, 'actorUri');

        // Resolve the actor's outbox URI
        const actor = await ctx.call('activitypub.actor.get', {
          actorUri,
          webId: 'system',
        });
        if (!actor) {
          ctx.meta.$statusCode = 404;
          return { error: 'not_found', message: `Actor not found: ${actorUri}` };
        }

        const outboxUri = actor.outbox || actor['as:outbox'] || actor['https://www.w3.org/ns/activitystreams#outbox'] || actor['http://www.w3.org/ns/activitystreams#outbox'] || `${actorUri}/outbox`;
        this.logger.info("[postToOutbox] determined outboxUri:", outboxUri);
        if (!outboxUri) {
          ctx.meta.$statusCode = 422;
          return { error: 'no_outbox', message: 'Actor has no outbox' };
        }

        // Post to outbox as the actor (not as system — this enforces actor ownership).
        //
        // targetProtocol === 'activitypods' attaches a full-URI-keyed marker
        // onto the activity so atproto.bridge (which only sees the activity
        // AFTER it round-trips through LDP persistence, via the
        // activitypub.outbox.posted event) can tell this one should not be
        // mirrored to ATProto. A plain short field name won't reliably
        // survive that JSON-LD round trip without a declared context term;
        // an absolute-IRI key does, regardless of context — see
        // atproto.bridge.handleActivityPubPost for the read side.
        // "Public" alone delivers to nobody: add followers and the author concerned.
        const addressed = await completeAudience(activity, this.audienceLookups(ctx, actorUri, actor));

        const posted = await ctx.call('activitypub.outbox.post', {
          ...addressed,
          // After the spread: the activity must not be able to choose another outbox.
          collectionUri: outboxUri,
          accept: 'application/ld+json',
          ...(targetProtocol === 'activitypods'
            ? { 'https://activitypods.org/ns#targetProtocol': 'activitypods' }
            : {}),
        }, { meta: { webId: actorUri, dataset: this.getDataset(actorUri) } });

        ctx.meta.$statusCode = 201;
        return {
          activityUri: posted?.id || posted?.['@id'] || null,
          activity: posted,
        };
      },
    },

    // =========================================================================
    // POST /atproto-post
    // Body: { actorUri: string; content: string; createdAt?: string;
    //         tags?: {name,href}[]; attachments?: object[] }
    // Creates an app.bsky.feed.post record directly — no ActivityPub
    // resource or activity is created at all. This is the correct handler
    // for posts targeted at ATProto only; previously PostSyncWorker just
    // silently dropped these instead of calling anything.
    // =========================================================================
    postAtprotoOnly: {
      async handler(ctx) {
        const actorUri = this.requireString(ctx.params?.actorUri, 'actorUri');
        ctx.meta.dataset = this.getDataset(actorUri);

        if (ctx.meta.deliveryGrant) {
          const coversPost = ctx.params?.canonicalRefId === ctx.meta.deliveryGrant.ref && !ctx.params?.replyToUri;
          this.requireGrant(ctx, actorUri, coversPost);
        } else {
          await this.requireActor(ctx, actorUri, 'apods:PostOutbox');
        }

        this.validateHttpUrl(actorUri, 'actorUri');

        const content = typeof ctx.params?.content === 'string' ? ctx.params.content : '';
        if (!content.trim()) {
          throw new MoleculerError('content is required', 400, 'INVALID_INPUT');
        }

        const binding = await ctx.call('identitybindings.getByCanonicalAccountId', {
          canonicalAccountId: actorUri,
        });
        if (!binding || !binding.atprotoDid) {
          ctx.meta.$statusCode = 422;
          return { error: 'no_atproto_identity', message: `Actor has no linked ATProto DID: ${actorUri}` };
        }

        const tags = Array.isArray(ctx.params?.tags) ? ctx.params.tags : undefined;
        const attachment = Array.isArray(ctx.params?.attachments) && ctx.params.attachments.length > 0
          ? ctx.params.attachments
          : undefined;
        const replyToUri = typeof ctx.params?.replyToUri === 'string' && ctx.params.replyToUri.trim()
          ? ctx.params.replyToUri.trim()
          : undefined;
        // The caller (fedify-sidecar's /at/reply) resolves this via
        // GET /record-cid below before calling here — a reply strongRef
        // needs the parent's real record CID, not just its URI. If the
        // caller couldn't resolve one (e.g. the parent was never mirrored
        // to AT), replyToCid is absent and the reply field is omitted
        // entirely rather than shipped with a fake CID.
        const replyToCid = typeof ctx.params?.replyToCid === 'string' && ctx.params.replyToCid.trim()
          ? ctx.params.replyToCid.trim()
          : undefined;

        // Same record shape atproto.bridge's convertActivityPubToAtproto
        // builds for a Create(Note) — kept consistent so both entry points
        // produce interchangeable app.bsky.feed.post records.
        const record = {
          $type: 'app.bsky.feed.post',
          text: content,
          createdAt: typeof ctx.params?.createdAt === 'string' ? ctx.params.createdAt : new Date().toISOString(),
          ...(attachment && { attachment }),
          ...(tags && tags.length > 0 && { tag: tags }),
          ...(replyToUri && replyToCid && {
            reply: {
              root: { uri: replyToUri, cid: replyToCid },
              parent: { uri: replyToUri, cid: replyToCid }
            }
          }),
        };

        const created = await ctx.call('atproto.createRecord', {
          did: binding.atprotoDid,
          canonicalAccountId: actorUri,
          collection: 'app.bsky.feed.post',
          canonicalRefId: ctx.params?.canonicalRefId,
          record,
        });

        ctx.meta.$statusCode = 201;
        return {
          atUri: created?.uri || null,
          did: binding.atprotoDid,
          record: created,
        };
      },
    },

    // =========================================================================
    // POST /atproto-record
    // Body: { actorUri: string; collection: string; record: object;
    //         canonicalRefId?: string }
    // → 201 { atUri: string; did: string }
    // Creates an arbitrary AT record directly (no ActivityPub resource or
    // activity) — the ATProto-only counterpart for record types other than
    // app.bsky.feed.post, e.g. app.bsky.feed.like / app.bsky.feed.repost.
    // postAtprotoOnly stays post-specific (it builds the record shape
    // itself, including replies); this one takes an already-built record
    // as-is, since a like/repost's shape is trivial and callers already
    // have to resolve the subject's real CID themselves beforehand (see
    // GET /record-cid) — there's nothing this endpoint needs to compute.
    // =========================================================================
    postAtprotoRecord: {
      async handler(ctx) {
        const actorUri = this.requireString(ctx.params?.actorUri, 'actorUri');
        ctx.meta.dataset = this.getDataset(actorUri);

        await this.requireActor(ctx, actorUri, 'apods:PostOutbox');

        this.validateHttpUrl(actorUri, 'actorUri');

        const collection = this.requireString(ctx.params?.collection, 'collection');
        const record = ctx.params?.record;
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          throw new MoleculerError('record must be an object', 400, 'INVALID_INPUT');
        }

        const binding = await ctx.call('identitybindings.getByCanonicalAccountId', {
          canonicalAccountId: actorUri,
        });
        if (!binding || !binding.atprotoDid) {
          ctx.meta.$statusCode = 422;
          return { error: 'no_atproto_identity', message: `Actor has no linked ATProto DID: ${actorUri}` };
        }

        const created = await ctx.call('atproto.createRecord', {
          did: binding.atprotoDid,
          canonicalAccountId: actorUri,
          collection,
          canonicalRefId: ctx.params?.canonicalRefId,
          record,
        });

        ctx.meta.$statusCode = 201;
        return {
          atUri: created?.uri || null,
          did: binding.atprotoDid,
          record: created,
        };
      },
    },

    // =========================================================================
    // GET /record-cid?actorUri={uri}&canonicalRefId={apObjectUri}
    // Resolves the real AT record CID for whatever record was created
    // against the given ActivityPub object URI (see atproto.createRecord's
    // canonicalRefId param). Used by fedify-sidecar's /at/reply to build a
    // real strongRef {uri, cid} instead of a placeholder CID when replying.
    // Returns { cid: null } — not an error — when actorUri has no linked
    // DID, or no AT record was ever created for that URI (e.g. it's
    // AP-only); callers should treat that as "post as standalone on AT",
    // not retry.
    // =========================================================================
    getRecordCid: {
      async handler(ctx) {
        if (ctx.meta.deliveryGrant) {
          throw new MoleculerError('A delivery grant cannot read records', 403, 'FORBIDDEN');
        }
        const actorUri = this.requireString(
          ctx.params?.actorUri ?? ctx.meta.queryString?.actorUri,
          'actorUri',
        );
        const canonicalRefId = this.requireString(
          ctx.params?.canonicalRefId ?? ctx.meta.queryString?.canonicalRefId,
          'canonicalRefId',
        );

        this.validateHttpUrl(actorUri, 'actorUri');

        const binding = await ctx.call('identitybindings.getByCanonicalAccountId', {
          canonicalAccountId: actorUri,
        });
        if (!binding || !binding.atprotoDid) {
          ctx.meta.$statusCode = 200;
          return { cid: null };
        }

        const { cid } = await ctx.call('atproto.getRecordCidByCanonicalRefId', {
          did: binding.atprotoDid,
          canonicalRefId,
        });

        ctx.meta.$statusCode = 200;
        return { cid: cid || null };
      },
    },

    // =========================================================================
    // GET /actor?actorUri={uri}
    // =========================================================================
    getActor: {
      async handler(ctx) {
        const actorUri = this.requireString(
          ctx.params?.actorUri ?? ctx.meta.queryString?.actorUri,
          'actorUri',
        );
        ctx.meta.dataset = this.getDataset(actorUri);

        if (!ctx.meta.isMasterCall && ctx.meta.authenticatedActorUri !== actorUri) {
          throw new MoleculerError('Forbidden: Token does not match requested actor', 403, 'FORBIDDEN');
        }

        this.validateHttpUrl(actorUri, 'actorUri');

        const actor = await ctx.call('activitypub.actor.get', {
          actorUri,
          webId: 'system',
        });

        if (!actor) {
          ctx.meta.$statusCode = 404;
          return { error: 'not_found', message: `Actor not found: ${actorUri}` };
        }

        ctx.meta.$statusCode = 200;
        return actor;
      },
    },

    // =========================================================================
    // GET /inbox?actorUri={uri}&page={n}&pageSize={n}
    // =========================================================================
    getInbox: {
      async handler(ctx) {
        const actorUri = this.requireString(
          ctx.params?.actorUri ?? ctx.meta.queryString?.actorUri,
          'actorUri',
        );
        ctx.meta.dataset = this.getDataset(actorUri);

        await this.requireActor(ctx, actorUri, 'apods:ReadInbox');

        this.validateHttpUrl(actorUri, 'actorUri');

        const page = Math.max(1, parseInt(ctx.params?.page ?? ctx.meta.queryString?.page ?? '1', 10) || 1);
        const pageSize = Math.min(
          MAX_PAGE_SIZE,
          Math.max(1, parseInt(ctx.params?.pageSize ?? ctx.meta.queryString?.pageSize ?? String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE),
        );

        const actor = await ctx.call('activitypub.actor.get', { actorUri, webId: 'system' });
        if (!actor) {
          ctx.meta.$statusCode = 404;
          return { error: 'not_found', message: `Actor not found: ${actorUri}` };
        }

        const inboxUri = actor.inbox || actor['as:inbox'];
        if (!inboxUri) {
          ctx.meta.$statusCode = 200;
          return { items: [], totalItems: 0, nextPage: null };
        }

        ctx.meta.$statusCode = 200;
        return readCollectionPage(ctx, { collectionUri: inboxUri, page, pageSize, webId: actorUri });
      },
    },

    // =========================================================================
    // GET /outbox?actorUri={uri}&page={n}&pageSize={n}
    // =========================================================================
    getOutbox: {
      async handler(ctx) {
        const actorUri = this.requireString(
          ctx.params?.actorUri ?? ctx.meta.queryString?.actorUri,
          'actorUri',
        );
        ctx.meta.dataset = this.getDataset(actorUri);

        await this.requireActor(ctx, actorUri, 'apods:ReadOutbox');

        this.validateHttpUrl(actorUri, 'actorUri');

        const page = Math.max(1, parseInt(ctx.params?.page ?? ctx.meta.queryString?.page ?? '1', 10) || 1);
        const pageSize = Math.min(
          MAX_PAGE_SIZE,
          Math.max(1, parseInt(ctx.params?.pageSize ?? ctx.meta.queryString?.pageSize ?? String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE),
        );

        const actor = await ctx.call('activitypub.actor.get', { actorUri, webId: 'system' });
        if (!actor) {
          ctx.meta.$statusCode = 404;
          return { error: 'not_found', message: `Actor not found: ${actorUri}` };
        }

        const outboxUri = actor.outbox || actor['as:outbox'];
        if (!outboxUri) {
          ctx.meta.$statusCode = 200;
          return { items: [], totalItems: 0, nextPage: null };
        }

        // Outbox is publicly readable — use system to bypass WAC
        ctx.meta.$statusCode = 200;
        return readCollectionPage(ctx, {
          collectionUri: outboxUri,
          page,
          pageSize,
          webId: 'system',
          activityType: ctx.params?.type ?? ctx.meta.queryString?.type,
          objectUri: ctx.params?.object ?? ctx.meta.queryString?.object,
        });
      },
    },

    // =========================================================================
    // PUT /profile
    // Body: { actorUri: string; displayName?: string; summary?: string }
    // =========================================================================
    updateProfile: {
      async handler(ctx) {
        const actorUri = this.requireString(ctx.params?.actorUri, 'actorUri');
        ctx.meta.dataset = this.getDataset(actorUri);

        await this.requireActor(ctx, actorUri, 'apods:UpdateWebId');

        this.validateHttpUrl(actorUri, 'actorUri');

        const displayName = typeof ctx.params?.displayName === 'string'
          ? ctx.params.displayName.trim().slice(0, 128)
          : undefined;
        const summary = typeof ctx.params?.summary === 'string'
          ? ctx.params.summary.trim().slice(0, 512)
          : undefined;

        if (displayName === undefined && summary === undefined) {
          throw new MoleculerError(
            'At least one of displayName or summary is required',
            400,
            'INVALID_INPUT',
          );
        }

        // Fetch current actor document
        const actor = await ctx.call('activitypub.actor.get', { actorUri, webId: 'system' });
        if (!actor) {
          ctx.meta.$statusCode = 404;
          return { error: 'not_found', message: `Actor not found: ${actorUri}` };
        }

        // Build the updated actor document
        const updated = { ...actor };
        if (displayName !== undefined) {
          updated.name = displayName;
        }
        if (summary !== undefined) {
          updated.summary = summary;
        }

        // Persist via ldp.resource.put as the actor (enforces WAC ownership)
        await ctx.call('ldp.resource.put', {
          resourceUri: actorUri,
          resource: updated,
          contentType: 'application/ld+json',
          webId: actorUri,
        });

        ctx.meta.$statusCode = 200;
        return { ok: true };
      },
    },

    // =========================================================================
    // POST /auth/verify
    // Body: { canonicalAccountId: string; password: string }
    // =========================================================================
    // =========================================================================
    // POST /delivery-grant
    // Body: { actorUri: string; ref: string }  → 201 { grant, expiresAt }
    // =========================================================================
    issueDeliveryGrant: {
      async handler(ctx) {
        const actorUri = this.requireString(ctx.params?.actorUri, 'actorUri');
        const ref = this.requireString(ctx.params?.ref, 'ref');
        // Needs the user's own token: a grant cannot be used to mint further grants.
        await this.requireActor(ctx, actorUri, 'apods:PostOutbox');
        if (!deliveryGrant.isOwnPostUri(actorUri, ref)) {
          throw new MoleculerError('ref must be a post of the requested actor', 400, 'INVALID_INPUT');
        }
        const { grant, exp } = deliveryGrant.issueDeliveryGrant({ actorUri, ref }, this.userTokenSecret());
        ctx.meta.$statusCode = 201;
        return { grant, expiresAt: new Date(exp).toISOString() };
      },
    },

    verifyPassword: {
      async handler(ctx) {
        if (!ctx.meta.isMasterCall) {
          throw new MoleculerError('Forbidden: Requires master token authentication', 403, 'FORBIDDEN');
        }

        const canonicalAccountId = this.requireString(
          ctx.params?.canonicalAccountId,
          'canonicalAccountId',
        );
        const password = typeof ctx.params?.password === 'string' ? ctx.params.password : '';

        if (!password) {
          throw new MoleculerError('password is required', 400, 'INVALID_INPUT');
        }

        // Look up the account by webId to get the username
        let account;
        try {
          account = await ctx.call('auth.account.findByWebId', { webId: canonicalAccountId });
          console.log("[VerifyPassword] found account by webId:", canonicalAccountId, "account:", account);
        } catch (e) {
          console.error("[VerifyPassword] findByWebId failed:", e);
          account = null;
        }

        if (!account) {
          this.dummyPasswordCheck(password);
          ctx.meta.$statusCode = 401;
          console.warn("[VerifyPassword] account not found for webId:", canonicalAccountId);
          return { ok: false, reason: 'invalid_credentials' };
        }

        // auth.account.verify returns the account on success, throws on failure
        try {
          console.log("[VerifyPassword] calling auth.account.verify for username:", account.username, "password length:", password.length);
          await ctx.call('auth.account.verify', {
            username: account.username,
            password,
          });
          console.log("[VerifyPassword] auth.account.verify succeeded");
        } catch (err) {
          console.error("[VerifyPassword] auth.account.verify failed:", err);
          ctx.meta.$statusCode = 401;
          return { ok: false, reason: 'invalid_credentials' };
        }

        const token = this.generateUserToken(canonicalAccountId);

        ctx.meta.$statusCode = 200;
        return { ok: true, scope: 'full', token };
      },
    },
  },

  methods: {
    /** What completeAudience (helpers/audience.js) needs to know, read as the posting actor. */
    audienceLookups(ctx, actorUri, actor) {
      return {
        actorUri,
        followersUri: actor.followers,
        findAuthor: async objectUri => {
          // at:// subjects exist only on ATProto: there is nobody to deliver to.
          if (!/^https?:\/\//.test(objectUri)) return undefined;
          try {
            const object = await ctx.call(
              'ldp.resource.get',
              { resourceUri: objectUri, accept: MIME_TYPES.JSON, webId: actorUri },
              { timeout: AUTHOR_LOOKUP_TIMEOUT_MS },
            );
            const author = authorOf(object, objectUri);
            if (!author) this.logger.warn(`[InternalSocialApi] No usable author on ${objectUri}; not delivered to them`);
            return author;
          } catch (error) {
            this.logger.warn(`[InternalSocialApi] Cannot read ${objectUri}; its author is not delivered to: ${error.message}`);
            return undefined;
          }
        },
        findOwnActivity: async activityUri => {
          if (!activityUri.startsWith(`${actorUri}/`)) return undefined;
          try {
            const original = await ctx.call('activitypub.activity.get', { resourceUri: activityUri, webId: actorUri });
            return original.actor === actorUri ? original : undefined;
          } catch (error) {
            this.logger.warn(`[InternalSocialApi] Cannot read ${activityUri} being undone: ${error.message}`);
            return undefined;
          }
        },
      };
    },

    // -------------------------------------------------------------------------
    // Auth helpers
    // -------------------------------------------------------------------------

    // Session tokens are signed with USER_TOKEN_SECRET (ActivityPods-only), NOT the
    // master bearer the sidecar also holds — see helpers/user-session-token.js.
    generateUserToken(actorUri) {
      const secret = userSessionToken.getUserTokenSecret(this.settings.auth.bearerToken);
      return userSessionToken.generateUserToken(actorUri, secret);
    },

    userTokenSecret() {
      return userSessionToken.getUserTokenSecret(this.settings.auth.bearerToken);
    },

    /** Identify a caller that is not the service itself; throws if the token is not accepted. */
    async authenticateCaller(ctx, token) {
      const unauthorized = () =>
        new WebErrors.UnAuthorizedError(WebErrors.ERR_INVALID_TOKEN, null, 'Unauthorized');
      ctx.meta.isMasterCall = false;

      if (deliveryGrant.isDeliveryGrant(token)) {
        const grant = deliveryGrant.verifyDeliveryGrant(token, this.userTokenSecret());
        if (!grant) throw unauthorized();
        ctx.meta.deliveryGrant = grant;
        return;
      }

      // Same validation the sidecar relies on: password sessions and this provider's Solid-OIDC tokens.
      const result = await ctx.call('oauth-introspection.introspect', { token });
      if (!result.active) throw unauthorized();
      if (result.token_type === 'oidc') {
        if (!result.client_id) throw unauthorized();
        ctx.meta.appClientId = result.client_id;
      }
      ctx.meta.authenticatedActorUri = result.canonical_account_id;
    },

    /** The caller must be this user, and an app acting for them must hold `right`. */
    async requireActor(ctx, actorUri, right) {
      if (ctx.meta.isMasterCall) {
        throw new MoleculerError(
          "The service token cannot act for a user; send the user's own token",
          403,
          'FORBIDDEN',
        );
      }
      if (!ctx.meta.authenticatedActorUri || ctx.meta.authenticatedActorUri !== actorUri) {
        throw new MoleculerError('Forbidden: Token does not match requested actor', 403, 'FORBIDDEN');
      }
      const app = ctx.meta.appClientId;
      if (app && !trustedClientIds().includes(app) && !(await appHasRight(ctx, app, actorUri, right))) {
        throw new MoleculerError(`This app has not been granted ${right}`, 403, 'FORBIDDEN');
      }
    },

    requireGrant(ctx, actorUri, coversRequest) {
      if (ctx.meta.deliveryGrant.actorUri !== actorUri || !coversRequest) {
        throw new MoleculerError('The delivery grant does not cover this request', 403, 'FORBIDDEN');
      }
    },

    parseBearerToken(authHeader) {
      if (!authHeader || typeof authHeader !== 'string') return null;
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      return match ? match[1] : null;
    },

    safeTokenEquals(expected, provided) {
      if (!expected || !provided) return false;
      const exp = Buffer.from(String(expected), 'utf8');
      const got = Buffer.from(String(provided), 'utf8');
      const maxLen = Math.max(exp.length, got.length);
      const expPadded = Buffer.alloc(maxLen, 0);
      const gotPadded = Buffer.alloc(maxLen, 0);
      exp.copy(expPadded);
      got.copy(gotPadded);
      return exp.length === got.length && crypto.timingSafeEqual(expPadded, gotPadded);
    },

    // Constant-time dummy check to prevent timing-based account enumeration
    dummyPasswordCheck(password) {
      const dummy = Buffer.from('dummy-password-for-timing-safety', 'utf8');
      const actual = Buffer.from(String(password), 'utf8');
      const maxLen = Math.max(dummy.length, actual.length);
      const a = Buffer.alloc(maxLen, 0);
      const b = Buffer.alloc(maxLen, 0);
      dummy.copy(a);
      actual.copy(b);
      crypto.timingSafeEqual(a, b);
    },

    // -------------------------------------------------------------------------
    // Input validation helpers
    // -------------------------------------------------------------------------

    requireString(value, fieldName) {
      const str = typeof value === 'string' ? value.trim() : '';
      if (!str) {
        throw new MoleculerError(`${fieldName} is required`, 400, 'INVALID_INPUT');
      }
      return str;
    },

    validateHttpUrl(value, fieldName) {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('invalid protocol');
        }
        if (parsed.username || parsed.password) {
          throw new Error('credentials not allowed');
        }
      } catch {
        throw new MoleculerError(
          `${fieldName} must be a valid http(s) URL`,
          400,
          'INVALID_INPUT',
        );
      }
    },

    // -------------------------------------------------------------------------
    // ActivityPods helpers
    // -------------------------------------------------------------------------

    // Derive the Moleculer dataset name from an actor URI.
    // In pod-provider mode, the dataset is the username segment of the URI.
    // e.g. https://pod.example/alice → "alice"
    getDataset(actorUri) {
      try {
        const pathname = new URL(actorUri).pathname;
        // Strip leading slash and take the first path segment
        return pathname.replace(/^\//, '').split('/')[0] || undefined;
      } catch {
        return undefined;
      }
    },

  },
};
