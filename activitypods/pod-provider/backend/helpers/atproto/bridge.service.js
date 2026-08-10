const { cleanObject } = require('../../helpers/atproto/atproto-utils');

/**
 * Bridge service for cross-protocol synchronization between ActivityPub and atproto
 * This service listens to events from both protocols and automatically syncs content
 */
const BridgeService = {
  name: 'atproto.bridge',
  dependencies: ['identitybindings'],
  settings: {
    baseUri: null,
    // Mapping between ActivityPub actors and atproto DIDs
    actorToDidMapping: new Map(),
    // Enable/disable bridge functionality
    enabled: true
  },

  async started() {
    this.logger.info('Atproto Bridge service started');
  },

  events: {
    'activitypub.outbox.posted': {
      handler(payload) {
        return this.handleActivityPubPost(payload);
      }
    },
    'atproto.record.created': {
      handler(payload) {
        return this.handleAtprotoRecord(payload);
      }
    }
  },

  actions: {
    /**
     * Register a mapping between an ActivityPub actor and an atproto DID
     */
    async registerMapping(ctx) {
      const { actorUri, did } = ctx.params;
      
      if (!actorUri || !did) {
        throw new Error('Missing required parameters: actorUri, did');
      }
      
      this.settings.actorToDidMapping.set(actorUri, did);
      this.logger.info(`Registered mapping: ${actorUri} -> ${did}`);
      
      return { success: true, message: 'Mapping registered successfully' };
    },

    /**
     * Get the DID for an ActivityPub actor.
     *
     * identitybindings is the durable source of truth (survives restarts);
     * the in-memory actorToDidMapping is kept only as a hot-path cache for
     * accounts registered earlier in this same process lifetime.
     */
    async getDidForActor(ctx) {
      const { actorUri } = ctx.params;

      try {
        const binding = await ctx.call('identitybindings.getByCanonicalAccountId', {
          canonicalAccountId: actorUri
        });
        if (binding && binding.atprotoDid) {
          this.settings.actorToDidMapping.set(actorUri, binding.atprotoDid);
          return binding.atprotoDid;
        }
      } catch (error) {
        this.logger.warn(`Bridge: identitybindings lookup failed for ${actorUri}:`, error.message);
      }

      return this.settings.actorToDidMapping.get(actorUri);
    },

    /**
     * Get the ActivityPub actor for a DID (see getDidForActor for the
     * durable-store-first, in-memory-cache-fallback rationale).
     */
    async getActorForDid(ctx) {
      const { did } = ctx.params;

      try {
        const binding = await ctx.call('identitybindings.getByDid', { did });
        if (binding && (binding.canonicalAccountId || binding.webId)) {
          const actorUri = binding.canonicalAccountId || binding.webId;
          this.settings.actorToDidMapping.set(actorUri, did);
          return actorUri;
        }
      } catch (error) {
        this.logger.warn(`Bridge: identitybindings lookup failed for ${did}:`, error.message);
      }

      for (const [actorUri, mappedDid] of this.settings.actorToDidMapping.entries()) {
        if (mappedDid === did) {
          return actorUri;
        }
      }
      return null;
    },

    /**
     * Convert ActivityPub Note or Like to atproto format
     */
    async convertActivityPubToAtproto(ctx) {
      const { activity } = ctx.params;
      if (!activity) return null;
      
      const actorUri = activity.actor;
      const did = await this.broker.call('atproto.bridge.getDidForActor', { actorUri });
      if (!did) {
        this.logger.warn(`No DID mapping found for actor: ${actorUri}`);
        return null;
      }

      // 1. Handle Like activity
      if (activity.type === 'Like') {
        const targetUri = typeof activity.object === 'string' ? activity.object : activity.object?.id;
        if (!targetUri) return null;

        // Same strongRef requirement as a reply's parent — subject.cid
        // has to be the liked post's real record CID, not a placeholder.
        // If the liked post has no AT record (e.g. it's AP-only), there's
        // nothing valid to reference: skip the mirror entirely rather
        // than create a like record pointing at a CID that resolves to
        // nothing.
        const subjectCid = await this.resolveRecordCidForApUri(targetUri);
        if (!subjectCid) {
          this.logger.warn(`Bridge: no AT-side record found for liked post ${targetUri} — skipping ATProto mirror`);
          return null;
        }

        return {
          did,
          canonicalAccountId: actorUri,
          collection: 'app.bsky.feed.like',
          record: {
            $type: 'app.bsky.feed.like',
            subject: {
              uri: targetUri,
              cid: subjectCid
            },
            createdAt: activity.published || new Date().toISOString()
          },
          rkey: this.generateRkeyFromActivity(activity)
        };
      }

      // 2. Handle Create Note / Reply
      if (activity.type === 'Create' && activity.object && activity.object.type === 'Note') {
        const note = activity.object;

        // A reply strongRef needs the parent's real record CID, not just
        // its URI — resolveRecordCidForApUri looks that up via the
        // canonicalRefId correlation createRecord now stores. If nothing
        // resolves (parent was never mirrored to AT, e.g. it's AP-only),
        // the reply field is omitted entirely rather than shipped with a
        // fake CID — a strongRef with a CID that doesn't resolve to
        // anything is a spec violation, not a harmless placeholder.
        const replyCid = note.inReplyTo ? await this.resolveRecordCidForApUri(note.inReplyTo) : null;
        if (note.inReplyTo && !replyCid) {
          this.logger.warn(`Bridge: no AT-side record found for reply parent ${note.inReplyTo} — posting as standalone on ATProto`);
        }

        const atprotoPost = {
          $type: 'app.bsky.feed.post',
          text: note.content || '',
          createdAt: note.published || activity.published || new Date().toISOString(),
          ...(note.attachment && { attachment: note.attachment }),
          ...(note.tag && { tag: note.tag }),
          ...(note.inReplyTo && replyCid && {
            reply: {
              root: { uri: note.inReplyTo, cid: replyCid },
              parent: { uri: note.inReplyTo, cid: replyCid }
            }
          })
        };

        return {
          did,
          canonicalAccountId: actorUri,
          collection: 'app.bsky.feed.post',
          record: atprotoPost,
          rkey: this.generateRkeyFromActivity(activity),
          // Lets a future reply TO this post resolve its real CID the
          // same way, instead of needing yet another correlation path.
          canonicalRefId: note.id
        };
      }

      // 3. Handle Announce (Repost) activity
      if (activity.type === 'Announce') {
        const targetUri = typeof activity.object === 'string' ? activity.object : activity.object?.id;
        if (!targetUri) return null;

        // Same strongRef requirement as Like above — skip the mirror
        // rather than reference a CID that resolves to nothing.
        const subjectCid = await this.resolveRecordCidForApUri(targetUri);
        if (!subjectCid) {
          this.logger.warn(`Bridge: no AT-side record found for reposted post ${targetUri} — skipping ATProto mirror`);
          return null;
        }

        return {
          did,
          canonicalAccountId: actorUri,
          collection: 'app.bsky.feed.repost',
          record: {
            $type: 'app.bsky.feed.repost',
            subject: {
              uri: targetUri,
              cid: subjectCid
            },
            createdAt: activity.published || new Date().toISOString()
          },
          rkey: this.generateRkeyFromActivity(activity)
        };
      }

      return null;
    },

    /**
     * Convert atproto record (post / like / repost) to ActivityPub format
     */
    async convertAtprotoToActivityPub(ctx) {
      const { record, did, collection } = ctx.params;
      if (!record || !did) return null;

      const actorUri = await this.broker.call('atproto.bridge.getActorForDid', { did });
      if (!actorUri) {
        this.logger.warn(`No ActivityPub actor mapping found for DID: ${did}`);
        return null;
      }

      // 1. Convert ATProto Like record to ActivityPub Like activity
      if (collection === 'app.bsky.feed.like') {
        const targetUri = record.subject?.uri;
        if (!targetUri) return null;

        return {
          '@context': await ctx.call('jsonld.context.get'),
          type: 'Like',
          actor: actorUri,
          object: targetUri,
          published: record.createdAt || new Date().toISOString()
        };
      }

      // 2. Convert ATProto Repost record to ActivityPub Announce activity
      if (collection === 'app.bsky.feed.repost') {
        const targetUri = record.subject?.uri;
        if (!targetUri) return null;

        return {
          '@context': await ctx.call('jsonld.context.get'),
          type: 'Announce',
          actor: actorUri,
          object: targetUri,
          published: record.createdAt || new Date().toISOString()
        };
      }

      // 2. Convert ATProto Post / Reply to ActivityPub Create(Note)
      if (collection === 'app.bsky.feed.post') {
        const parentUri = record.reply?.parent?.uri || record.reply?.root?.uri || record.reply?.root;
        const note = {
          '@context': await ctx.call('jsonld.context.get'),
          type: 'Note',
          content: record.text || '',
          published: record.createdAt || new Date().toISOString(),
          attributedTo: actorUri,
          ...(record.attachment && { attachment: record.attachment }),
          ...(record.tag && { tag: record.tag }),
          ...(parentUri && { inReplyTo: parentUri })
        };

        return {
          '@context': await ctx.call('jsonld.context.get'),
          type: 'Create',
          actor: actorUri,
          object: note,
          published: record.createdAt || new Date().toISOString()
        };
      }

      return null;
    }
  },

  methods: {
    /**
     * Handle ActivityPub post events and create corresponding atproto records
     */
    async handleActivityPubPost(payload) {
      if (!this.settings.enabled) return;
      
      try {
        const { activity } = payload;
        this.logger.info('Bridge: Handling ActivityPub post:', activity.id);

        // Respect an explicit "ActivityPub only" request (see
        // internal-social-api.service.js's postToOutbox, which sets this
        // full-URI-keyed marker before posting — a plain short field name
        // wouldn't reliably survive the LDP persist+refetch round trip this
        // activity has already been through by the time we see it here).
        const targetProtocol = activity['https://activitypods.org/ns#targetProtocol'] || activity.targetProtocol;
        if (targetProtocol === 'activitypods') {
          this.logger.info('Bridge: Skipping ATProto mirror (activity is ActivityPub-only by request):', activity.id);
          return;
        }

        // Convert ActivityPub to atproto format
        const atprotoData = await this.broker.call('atproto.bridge.convertActivityPubToAtproto', {
          activity
        });
        
        if (!atprotoData) {
          this.logger.info('Bridge: Skipping ActivityPub post (not convertible)');
          return;
        }
        
        // Create atproto record
        const result = await this.broker.call('atproto.createRecord', atprotoData);
        this.logger.info('Bridge: Created atproto record from ActivityPub:', result.uri);
        
        // Emit event for successful bridge
        this.broker.emit('atproto.bridge.activitypub.to.atproto', {
          activityPubId: activity.id,
          atprotoUri: result.uri,
          direction: 'activitypub-to-atproto'
        });
        
      } catch (error) {
        this.logger.error('Bridge: Failed to handle ActivityPub post:', error);
      }
    },

    /**
     * Handle atproto record events and create corresponding ActivityPub posts
     */
    async handleAtprotoRecord(payload) {
      if (!this.settings.enabled) return;
      
      try {
        const { record, did, collection } = payload;
        this.logger.info('Bridge: Handling atproto record:', record.uri);
        
        // Convert atproto to ActivityPub format
        const activityPubData = await this.broker.call('atproto.bridge.convertAtprotoToActivityPub', {
          record: record.value,
          did,
          collection
        });
        
        if (!activityPubData) {
          this.logger.info('Bridge: Skipping atproto record (not convertible)');
          return;
        }
        
        // Get the actor's outbox
        const actorUri = await this.broker.call('atproto.bridge.getActorForDid', { did });
        if (!actorUri) {
          this.logger.warn('Bridge: No ActivityPub actor mapping found for DID:', did);
          return;
        }
        const outboxUri = `${actorUri}/outbox`;
        
        // Create ActivityPub post
        try {
          const result = await this.broker.call('activitypub.outbox.post', {
            collectionUri: outboxUri,
            ...activityPubData,
            transient: true // Don't persist the activity, just send it
          });
          
          this.logger.info('Bridge: Created ActivityPub post from atproto:', result.id);
          
          // Emit event for successful bridge
          this.broker.emit('atproto.bridge.atproto.to.activitypub', {
            atprotoUri: record.uri,
            activityPubId: result.id,
            direction: 'atproto-to-activitypub'
          });
        } catch (error) {
          this.logger.warn('Bridge: Failed to create ActivityPub post, but continuing:', error.message);
        }
        
      } catch (error) {
        this.logger.error('Bridge: Failed to handle atproto record:', error);
      }
    },

    /**
     * Generate a unique rkey from ActivityPub activity
     */
    generateRkeyFromActivity(activity) {
      // Use the activity ID or generate a timestamp-based key
      if (activity.id) {
        const url = new URL(activity.id);
        const pathParts = url.pathname.split('/');
        return pathParts[pathParts.length - 1] || `post-${Date.now()}`;
      }
      return `post-${Date.now()}`;
    },

    /**
     * Resolves the real AT record CID for whatever record corresponds to
     * an ActivityPub object URI (e.g. a reply's parent), via the
     * canonicalRefId correlation createRecord stores. Returns null if the
     * parent's author has no DID, or no AT record was ever created for it
     * (e.g. it's AP-only) — callers should treat null as "don't build a
     * reply strongRef", not fall back to a placeholder.
     */
    async resolveRecordCidForApUri(apUri) {
      try {
        const parsed = new URL(apUri);
        const pathParts = parsed.pathname.replace(/^\//, '').split('/');
        const parentActorUri = `${parsed.protocol}//${parsed.host}/${pathParts[0]}`;

        const parentDid = await this.broker.call('atproto.bridge.getDidForActor', { actorUri: parentActorUri });
        if (!parentDid) return null;

        const { cid } = await this.broker.call('atproto.getRecordCidByCanonicalRefId', {
          did: parentDid,
          canonicalRefId: apUri
        });
        return cid || null;
      } catch (error) {
        this.logger.warn(`Bridge: failed to resolve record CID for ${apUri}:`, error.message);
        return null;
      }
    }
  }
};

module.exports = BridgeService;
