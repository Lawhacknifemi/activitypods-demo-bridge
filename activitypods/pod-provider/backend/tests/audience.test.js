// Run from the backend folder: node --test tests/audience.test.js

const test = require('node:test');
const assert = require('node:assert');
const { completeAudience, authorOf } = require('../helpers/audience');

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const alice = 'https://pod.example/alice';
const followers = `${alice}/followers`;
const bob = 'https://other.example/users/bob';
const bobsPost = 'https://other.example/notes/1';
const earlier = `${alice}/data/activity/1`;

function lookups(overrides = {}) {
  const asked = [];
  return {
    asked,
    actorUri: alice,
    followersUri: followers,
    findAuthor: async uri => {
      asked.push(uri);
      return uri === bobsPost ? bob : undefined;
    },
    findOwnActivity: async uri => (uri === earlier ? { to: PUBLIC, cc: [followers, bob] } : undefined),
    ...overrides
  };
}

const post = (extra = {}) => ({
  type: 'Create',
  to: [PUBLIC],
  object: { type: 'Note', content: 'hi', to: [PUBLIC], ...extra }
});
const send = (activity, extra) => completeAudience(activity, lookups(extra));

test('a post goes to followers, named on the activity and on the post, and "to" is untouched', async () => {
  const input = post();
  const sent = await send(input);
  assert.deepStrictEqual([sent.to, sent.cc], [[PUBLIC], [followers]]);
  assert.deepStrictEqual([sent.object.to, sent.object.cc], [[PUBLIC], [followers]]);
  assert.strictEqual(input.cc, undefined, 'the input is not modified');
});

test('a reply and a repost also go to the author concerned', async () => {
  assert.deepStrictEqual((await send(post({ inReplyTo: bobsPost }))).cc, [followers, bob]);
  assert.deepStrictEqual((await send({ type: 'Announce', to: PUBLIC, object: bobsPost })).cc, [followers, bob]);
});

test('a like goes to the author only, also when it is undone', async () => {
  const like = { type: 'Like', to: [PUBLIC], object: bobsPost };
  assert.deepStrictEqual((await send(like)).cc, [bob]);
  assert.deepStrictEqual((await send({ type: 'Undo', to: [PUBLIC], object: like })).cc, [bob]);
});

test('undoing by URI reaches whoever the original was for', async () => {
  const undo = { type: 'Undo', to: [PUBLIC], object: earlier };
  assert.deepStrictEqual((await send(undo)).cc, [followers, bob]);
  const unknown = { ...undo, object: `${alice}/data/activity/2` };
  assert.strictEqual(await send(unknown), unknown);
});

test('nobody is added twice, and never the sender', async () => {
  const sent = await send({ type: 'Announce', to: [PUBLIC, bob], cc: followers, object: bobsPost });
  assert.deepStrictEqual([sent.to, sent.cc], [[PUBLIC, bob], followers]);
  const own = await send({ type: 'Like', to: [PUBLIC], object: bobsPost }, { findAuthor: async () => alice });
  assert.strictEqual(own.cc, undefined);
});

test('what is not public is sent exactly as written, with nothing looked up', async () => {
  for (const activity of [
    { type: 'Create', to: [bob], object: { type: 'Note', inReplyTo: bobsPost } },
    { type: 'Follow', to: bob, object: bob },
    { type: 'Like', object: bobsPost }
  ]) {
    const context = lookups();
    assert.strictEqual(await completeAudience(activity, context), activity);
    assert.deepStrictEqual(context.asked, []);
  }
});

test('every spelling of Public counts, in "to" or "cc"', async () => {
  for (const activity of [
    { type: 'Like', to: 'as:Public', object: bobsPost },
    { type: 'Like', cc: ['Public'], object: bobsPost }
  ]) {
    assert.ok([].concat((await send(activity)).cc).includes(bob));
  }
});

test('an author is only taken from the object itself and from the same server', () => {
  assert.strictEqual(authorOf({ attributedTo: bob }, bobsPost), bob);
  assert.strictEqual(authorOf({ attributedTo: [{ id: bob }] }, bobsPost), bob);
  assert.strictEqual(authorOf({ 'dc:creator': bob }, bobsPost), bob);
  assert.strictEqual(authorOf({ attributedTo: 'https://victim.example/carol' }, bobsPost), undefined);
  assert.strictEqual(authorOf({ attributedTo: 'not a uri' }, bobsPost), undefined);
  assert.strictEqual(authorOf({}, bobsPost), undefined);
});
