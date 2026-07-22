const path = require('path');
const { JsonLdService } = require('@semapps/jsonld');
const CONFIG = require('../../config/config');

module.exports = {
  mixins: [JsonLdService],
  settings: {
    baseUri: CONFIG.BASE_URL,
    cachedContextFiles: [
      {
        uri: 'https://www.w3.org/ns/activitystreams',
        file: path.resolve(__dirname, '../../config/context-as.json')
      },
      {
        uri: 'https://w3id.org/security/multikey/v1',
        file: path.resolve(__dirname, '../../config/context-multikey.json')
      },
      {
        uri: 'https://w3id.org/security/v1',
        file: path.resolve(__dirname, '../../config/context-security.json')
      }
    ]
  }
};
