// Run from the backend folder: node --test tests/delivery-handoff.test.js

const test = require('node:test');
const assert = require('node:assert');
const { applyDeliveryOwner, deliveryTarget, handoffProcessor } = require('../helpers/delivery-handoff');

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const bob = {
  inbox: 'https://other.example/users/bob/inbox',
  endpoints: { sharedInbox: 'https://other.example/inbox' }
};
const activity = { id: 'https://pod.example/alice/data/1', actor: 'https://pod.example/alice', to: [PUBLIC] };

test('a public activity may use the shared inbox, anything else goes to the person', () => {
  assert.deepStrictEqual(deliveryTarget(bob, activity), {
    inboxUrl: bob.inbox,
    sharedInboxUrl: bob.endpoints.sharedInbox
  });
  assert.deepStrictEqual(deliveryTarget(bob, { ...activity, to: 'https://other.example/users/bob' }), {
    inboxUrl: bob.inbox
  });
  const elsewhere = { ...bob, endpoints: { sharedInbox: 'https://evil.example/inbox' } };
  assert.deepStrictEqual(deliveryTarget(elsewhere, activity), { inboxUrl: bob.inbox });
  assert.strictEqual(deliveryTarget({}, activity), undefined);
  assert.strictEqual(deliveryTarget({ inbox: 'nonsense' }, activity), undefined);
});

function run(status, actor = bob) {
  const sent = [];
  const progress = [];
  const process = handoffProcessor({
    url: 'http://sidecar.test/webhook/delivery',
    token: 'tok',
    fetchImpl: async (url, options) => {
      sent.push({ url, ...options, body: JSON.parse(options.body) });
      if (status instanceof Error) throw status;
      return { status };
    }
  });
  const job = {
    data: { activity, recipientUri: 'https://other.example/users/bob' },
    progress: value => progress.push(value)
  };
  const result = process.call({ broker: { call: async () => actor } }, job);
  return { result, sent, progress };
}

test('the job completes only when the sidecar answers 202', async () => {
  const accepted = run(202);
  assert.deepStrictEqual(await accepted.result, { handedToSidecar: true });
  assert.deepStrictEqual(accepted.progress, [100]);
  const [request] = accepted.sent;
  assert.strictEqual(request.headers.Authorization, 'Bearer tok');
  assert.deepStrictEqual(request.body, {
    actorUri: activity.actor,
    activityId: activity.id,
    activity,
    targets: [{ inboxUrl: bob.inbox, sharedInboxUrl: bob.endpoints.sharedInbox }]
  });

  for (const status of [200, 400, 401, 500, 503, new Error('connection refused')]) {
    const refused = run(status);
    await assert.rejects(refused.result);
    assert.deepStrictEqual(refused.progress, []);
  }
});

test('a recipient without an inbox fails the job without calling the sidecar', async () => {
  const attempt = run(202, {});
  await assert.rejects(attempt.result, /no inbox/);
  assert.deepStrictEqual(attempt.sent, []);
});

test('the setting changes delivery only when asked, and stops the server if it cannot', () => {
  const library = () => ({ queues: { remotePost: { name: '*', process: 'native' } } });
  const options = { owner: 'sidecar', url: 'http://sidecar.test', token: 'tok' };

  const untouched = library();
  assert.strictEqual(applyDeliveryOwner(untouched, { ...options, owner: 'activitypods' }), false);
  assert.strictEqual(untouched.queues.remotePost.process, 'native');

  assert.throws(() => applyDeliveryOwner(library(), { ...options, owner: 'Sidecar' }), /DELIVERY_OWNER/);
  assert.throws(() => applyDeliveryOwner(library(), { ...options, token: '' }), /SIDECAR_TOKEN/);
  assert.throws(() => applyDeliveryOwner({ queues: {} }, options), /remotePost/);
});

test('the installed library has the job that gets replaced', () => {
  const outbox = require('@semapps/activitypub/services/activitypub/subservices/outbox');
  assert.strictEqual(typeof outbox.queues.remotePost.process, 'function');
});
