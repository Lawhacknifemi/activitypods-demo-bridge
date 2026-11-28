// Run from the backend folder: node --test tests/delivery-grant.test.js

const test = require('node:test');
const assert = require('node:assert');
const {
  GRANT_TTL_MS,
  issueDeliveryGrant,
  verifyDeliveryGrant,
  isOwnPostUri,
  grantCoversActivity
} = require('../helpers/delivery-grant');
const sessionToken = require('../helpers/user-session-token');

const SECRET = 'test-secret';
const actorUri = 'https://pod.example/alice';
const ref = 'https://pod.example/alice/data/note/1';

test('a grant verifies until it expires', () => {
  const { grant, exp } = issueDeliveryGrant({ actorUri, ref }, SECRET, 1000);
  assert.deepStrictEqual(verifyDeliveryGrant(grant, SECRET, 2000), { actorUri, ref, exp });
  assert.strictEqual(verifyDeliveryGrant(grant, SECRET, 1000 + GRANT_TTL_MS + 1), null);
});

test('altered or foreign grants are rejected', () => {
  const { grant } = issueDeliveryGrant({ actorUri, ref }, SECRET);
  const [prefix, , signature] = grant.split('.');
  const forged = Buffer.from(JSON.stringify({ actorUri: `${actorUri}x`, ref, exp: Date.now() + 1000 })).toString('base64url');
  assert.strictEqual(verifyDeliveryGrant(`${prefix}.${forged}.${signature}`, SECRET), null);
  assert.strictEqual(verifyDeliveryGrant(grant, 'another-secret'), null);
  assert.strictEqual(verifyDeliveryGrant(grant, ''), null);
  assert.strictEqual(verifyDeliveryGrant(`${grant}.more`, SECRET), null);
});

test('grants and session tokens never pass as each other', () => {
  const { grant } = issueDeliveryGrant({ actorUri, ref }, SECRET);
  const [, payload, signature] = grant.split('.');
  assert.strictEqual(sessionToken.verifyUserToken(`${payload}.${signature}`, SECRET), null);
  const [sessionPayload, sessionSignature] = sessionToken.generateUserToken(actorUri, SECRET).split('.');
  assert.strictEqual(verifyDeliveryGrant(`dg1.${sessionPayload}.${sessionSignature}`, SECRET), null);
});

test('only the actor own post URIs can be granted', () => {
  assert.ok(isOwnPostUri(actorUri, ref));
  // The sidecar may reach the pod provider under another host name; ownership is by path.
  assert.ok(isOwnPostUri(actorUri, 'http://activitypods:3000/alice/data/note/1'));
  for (const bad of [
    'https://pod.example/bob/data/note/1',
    'https://pod.example/alice2/data/note/1',
    'https://pod.example/alice/data/../../bob/data/note/1',
    'https://pod.example/alice/inbox',
    `${ref}#me`,
    'not a url'
  ]) {
    assert.strictEqual(isOwnPostUri(actorUri, bad), false, bad);
  }
  assert.strictEqual(isOwnPostUri('https://pod.example/', 'https://pod.example/data/note/1'), false);
});

test('a grant covers only the post it names', () => {
  const grant = { actorUri, ref };
  const create = (object, extra = {}) => ({ type: 'Create', object, ...extra });
  assert.ok(grantCoversActivity(grant, create({ '@id': ref, attributedTo: actorUri }, { actor: actorUri })));
  assert.ok(grantCoversActivity(grant, create({ id: ref })));
  for (const bad of [
    create({ id: `${ref}2` }),
    create({}),
    create({ id: ref, '@id': `${ref}2` }),
    create({ id: ref, attributedTo: 'https://pod.example/bob' }),
    create({ id: ref }, { actor: 'https://pod.example/bob' }),
    create([{ id: ref }]),
    create(ref),
    { type: 'Delete', object: { id: ref } },
    { type: 'Follow', object: 'https://remote.example/u' }
  ]) {
    assert.strictEqual(grantCoversActivity(grant, bad), false, JSON.stringify(bad));
  }
});
