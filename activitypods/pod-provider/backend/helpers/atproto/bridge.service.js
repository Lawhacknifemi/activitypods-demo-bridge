const { cleanObject } = require('../../helpers/atproto/atproto-utils');

/**
 * Bridge service for cross-protocol synchronization between ActivityPub and atproto
 * This service listens to events from both protocols and automatically syncs content
 */
const BridgeService = {
  name: 'atproto.bridge',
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
     * Get the DID for an ActivityPub actor
     */
    async getDidForActor(ctx) {
      const { actorUri } = ctx.params;
      return this.settings.actorToDidMapping.get(actorUri);
    },

    /**
     * Get the ActivityPub actor for a DID
     */
    async getActorForDid(ctx) {
      const { did } = ctx.params;
      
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

        return {
          did,
          collection: 'app.bsky.feed.like',
          record: {
            $type: 'app.bsky.feed.like',
            subject: {
              uri: targetUri,
              cid: activity.object?.cid || 'bafyreidplaceholder'
            },
            createdAt: activity.published || new Date().toISOString()
          },
          rkey: this.generateRkeyFromActivity(activity)
        };
      }

      // 2. Handle Create Note / Reply
      if (activity.type === 'Create' && activity.object && activity.object.type === 'Note') {
        const note = activity.object;
        const atprotoPost = {
          $type: 'app.bsky.feed.post',
          text: note.content || '',
          createdAt: note.published || activity.published || new Date().toISOString(),
          ...(note.attachment && { attachment: note.attachment }),
          ...(note.tag && { tag: note.tag }),
          ...(note.inReplyTo && {
            reply: {
              root: { uri: note.inReplyTo, cid: 'bafyreidplaceholder' },
              parent: { uri: note.inReplyTo, cid: 'bafyreidplaceholder' }
            }
          })
        };
        
        return {
          did,
          collection: 'app.bsky.feed.post',
          record: atprotoPost,
          rkey: this.generateRkeyFromActivity(activity)
        };
      }

      // 3. Handle Announce (Repost) activity
      if (activity.type === 'Announce') {
        const targetUri = typeof activity.object === 'string' ? activity.object : activity.object?.id;
        if (!targetUri) return null;

        return {
          did,
          collection: 'app.bsky.feed.repost',
          record: {
            $type: 'app.bsky.feed.repost',
            subject: {
              uri: targetUri,
              cid: activity.object?.cid || 'bafyreidplaceholder'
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
    }
  }
};

module.exports = BridgeService;
