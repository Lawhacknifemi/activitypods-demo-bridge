const { ActivityPubService } = require('@semapps/activitypub');
const OutboxSubservice = require('@semapps/activitypub/services/activitypub/subservices/outbox');
const CONFIG = require('../../config/config');
const { applyDeliveryOwner } = require('../../helpers/delivery-handoff');

// Must run before ActivityPubService creates its outbox.
applyDeliveryOwner(OutboxSubservice, {
  owner: CONFIG.DELIVERY_OWNER,
  url: CONFIG.SIDECAR_DELIVERY_URL,
  token: CONFIG.SIDECAR_TOKEN
});

module.exports = {
  mixins: [ActivityPubService],
  settings: {
    baseUri: CONFIG.BASE_URL,
    podProvider: true,
    queueServiceUrl: CONFIG.QUEUE_SERVICE_URL
  }
};
