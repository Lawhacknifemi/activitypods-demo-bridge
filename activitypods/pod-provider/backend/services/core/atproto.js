// Local integration of atproto service
const AtprotoService = require('../../helpers/atproto/atproto.service');
const CONFIG = require('../../config/config');

module.exports = {
  mixins: [AtprotoService],
  settings: {
    baseUri: CONFIG.BASE_URL,
    podProvider: true
  }
}; 