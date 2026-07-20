// Bridge service for cross-protocol synchronization
const BridgeService = require('../../helpers/atproto/bridge.service');
const CONFIG = require('../../config/config');

module.exports = {
  mixins: [BridgeService],
  settings: {
    baseUri: CONFIG.BASE_URL,
    enabled: true
  }
}; 