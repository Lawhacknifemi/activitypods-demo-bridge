'use strict';

/**
 * Who a public activity has to be sent to.
 *
 * "Public" only says who may SEE an activity. Nothing is delivered on that basis
 * (activitypub.activity.getRecipients skips it), so the people concerned are added here:
 *
 *   Create (post)       followers
 *   Create (reply)      followers + author of the post replied to
 *   Announce (repost)   followers + author of the reposted post
 *   Like                author of the liked post
 *   Undo                whoever the undone activity was for
 *
 * They go in `cc`, never `to`: ActivityPods mails "sent you a message" to people in `to`.
 * Activities that are not public (direct messages, Follow requests, ...) are left as sent.
 */

const PUBLIC = ['https://www.w3.org/ns/activitystreams#Public', 'as:Public', 'Public'];

const arrayOf = value => {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
};
const uriOf = value => (typeof value === 'string' ? value : value?.id || value?.['@id']);
const typeOf = value => value?.type || value?.['@type'];
const addressees = activity => ['to', 'cc'].flatMap(key => arrayOf(activity?.[key]));
const isEmbedded = value => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The author of an object, only if it lives on the same server as the object: otherwise any
 * document could direct our deliveries at an actor of its choosing.
 */
function authorOf(object, objectUri) {
  const author = uriOf(arrayOf(object?.attributedTo)[0]) || uriOf(arrayOf(object?.['dc:creator'])[0]);
  try {
    return new URL(author).origin === new URL(objectUri).origin ? author : undefined;
  } catch {
    return undefined;
  }
}

async function concernedBy(activity, lookups) {
  const { followersUri, findAuthor, findOwnActivity } = lookups;
  const { object } = activity;
  const author = async target => (uriOf(target) ? findAuthor(uriOf(target)) : undefined);

  switch (typeOf(activity)) {
    case 'Create':
      return [followersUri, await author(object?.inReplyTo)];
    case 'Announce':
      return [followersUri, await author(object)];
    case 'Like':
      return [await author(object)];
    case 'Undo':
      if (typeOf(object) === 'Like') return [await author(object.object)];
      if (typeOf(object) === 'Announce') return [followersUri, await author(object.object)];
      return uriOf(object) ? addressees(await findOwnActivity(uriOf(object))) : [];
    default:
      return [];
  }
}

/**
 * @param {object} activity - as the client sent it
 * @param {object} lookups - actorUri, followersUri, findAuthor(objectUri), findOwnActivity(uri)
 * @returns {Promise<object>} the activity with the missing recipients added to `cc`
 */
async function completeAudience(activity, lookups) {
  const present = addressees(activity);
  if (!present.some(uri => PUBLIC.includes(uri))) return activity;

  const added = [...new Set(await concernedBy(activity, lookups))].filter(
    uri => uri && uri !== lookups.actorUri && !PUBLIC.includes(uri) && !present.includes(uri)
  );
  if (added.length === 0) return activity;

  const addTo = target => ({
    ...target,
    cc: [...arrayOf(target.cc), ...added.filter(uri => !addressees(target).includes(uri))]
  });
  const completed = addTo(activity);
  // Receivers judge a post's visibility from the post itself, so it names the same people.
  if (typeOf(activity) === 'Create' && isEmbedded(activity.object)) completed.object = addTo(activity.object);
  return completed;
}

module.exports = { completeAudience, authorOf };
