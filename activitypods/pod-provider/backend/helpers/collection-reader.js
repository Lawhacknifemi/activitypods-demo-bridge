'use strict';

/**
 * Numbered pages of an actor's inbox or outbox, newest first.
 *
 * `activitypub.collection.get` cannot serve this: it ignores page numbers and sizes, pages by cursor
 * with the collection's own size (10), and without a cursor returns only `first`/`last` links.
 */

const { MIME_TYPES } = require('@semapps/mime-types');
const { objectCurrentToId } = require('@semapps/activitypub/utils');
const { MoleculerError } = require('moleculer').Errors;

const AS = 'https://www.w3.org/ns/activitystreams#';

/** URIs are interpolated into SPARQL: allow any absolute URI (https:, at:, did:) that cannot escape <>. */
function assertUri(value, name) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9+.-]*:[^\s<>"{}|\\^`]+$/i.test(value)) {
    throw new MoleculerError(`${name} must be a URI`, 400, 'INVALID_INPUT');
  }
}

function itemPattern({ collectionUri, activityType, objectUri }) {
  assertUri(collectionUri, 'collectionUri');
  const lines = [`<${collectionUri}> as:items ?item .`];
  if (activityType !== undefined) {
    if (typeof activityType !== 'string' || !/^[A-Z][A-Za-z]{1,40}$/.test(activityType)) {
      throw new MoleculerError('type must be an ActivityStreams type name', 400, 'INVALID_INPUT');
    }
    lines.push(`?item a as:${activityType} .`);
  }
  if (objectUri !== undefined) {
    assertUri(objectUri, 'object');
    lines.push(`?item as:object <${objectUri}> .`);
  }
  return lines.join('\n');
}

const rowsOf = result => (Array.isArray(result) ? result : result?.results?.bindings || []);

/**
 * @param {object} options - collectionUri, page (from 1), pageSize, webId (who reads the items),
 *   and optionally activityType / objectUri to list only matching activities
 * @returns {Promise<{ items: object[], totalItems: number, page: number, pageSize: number, nextPage: number|null }>}
 */
async function readCollectionPage(ctx, options) {
  const { page, pageSize, webId } = options;
  const pattern = itemPattern(options);
  const query = async sparql => rowsOf(await ctx.call('triplestore.query', { query: sparql, webId: 'system' }));

  const [count] = await query(`PREFIX as: <${AS}> SELECT (COUNT(DISTINCT ?item) AS ?total) WHERE { ${pattern} }`);
  const totalItems = Number(count?.total?.value || 0);

  const rows = await query(`
    PREFIX as: <${AS}>
    SELECT ?item (MAX(?date) AS ?published) WHERE {
      ${pattern}
      OPTIONAL { ?item as:published ?date }
    }
    GROUP BY ?item
    ORDER BY DESC(?published) DESC(?item)
    LIMIT ${Math.trunc(pageSize)} OFFSET ${Math.trunc((page - 1) * pageSize)}`);

  const items = [];
  for (const row of rows) {
    try {
      const item = await ctx.call('ldp.resource.get', {
        resourceUri: row.item.value,
        accept: MIME_TYPES.JSON,
        webId
      });
      const { '@context': _context, ...activity } = item;
      // Stored activities keep the object's address under `current`; give it back as `id`.
      items.push(objectCurrentToId(activity));
    } catch (error) {
      // Gone, or not readable by this caller: leave it out, as the library does.
      if (error.code !== 404 && error.code !== 403) throw error;
    }
  }

  return { items, totalItems, page, pageSize, nextPage: page * pageSize < totalItems ? page + 1 : null };
}

module.exports = { readCollectionPage };
