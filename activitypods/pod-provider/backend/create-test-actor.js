// Script to create the test user ActivityPub actor for the bridge
const { ServiceBroker } = require('moleculer');
const urlJoin = require('url-join');

const moleculerConfig = require('./moleculer.config');

async function createTestActor() {
  const broker = new ServiceBroker({
    ...moleculerConfig,
    nodeID: 'create-actor-script',
  });

  try {
    // Connect to the existing backend
    await broker.start();
    
    const call = (action, params, options = {}) => {
      return broker.call(action, params, {
        meta: { webId: 'system', ...(options.meta || {}) },
        ...options
      });
    };
    
    const BASE_URL = 'http://localhost:3000';
    const TEST_USERNAME = 'testuser';
    const TEST_WEBID = urlJoin(BASE_URL, TEST_USERNAME);
    
    console.log('🔧 Creating/verifying test user via auth.signup...');
    console.log(`Username: ${TEST_USERNAME}`);
    console.log(`WebID: ${TEST_WEBID}`);
    
    // Check if account already exists
    let accountExists = false;
    try {
      const account = await call('auth.account.findByUsername', { username: TEST_USERNAME });
      if (account) {
        accountExists = true;
      }
    } catch (e) {}

    if (accountExists) {
      console.log('✅ Test user account already exists!');
    } else {
      console.log('📝 Registering user via auth.signup...');
      const signupRes = await call('auth.signup', {
        username: TEST_USERNAME,
        email: 'testuser@example.com',
        password: 'testpassword'
      }, { meta: { webId: null, dataset: TEST_USERNAME } });
      console.log('✅ Registered! WebID:', signupRes.webId);
    }
    
    // Ensure outbox and inbox endpoints are attached to actor
    console.log('📬 Verifying outbox & inbox endpoints for test user...');
    try {
      await call('triplestore.insert', {
        dataset: TEST_USERNAME,
        resource: {
          '@id': TEST_WEBID,
          'https://www.w3.org/ns/activitystreams#outbox': { '@id': `${TEST_WEBID}/data/outbox` },
          'https://www.w3.org/ns/activitystreams#inbox': { '@id': `${TEST_WEBID}/data/inbox` }
        },
        webId: 'system'
      });
      console.log('✅ Outbox and inbox endpoints attached!');
    } catch (e) {
      console.warn('⚠️ Warning inserting endpoints:', e.message);
    }

    // Test/override the bridge mapping to did:plc:testuser123
    console.log('🔗 Registering/overriding bridge mapping for DID: did:plc:testuser123...');
    await call('atproto.bridge.registerMapping', {
      actorUri: TEST_WEBID,
      did: 'did:plc:testuser123'
    });
    console.log('✅ Bridge mapping registered!');
    
  } catch (error) {
    console.error('❌ Error creating test actor:', error.message);
    console.error(error.stack);
  } finally {
    await broker.stop();
  }
}

// Run the script
createTestActor().then(() => {
  console.log('🏁 Script completed!');
  process.exit(0);
}).catch((error) => {
  console.error('💥 Script failed:', error);
  process.exit(1);
});