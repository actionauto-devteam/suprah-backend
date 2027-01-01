// Dummy values so `npm test` can import config without a developer .env.
// Nothing here is a real credential.
const defaults = {
  NODE_ENV: 'test',
  FRONTEND_URL: 'http://localhost:3000',
  BACKEND_URL: 'http://127.0.0.1:5000',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/action-auto-test',
  BCRYPT_SALT_ROUNDS: '4',
  JWT_ACCESS_SECRET: 'jest-access-not-for-production',
  JWT_REFRESH_SECRET: 'jest-refresh-not-for-production',
  CRM_JWT_SECRET: 'jest-crm-not-for-production',
  REDIS_ENABLED: 'false',
  DISABLE_SCHEDULERS: 'true',
  STRIPE_SECRET_KEY: 'sk_test_jest',
  STRIPE_PUBLISHABLE_KEY: 'pk_test_jest',
  GEMINI_API_KEY: 'jest-gemini-not-for-production',
  OPENAI_API_KEY: 'jest-openai-not-for-production',
  VAPID_SUBJECT: 'mailto:jest@example.test',
};
for (const [key, value] of Object.entries(defaults)) {
  if (!process.env[key]) process.env[key] = value;
}
