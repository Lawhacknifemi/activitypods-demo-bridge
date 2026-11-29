// Run from the backend folder: node --test tests/collection-reader.test.js

const test = require('node:test');
const assert = require('node:assert');
const { readCollectionPage } = require('../helpers/collection-reader');

const collectionUri = 'https://pod.example/alice/outbox';

/** A triplestore holding `uris` (newest first) and an LDP that may refuse some of them. */
function fakeContext(uris, failures = {}) {
  const queries = [];
  return {
    queries,
    call: async (action, params) => {
      if (action === 'triplestore.query') {
        queries.push(params.query);
        if (params.query.includes('?total')) return [{ total: { value: String(uris.length) } }];
        const [, limit, offset] = params.query.match(/LIMIT (\d+) OFFSET (\d+)/);
        return uris.slice(Number(offset), Number(offset) + Number(limit)).map(value => ({ item: { value } }));
      }
      const code = failures[params.resourceUri];
      if (code) throw Object.assign(new Error('failed'), { code });
      return { '@context': 'ignored', id: params.resourceUri, type: 'Create' };
    }
  };
}

const uris = Array.from({ length: 23 }, (_, i) => `https://pod.example/alice/data/${i}`);
const read = (ctx, extra = {}) => readCollectionPage(ctx, { collectionUri, page: 1, pageSize: 10, webId: 'system', ...extra });

test('pages are numbered, sized as asked, and say whether more follow', async () => {
  const first = await read(fakeContext(uris));
  assert.deepStrictEqual([first.items.length, first.totalItems, first.nextPage], [10, 23, 2]);
  assert.deepStrictEqual(first.items[0], { id: uris[0], type: 'Create' });
  const last = await read(fakeContext(uris), { page: 3 });
  assert.deepStrictEqual([last.items.map(i => i.id), last.nextPage], [uris.slice(20), null]);
  assert.deepStrictEqual((await read(fakeContext([]))).items, []);
});

test('items that are gone or unreadable are left out; other failures surface', async () => {
  const page = await read(fakeContext(uris.slice(0, 3), { [uris[0]]: 404, [uris[1]]: 403 }));
  assert.deepStrictEqual(page.items.map(i => i.id), [uris[2]]);
  await assert.rejects(read(fakeContext(uris, { [uris[0]]: 500 })), /failed/);
});

test('type and object narrow both the listing and the count', async () => {
  const ctx = fakeContext(uris.slice(0, 1));
  await read(ctx, { activityType: 'Announce', objectUri: 'at://did:plc:abc/app.bsky.feed.post/1' });
  assert.strictEqual(ctx.queries.length, 2);
  for (const query of ctx.queries) {
    assert.ok(query.includes('?item a as:Announce .'));
    assert.ok(query.includes('?item as:object <at://did:plc:abc/app.bsky.feed.post/1> .'));
  }
});

test('values that could alter the query are refused before it runs', async () => {
  for (const extra of [
    { objectUri: 'https://x.example/> ?p ?o . <a:b' },
    { objectUri: 'not a uri' },
    { objectUri: ['https://x.example/1'] },
    { activityType: 'Announce . ?s ?p ?o' },
    { activityType: 'as:Announce' },
    { collectionUri: 'https://x.example/a b' }
  ]) {
    const ctx = fakeContext(uris);
    await assert.rejects(read(ctx, extra), { type: 'INVALID_INPUT' }, JSON.stringify(extra));
    assert.strictEqual(ctx.queries.length, 0);
  }
});

test('an embedded object comes back with its address as id', async () => {
  const ctx = fakeContext(uris.slice(0, 1));
  const call = ctx.call;
  ctx.call = async (action, params) =>
    action === 'ldp.resource.get'
      ? { id: params.resourceUri, type: 'Create', object: { type: 'Note', current: 'https://pod.example/alice/note/1' } }
      : call(action, params);
  const [item] = (await read(ctx)).items;
  assert.deepStrictEqual(item.object, { id: 'https://pod.example/alice/note/1', type: 'Note' });
});
