// services/atproto/redpanda-commit-publisher.service.js
//
// Publishes native AT repo commits (created in-process by helpers/atproto/*)
// onto RedPanda's `at.commit.v1` topic, in the exact JSON shape the
// fedify-sidecar's AtFirehoseRuntime already consumes and serves to the real
// ATProto firehose (com.atproto.sync.subscribeRepos) — no code changes are
// needed on the sidecar's firehose-serving side for this to work, only one
// additive field (`carSliceBase64`) so the sidecar can ship real block bytes
// instead of an empty CAR.
//
// Wire shape mirrors fedify-sidecar/src/streams/RedpandaEventPublisher.ts:
// plain JSON.stringify over kafkajs, keyed by `did` for per-repo ordering.
"use strict";

const { Kafka, logLevel } = require("kafkajs");

const DEFAULT_BROKERS = (process.env.REDPANDA_BROKERS || "localhost:19092")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);
const AT_COMMIT_TOPIC = process.env.AT_COMMIT_TOPIC || "at.commit.v1";

module.exports = {
  name: "atproto.redpanda",

  settings: {
    brokers: DEFAULT_BROKERS,
    topic: AT_COMMIT_TOPIC
  },

  created() {
    this._kafka = new Kafka({
      clientId: "activitypods-atproto-bridge",
      brokers: this.settings.brokers,
      logLevel: logLevel.NOTHING
    });
    this._producer = this._kafka.producer();
    this._connected = false;
    this._connecting = null;
  },

  async stopped() {
    if (this._connected) {
      try {
        await this._producer.disconnect();
      } catch (err) {
        this.logger.warn("[atproto.redpanda] disconnect failed:", err.message);
      }
    }
  },

  actions: {
    /**
     * Publish an AtCommitV1-shaped event for a native ActivityPods-authored
     * AT repo commit. Best-effort: throws on failure so the caller
     * (helpers/atproto/atproto.service.js#createRecord) can log/report it,
     * but never blocks or fails the underlying AP post.
     */
    async publishCommit(ctx) {
      const event = ctx.params;
      if (!event || !event.did || !event.commitCid) {
        throw new Error("publishCommit requires at least { did, commitCid }");
      }

      await this._ensureConnected();

      await this._producer.send({
        topic: this.settings.topic,
        messages: [
          {
            key: event.did,
            value: JSON.stringify(event),
            headers: {
              "event-type": "at.commit.v1",
              "event-source": "activitypods-native-atproto-bridge"
            }
          }
        ]
      });

      this.logger.info(
        `[atproto.redpanda] published commit ${event.commitCid} for ${event.did} rev=${event.rev} to ${this.settings.topic}`
      );

      return { ok: true, topic: this.settings.topic };
    }
  },

  methods: {
    async _ensureConnected() {
      if (this._connected) return;
      if (!this._connecting) {
        this._connecting = this._producer
          .connect()
          .then(() => {
            this._connected = true;
          })
          .finally(() => {
            this._connecting = null;
          });
      }
      await this._connecting;
    }
  }
};
