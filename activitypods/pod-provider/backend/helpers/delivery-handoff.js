'use strict';

/**
 * Handing remote delivery to the sidecar.
 *
 * Delivery has exactly ONE owner. The ActivityPub outbox already keeps a persistent job per remote
 * recipient (`remotePost`, retried with backoff for about two days). With the sidecar as owner, that job
 * no longer sends to the other server: it hands the delivery to the sidecar, and completes only when
 * the sidecar answers 202 "stored". Until then the job stays here, so a sidecar that is down or
 * refuses loses nothing. The sidecar ignores repeats and sends once per shared inbox.
 */

const PUBLIC = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];
const TIMEOUT_MS = 10_000;

const arrayOf = value => (value === undefined || value === null ? [] : [].concat(value));
const originOf = url => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

/**
 * Where this recipient's copy goes. A shared inbox is used only for public activities (the other
 * server can then work out who they are for) and only on the same origin as the recipient's inbox.
 */
function deliveryTarget(actor, activity) {
  const inboxUrl = actor?.inbox;
  if (typeof inboxUrl !== 'string' || !originOf(inboxUrl)) return undefined;
  const shared = actor.endpoints?.sharedInbox;
  const isPublic = ['to', 'cc'].some(key => arrayOf(activity[key]).some(uri => PUBLIC.includes(uri)));
  if (isPublic && typeof shared === 'string' && originOf(shared) === originOf(inboxUrl)) {
    return { inboxUrl, sharedInboxUrl: shared };
  }
  return { inboxUrl };
}

/** The replacement for the outbox's `remotePost` job. Throwing leaves the job to be retried. */
function handoffProcessor({ url, token, fetchImpl = fetch }) {
  return async function process(job) {
    const { activity, recipientUri } = job.data;
    const actor = await this.broker.call('activitypub.actor.get', { actorUri: recipientUri, webId: 'system' });
    const target = deliveryTarget(actor, activity);
    if (!target) throw new Error(`Cannot deliver to ${recipientUri}: no inbox attached`);

    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ actorUri: activity.actor, activityId: activity.id, activity, targets: [target] }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (response.status !== 202) {
      throw new Error(`The sidecar did not accept ${activity.id} for ${recipientUri}: HTTP ${response.status}`);
    }
    job.progress(100);
    return { handedToSidecar: true };
  };
}

/**
 * Apply the DELIVERY_OWNER setting to the library's outbox service, before it is created.
 * Anything unexpected stops the server: silently keeping the other owner would be worse.
 */
function applyDeliveryOwner(outboxService, { owner, url, token }) {
  if (owner === 'activitypods') return false;
  if (owner !== 'sidecar') {
    throw new Error(`DELIVERY_OWNER must be "activitypods" or "sidecar", not "${owner}"`);
  }
  if (!url || !token) throw new Error('DELIVERY_OWNER=sidecar needs the sidecar delivery URL and SIDECAR_TOKEN');
  if (typeof outboxService?.queues?.remotePost?.process !== 'function') {
    throw new Error('The ActivityPub library no longer has a remotePost job to hand over');
  }
  outboxService.queues.remotePost.process = handoffProcessor({ url, token });
  return true;
}

module.exports = { applyDeliveryOwner, deliveryTarget, handoffProcessor };
