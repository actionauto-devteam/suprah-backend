// Dummy values so unit tests can import config without a developer .env.
// Nothing here is a real credential.
const defaults = {
  NODE_ENV: 'test',
  FRONTEND_URL: 'http://localhost:3000',
  BACKEND_URL: 'http://127.0.0.1:5000',
  MONGODB_URI: 'mongodb://127.0.0.1:27018/suprah_unit_test',
  MONGODB_URI_TEST: 'mongodb://127.0.0.1:27018/suprah_unit_test',
  BCRYPT_SALT_ROUNDS: '4',
  STRIPE_SECRET_KEY: 'sk_test_unit',
  STRIPE_PUBLISHABLE_KEY: 'pk_test_unit',
  JWT_ACCESS_SECRET: 'unit-access-not-for-production',
  JWT_REFRESH_SECRET: 'unit-refresh-not-for-production',
  CRM_JWT_SECRET: 'unit-crm-not-for-production',
  REDIS_ENABLED: 'false',
  DISABLE_SCHEDULERS: 'true',
  // Existing unit tests expect inbound rep alerts to send immediately.
  // delayedRepAlert.test.ts overrides this to exercise the 5-minute default.
  AI_INBOUND_REP_ALERT_DELAY_MINUTES: '0',
  VAPID_SUBJECT: 'mailto:unit-tests@example.test',
};
for (const [key, value] of Object.entries(defaults)) {
  if (!process.env[key]) process.env[key] = value;
}
if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
  const keys = require('crypto').createECDH('prime256v1');
  keys.generateKeys();
  const publicKey = keys.getPublicKey();
  const privateKey = keys.getPrivateKey();
  process.env.VAPID_PUBLIC_KEY = Buffer.concat([Buffer.alloc(65 - publicKey.length), publicKey]).toString('base64url');
  process.env.VAPID_PRIVATE_KEY = Buffer.concat([Buffer.alloc(32 - privateKey.length), privateKey]).toString('base64url');
}
