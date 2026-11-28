"use strict";

/**
 * Sidecar Inbox Receiver — Moleculer Service
 *
 * Receives verified inbound activities from the fedify-sidecar and forwards
 * them to ActivityPods via activitypub.inbox.post.
 *
 * The sidecar has already verified the HTTP signature, so we skip
 * signature validation and trust the verifiedActorUri.
 *
 * Routes: POST /api/internal/activitypub-bridge/inbox/receive  (sidecar inbound worker)
 *         POST /api/internal/inbox/receive                      (older sidecar paths)
 * Auth:  Bearer ${ACTIVITYPODS_TOKEN}  (same secret as ACTIVITYPODS_TOKEN on the sidecar)
 */

const crypto = require("node:crypto");
const { Errors: E } = require("moleculer-web");
const CONFIG = require("../config/config");

// The sidecar worker posts to the first path; older senders and config use the second. The first is
// deeper than the "/api/internal/activitypub-bridge" resolver route, so the gateway matches it first.
const ROUTE_PATHS = ["/api/internal/activitypub-bridge/inbox", "/api/internal/inbox"];

function safeTokenEquals(expected, supplied) {
  const a = Buffer.from(expected || "");
  const b = Buffer.from(supplied || "");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  name: "sidecar.inbox-receiver",

  dependencies: ["api"],

  settings: {
    // Must match ACTIVITYPODS_TOKEN in the sidecar's environment.
    // Both sides MUST reference the same shared secret value.
    sidecarToken: process.env.ACTIVITYPODS_TOKEN || "",
    baseUrl: CONFIG.BASE_URL,
    maxActivityBytes: 256 * 1024,
  },

  async started() {
    const sidecarToken = this.settings.sidecarToken;

    if (!sidecarToken) {
      this.logger.warn("[SidecarInbox] ACTIVITYPODS_TOKEN is not set — all requests will be rejected");
    }

    // api.addRoute is a local call — functions survive without serialization
    for (const path of ROUTE_PATHS) {
      await this.broker.call("api.addRoute", {
        route: {
          path,
          authorization: false,
          authentication: false,
          bodyParsers: { json: { strict: false, limit: "512kb" } },
          onBeforeCall(ctx, route, req) {
            const authHeader = req.headers["authorization"] || "";
            const [scheme, token] = authHeader.split(" ");
            if (scheme !== "Bearer" || !safeTokenEquals(sidecarToken, token)) {
              throw new E.UnAuthorizedError(E.ERR_NO_TOKEN, null, "Invalid sidecar token");
            }
          },
          aliases: {
            "POST /receive": "sidecar.inbox-receiver.receive",
          },
        },
      });
      this.logger.info(`[SidecarInbox] Route POST ${path}/receive registered`);
    }
  },

  actions: {
    /**
     * Receive a verified inbound activity from the sidecar.
     *
     * Params: { targetInbox, activity, verifiedActorUri, receivedAt, remoteIp }
     */
    async receive(ctx) {
      const { targetInbox, activity, verifiedActorUri, receivedAt, remoteIp } = ctx.params;

      // Validate required fields
      if (!targetInbox || typeof targetInbox !== "string") {
        ctx.meta.$statusCode = 400;
        return { error: "invalid_request", message: "targetInbox is required" };
      }
      if (!this.isLocalInbox(targetInbox)) {
        ctx.meta.$statusCode = 400;
        return { error: "invalid_request", message: "targetInbox must be an inbox on this server" };
      }
      if (!activity || typeof activity !== "object" || Array.isArray(activity)) {
        ctx.meta.$statusCode = 400;
        return { error: "invalid_request", message: "activity is required" };
      }
      if (Buffer.byteLength(JSON.stringify(activity), "utf8") > this.settings.maxActivityBytes) {
        ctx.meta.$statusCode = 413;
        return { error: "payload_too_large", message: "activity is too large" };
      }
      if (!verifiedActorUri || typeof verifiedActorUri !== "string") {
        ctx.meta.$statusCode = 400;
        return { error: "invalid_request", message: "verifiedActorUri is required" };
      }
      if (!receivedAt || typeof receivedAt !== "number") {
        ctx.meta.$statusCode = 400;
        return { error: "invalid_request", message: "receivedAt must be a number (timestamp)" };
      }
      if (!remoteIp || typeof remoteIp !== "string") {
        ctx.meta.$statusCode = 400;
        return { error: "invalid_request", message: "remoteIp is required" };
      }

      // Resolve the activity.actor to its URI, handling both string and object forms.
      // ActivityPub allows actor to be either a URL string or an object with an id.
      const activityActorUri =
        typeof activity.actor === "string"
          ? activity.actor
          : (activity.actor && typeof activity.actor === "object" ? activity.actor.id : null);

      if (!activityActorUri || activityActorUri !== verifiedActorUri) {
        ctx.meta.$statusCode = 400;
        return { error: "actor_mismatch", message: "activity.actor does not match verifiedActorUri" };
      }

      this.logger.info(
        `[SidecarInbox] ${activity.type} from ${verifiedActorUri} → ${targetInbox}`,
        { activityId: activity.id, remoteIp }
      );

      try {
        // activitypub.inbox.post destructures { collectionUri, ...activity } from params.
        // Setting skipSignatureValidation skips the HTTP-sig re-check — the sidecar
        // already verified it. Setting webId = verifiedActorUri satisfies the
        // actor === webId guard inside inbox.post.
        await ctx.call(
          "activitypub.inbox.post",
          { collectionUri: targetInbox, ...activity },
          { meta: { webId: verifiedActorUri, skipSignatureValidation: true } }
        );

        ctx.meta.$statusCode = 202;
        return { success: true };
      } catch (err) {
        this.logger.error("[SidecarInbox] Failed to deliver activity", {
          error: err.message,
          activityId: activity.id,
          targetInbox,
        });

        if (err.code === 404 || err.type === "NOT_FOUND") {
          ctx.meta.$statusCode = 404;
          return { success: false, error: "not_found", message: err.message };
        }

        ctx.meta.$statusCode = 500;
        return { success: false, error: "processing_error", message: err.message };
      }
    },
  },

  methods: {
    /** Only deliver into inboxes this server hosts. */
    isLocalInbox(value) {
      try {
        const url = new URL(value);
        return url.origin === new URL(this.settings.baseUrl).origin && url.pathname.endsWith("/inbox");
      } catch {
        return false;
      }
    },
  },
};
