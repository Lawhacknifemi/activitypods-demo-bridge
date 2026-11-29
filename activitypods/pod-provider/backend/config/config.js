// Read all .env* files in the root folder and add them to process.env
// See https://github.com/kerimdzhanov/dotenv-flow for more details
require('dotenv-flow').config();

module.exports = {
  INSTANCE_NAME: process.env.SEMAPPS_INSTANCE_NAME,
  INSTANCE_DESCRIPTION: {
    en: process.env.SEMAPPS_INSTANCE_DESCRIPTION_EN || process.env.SEMAPPS_INSTANCE_DESCRIPTION,
    fr: process.env.SEMAPPS_INSTANCE_DESCRIPTION_FR
  },
  INSTANCE_OWNER: process.env.SEMAPPS_INSTANCE_OWNER,
  INSTANCE_AREA: process.env.SEMAPPS_INSTANCE_AREA,
  BASE_URL: process.env.SEMAPPS_HOME_URL,
  PORT: process.env.SEMAPPS_PORT,
  FRONTEND_URL: process.env.SEMAPPS_FRONTEND_URL,
  SHAPE_REPOSITORY_URL: process.env.SEMAPPS_SHAPE_REPOSITORY_URL,
  COLOR_PRIMARY: process.env.SEMAPPS_COLOR_PRIMARY,
  COLOR_SECONDARY: process.env.SEMAPPS_COLOR_SECONDARY,
  AVAILABLE_LOCALES: process.env.SEMAPPS_AVAILABLE_LOCALES.split(','),
  DEFAULT_LOCALE: process.env.SEMAPPS_DEFAULT_LOCALE,
  ENABLE_GROUPS: process.env.SEMAPPS_ENABLE_GROUPS === 'true',
  MAPBOX_ACCESS_TOKEN: process.env.SEMAPPS_MAPBOX_ACCESS_TOKEN,
  // The fedify-sidecar's public URL — this is what serves the real ATProto
  // XRPC/firehose surface (com.atproto.sync.subscribeRepos etc.), NOT
  // BASE_URL above (which is this ActivityPods backend itself). This is
  // what gets published as the `services.atproto_pds.endpoint` in a
  // did:plc genesis operation, so it must be reachable by real relays.
  ATPROTO_PDS_ENDPOINT: process.env.ATPROTO_PDS_ENDPOINT || 'http://localhost:8080',
  // Who sends activities to other servers: 'activitypods' (default), or 'sidecar', which sends once
  // per shared inbox (see helpers/delivery-handoff.js).
  DELIVERY_OWNER: process.env.DELIVERY_OWNER || 'activitypods',
  SIDECAR_DELIVERY_URL:
    process.env.SIDECAR_DELIVERY_URL ||
    new URL('/webhook/delivery', process.env.SIDECAR_WEBHOOK_URL || 'http://fedify-sidecar:8080/webhook/outbox').href,
  SIDECAR_TOKEN: process.env.SIDECAR_TOKEN || '',
  // Fuseki
  SPARQL_ENDPOINT: process.env.SEMAPPS_SPARQL_ENDPOINT,
  JENA_USER: process.env.SEMAPPS_JENA_USER,
  JENA_PASSWORD: process.env.SEMAPPS_JENA_PASSWORD,
  FUSEKI_BASE: process.env.SEMAPPS_FUSEKI_BASE,
  // Redis
  REDIS_CACHE_URL: process.env.SEMAPPS_REDIS_CACHE_URL,
  REDIS_TRANSPORTER_URL: process.env.SEMAPPS_REDIS_TRANSPORTER_URL,
  QUEUE_SERVICE_URL: process.env.SEMAPPS_QUEUE_SERVICE_URL,
  // OIDC Provider
  REDIS_OIDC_PROVIDER_URL: process.env.SEMAPPS_REDIS_OIDC_PROVIDER_URL,
  COOKIE_SECRET: process.env.SEMAPPS_COOKIE_SECRET,
  // Email
  FROM_EMAIL: process.env.SEMAPPS_FROM_EMAIL,
  FROM_NAME: process.env.SEMAPPS_FROM_NAME,
  SMTP_HOST: process.env.SEMAPPS_SMTP_HOST,
  SMTP_PORT: parseInt(process.env.SEMAPPS_SMTP_PORT, 10),
  SMTP_SECURE: process.env.SEMAPPS_SMTP_SECURE === 'true',
  SMTP_USER: process.env.SEMAPPS_SMTP_USER,
  SMTP_PASS: process.env.SEMAPPS_SMTP_PASS,
  // Auth
  AUTH_RESERVED_USER_NAMES: process.env.SEMAPPS_AUTH_RESERVED_USER_NAMES.split(','),
  AUTH_ACCOUNTS_DATASET: process.env.SEMAPPS_AUTH_ACCOUNTS_DATASET,
  // Backup
  BACKUP_COPY_METHOD: process.env.SEMAPPS_BACKUP_COPY_METHOD,
  BACKUP_SERVER_PATH: process.env.SEMAPPS_BACKUP_SERVER_PATH,
  BACKUP_SERVER_HOST: process.env.SEMAPPS_BACKUP_SERVER_HOST,
  BACKUP_SERVER_USER: process.env.SEMAPPS_BACKUP_SERVER_USER,
  BACKUP_SERVER_PASSWORD: process.env.SEMAPPS_BACKUP_SERVER_PASSWORD,
  BACKUP_SERVER_PORT: process.env.SEMAPPS_BACKUP_SERVER_PORT
};
