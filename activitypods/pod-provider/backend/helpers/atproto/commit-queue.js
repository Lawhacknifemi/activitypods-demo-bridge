'use strict';

// Sends commits in the background so a record write never waits on RedPanda.
// Commits for one DID are sent one at a time, in the order they were queued:
// the firehose must see each repo's commits in rev order.

const DEFAULT_MAX_PENDING = 1000;

function createCommitQueue({ send, logger, maxPending = DEFAULT_MAX_PENDING }) {
  const tails = new Map(); // did -> promise of the last queued send
  let pending = 0;

  function enqueue(did, event) {
    if (pending >= maxPending) {
      logger.warn(`[atproto.redpanda] dropped commit ${event.commitCid} for ${did}: ${pending} commits already waiting`);
      return false;
    }
    pending += 1;
    const previous = tails.get(did) || Promise.resolve();
    const next = previous
      .then(() => send(event))
      .catch(error => {
        logger.warn(`[atproto.redpanda] failed to publish commit ${event.commitCid} for ${did}: ${error.message}`);
      })
      .finally(() => {
        pending -= 1;
        if (tails.get(did) === next) tails.delete(did);
      });
    tails.set(did, next);
    return true;
  }

  // Waits for queued commits to be sent, at most timeoutMs. True when nothing is left.
  async function drain(timeoutMs) {
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled([...tails.values()]), timeout]);
    clearTimeout(timer);
    return pending === 0;
  }

  return { enqueue, drain, get pending() { return pending; } };
}

module.exports = { createCommitQueue, DEFAULT_MAX_PENDING };
