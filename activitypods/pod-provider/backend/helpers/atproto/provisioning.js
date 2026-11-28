'use strict';

/**
 * Giving an account its ATProto identity (did:plc), safely repeatable.
 *
 * Signup must not fail because the PLC directory is unreachable, so an account can stay "pending"
 * and be retried later. A retry must never create a second identity:
 *   - keys are created once and reused;
 *   - the signed genesis operation (which determines the DID) is stored BEFORE it is published, and
 *     the same one is submitted again. Signing afresh would produce a different DID;
 *   - the directory is asked first, so an operation that did arrive is adopted, not resent.
 * The binding is only written once the published DID document names this account's key and handle.
 */

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000];

/** Delay before attempt number `attempts + 1`, with jitter. Retries continue at the last step. */
function retryDelay(attempts, random = Math.random) {
  const base = RETRY_DELAYS_MS[Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1];
  return Math.round(base * (0.75 + random() * 0.5));
}

function assertDocumentMatches(document, { did, handle, commitKey }) {
  const hasKey = (document.verificationMethod || []).some(
    method => String(method.id).endsWith('#atproto') && method.publicKeyMultibase === commitKey
  );
  const hasHandle = (document.alsoKnownAs || []).includes(`at://${handle}`);
  if (document.id !== did || !hasKey || !hasHandle) {
    throw new Error(`The published document for ${did} does not match this account's key and handle`);
  }
}

/**
 * Make one attempt. Never throws for a failed attempt: it records it and reports "pending".
 * @returns {Promise<{ status: 'ready', did: string } | { status: 'pending', error: string }>}
 */
async function provisionIdentity(deps, handle) {
  const binding = await deps.getBinding();
  if (binding?.atprotoDid) {
    await deps.clearState();
    return { status: 'ready', did: binding.atprotoDid };
  }

  const state = (await deps.loadState()) || { attempts: 0 };
  // Mark the account pending before anything can fail, so even a crash leaves it to be retried.
  state.nextAttemptAt = deps.now() + retryDelay(state.attempts + 1);
  await deps.saveState(state);

  try {
    let keys = binding?.atSigningKeyRef && binding?.atRotationKeyRef ? binding : null;
    if (!keys) {
      keys = await deps.createKeys();
      await deps.saveBinding({ atSigningKeyRef: keys.atSigningKeyRef, atRotationKeyRef: keys.atRotationKeyRef });
    }
    const commitKey = await deps.publicKey('commit');

    if (!state.operation) {
      const rotationKey = await deps.publicKey('rotation');
      const { did, operation } = await deps.prepareGenesis({ handle, commitKey, rotationKey });
      Object.assign(state, { did, operation });
      await deps.saveState(state);
    }

    let document = await deps.resolveDid(state.did);
    if (!document) {
      await deps.publishGenesis(state.did, state.operation);
      document = await deps.resolveDid(state.did);
      if (!document) throw new Error('The PLC directory does not resolve the new DID yet');
    }
    assertDocumentMatches(document, { did: state.did, handle, commitKey });

    await deps.saveBinding({
      atprotoDid: state.did,
      atprotoHandle: handle,
      atSigningKeyRef: keys.atSigningKeyRef,
      atRotationKeyRef: keys.atRotationKeyRef
    });
    await deps.clearState();
    return { status: 'ready', did: state.did };
  } catch (error) {
    // The directory refused this operation outright: sign a new one next time.
    if (error.data?.rejected) {
      delete state.did;
      delete state.operation;
    }
    state.attempts += 1;
    state.nextAttemptAt = deps.now() + retryDelay(state.attempts);
    state.lastError = String(error.message).slice(0, 300);
    await deps.saveState(state);
    return { status: 'pending', error: state.lastError };
  }
}

module.exports = { provisionIdentity, retryDelay, assertDocumentMatches, RETRY_DELAYS_MS };
