import dotenv from 'dotenv';
import path from 'path';
import Joi from 'joi';
import './productionDbGuard';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

const envVarsSchema = Joi.object()
  .keys({
    NODE_ENV: Joi.string().valid('production', 'development', 'test').required(),
    PORT: Joi.number().default(3000),
    FRONTEND_URL: Joi.string().required().description('Frontend URL'),

    FTP_PASV_MAX: Joi.number().default(21010),
    FTP_SERVER_USER: Joi.string().allow('').default('dealerscloud'),
    FTP_SERVER_PASSWORD: Joi.string().allow('').default('changeme123'),
    FTP_FORCE_TLS: Joi.boolean().default(false),
    FTP_TLS_CERT_PATH: Joi.string().allow('').description('Path to FTPS certificate'),
    FTP_TLS_KEY_PATH: Joi.string().allow('').description('Path to FTPS key'),
    BACKEND_URL: Joi.string().required().description('Backend URL'),
    MONGODB_URI: Joi.string().required().description('Mongo DB url'),
    MONGODB_URI_TEST: Joi.string().allow('').description('Mongo DB test url'),
    LEADS_DB_NAME: Joi.string().allow('').pattern(/^[A-Za-z0-9_-]{1,38}$/).default('').description('Separate database for leads'),
    BCRYPT_SALT_ROUNDS: Joi.number().required().description('Bcrypt salt rounds'),
    JWT_ACCESS_SECRET: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('JWT access secret key'),
    JWT_ACCESS_EXPIRATION: Joi.string().default('15m').description("JWT access token expiration time"),
    JWT_REFRESH_SECRET: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('JWT refresh secret key'),
    JWT_REFRESH_EXPIRATION: Joi.string().default('90d').description('expiration time for refresh token'),

    CORS_ORIGIN: Joi.string().default('http://localhost:3000').description('CORS allowed origin'),
    DEALERSCLOUD_FTP_HOST: Joi.string().allow('').default(''),
    DEALERSCLOUD_FTP_USER: Joi.string().allow('').default(''),
    DEALERSCLOUD_FTP_PASSWORD: Joi.string().allow('').default(''),
    DEALERSCLOUD_FTP_FILE: Joi.string().allow('').default('DealerCloud.txt'),
    SYNC_SCHEDULE: Joi.string().default('0 0 * * *'),

    // ── FTP full-replace sync safety guards ─────────────────────────────
    // Minimum valid VINs a feed must contain before ANY write is allowed.
    SYNC_MIN_FEED_VEHICLES: Joi.number().min(1).default(1)
      .description('Minimum valid VINs required in a feed before sync writes anything'),
    // The archive pass refuses to archive more than this % of the active
    // (non-Sold) inventory in a single run. 100 disables the guard.
    SYNC_MAX_ARCHIVE_PERCENT: Joi.number().min(0).max(100).default(50)
      .description('Max % of active inventory a single sync may archive'),

    SMTP_HOST: Joi.string().allow('').description('Email server host'),
    SMTP_PORT: Joi.number().allow('').description('Email server port'),
    SMTP_SECURE: Joi.boolean().allow('').description('Email server secure'),
    SMTP_USER: Joi.string().allow('').description('Email server username'),
    SMTP_PASS: Joi.string().allow('').description('Email server password'),
    GOOGLE_CLIENT_ID: Joi.string().allow('').description('Google Client ID'),
    GOOGLE_CLIENT_SECRET: Joi.string().allow('').description('Google Client Secret'),
    GOOGLE_REDIRECT_URI: Joi.string().allow('').description('Google Redirect URI'),
    STRIPE_SECRET_KEY: Joi.string().required().description('Stripe Secret Key'),
    STRIPE_PUBLISHABLE_KEY: Joi.string().required().description('Stripe Publishable Key'),
    STRIPE_WEBHOOK_SECRET: Joi.string().allow('').description('Stripe Webhook Secret'),
    REDIS_ENABLED: Joi.boolean().default(true).description('Redis enabled toggle'),
    REDIS_HOST: Joi.string().default('127.0.0.1').description('Redis host'),
    REDIS_PORT: Joi.number().default(6379).description('Redis port'),
    REDIS_PASSWORD: Joi.string().allow('').default('').description('Redis password'),

    R2_ACCESS_KEY_ID: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('R2 Access Key'),
    R2_SECRET_ACCESS_KEY: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('R2 Secret Access Key'),
    R2_ENDPOINT: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('R2 Endpoint'),
    R2_BUCKET_PUBLIC: Joi.string().default('actionauto-public'),
    R2_BUCKET_PRIVATE: Joi.string().default('actionauto-private'),
    R2_BUCKET_FTP: Joi.string().default('actionauto-ftp'),
    R2_PUBLIC_URL: Joi.string().allow('').description('R2 Public URL'),

    CRM_JWT_SECRET: Joi.string().allow('').description('CRM JWT Secret'),
    MEMBERSHIP_DISCOUNT_SECRET: Joi.string().allow('').description('Membership discount JWT secret'),
    EMAIL_OPTOUT_SECRET: Joi.string().allow('').description('Email opt-out link JWT secret'),
    VAPID_PUBLIC_KEY: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('VAPID Public Key'),
    VAPID_PRIVATE_KEY: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('VAPID Private Key'),
    VAPID_SUBJECT: Joi.string()
      .when('NODE_ENV', { is: 'production', then: Joi.required(), otherwise: Joi.allow('') })
      .description('VAPID Subject (mailto)'),

    // Native iOS (APNs). All optional: when unset, native pushes no-op and web push still works.
    APNS_KEY_ID: Joi.string().allow('').default('').description('Apple APNs auth key id'),
    APNS_TEAM_ID: Joi.string().allow('').default('').description('Apple developer team id'),
    APNS_BUNDLE_ID: Joi.string().allow('').default('').description('iOS bundle id used as the default apns-topic'),
    APNS_PRIVATE_KEY: Joi.string().allow('').default('').description('APNs .p8 private key (PEM, escaped newlines, or base64 PEM)'),
    APNS_PRIVATE_KEY_PATH: Joi.string().allow('').default('').description('Filesystem path to the APNs .p8 private key'),
    APNS_ENV: Joi.string().valid('production', 'sandbox').empty('').default('production')
      .description('Default APNs environment; a device environment overrides this'),

    // Draft Deal Desk deals for DealersCloud credit applications received by ADF email.
    // On unless set to false, 0, off, or no. Sensitive credit fields from the email are never stored.
    DEALERS_CLOUD_CREDIT_APP_DEALS: Joi.boolean()
      .truthy('true', '1', 'yes', 'on')
      .falsy('false', '0', 'no', 'off')
      .empty('')
      .default(true),
    // Auto-submit a DealersCloud credit-app draft that already meets the desk minimum.
    // On unless set to false, 0, off, or no.
    DEALERS_CLOUD_CREDIT_APP_AUTO_SUBMIT: Joi.boolean()
      .truthy('true', '1', 'yes', 'on')
      .falsy('false', '0', 'no', 'off')
      .empty('')
      .default(true),
  })
  .unknown();

const { value: envVars, error } = envVarsSchema.prefs({ errors: { label: 'key' } }).validate(process.env);

if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

const config = {
  env: envVars.NODE_ENV,
  port: envVars.PORT,
  corsOrigin: envVars.CORS_ORIGIN,
  frontendUrl: envVars.FRONTEND_URL,
  backendUrl: envVars.BACKEND_URL,
  mongoose: {
    url: envVars.NODE_ENV === 'test' && envVars.MONGODB_URI_TEST ? envVars.MONGODB_URI_TEST : envVars.MONGODB_URI,
    leadsDbName: String(envVars.LEADS_DB_NAME || '').trim(),
    options: {
      useNewUrlParser: true,
      useUnifiedTopology: true,
    },
  },
  bcryptSaltRounds: envVars.BCRYPT_SALT_ROUNDS,
  jwt: {
    accessSecret: envVars.JWT_ACCESS_SECRET,
    accessExpiration: envVars.JWT_ACCESS_EXPIRATION,
    refreshSecret: envVars.JWT_REFRESH_SECRET,
    refreshExpiration: envVars.JWT_REFRESH_EXPIRATION,
    crmJwtSecret: envVars.CRM_JWT_SECRET,
    membershipDiscountSecret: envVars.MEMBERSHIP_DISCOUNT_SECRET || 'membership-discount-dev-secret',
    emailOptOutSecret: envVars.EMAIL_OPTOUT_SECRET || 'email-optout-dev-secret',
  },
  ftp: {
    host: envVars.DEALERSCLOUD_FTP_HOST,
    user: envVars.DEALERSCLOUD_FTP_USER,
    password: envVars.DEALERSCLOUD_FTP_PASSWORD,
    file: envVars.DEALERSCLOUD_FTP_FILE,
  },
  sync: {
    schedule: envVars.SYNC_SCHEDULE,
    minFeedVehicles: envVars.SYNC_MIN_FEED_VEHICLES,
    maxArchivePercent: envVars.SYNC_MAX_ARCHIVE_PERCENT,
  },
  email: {
    host: envVars.SMTP_HOST,
    port: envVars.SMTP_PORT,
    secure: envVars.SMTP_SECURE,
    user: envVars.SMTP_USER,
    pass: envVars.SMTP_PASS,
  },

  google: {
    clientId: envVars.GOOGLE_CLIENT_ID,
    clientSecret: envVars.GOOGLE_CLIENT_SECRET,
    redirectUri: envVars.GOOGLE_REDIRECT_URI,
  },
  stripe: {
    secretKey: envVars.STRIPE_SECRET_KEY,
    publishableKey: envVars.STRIPE_PUBLISHABLE_KEY,
    webhookSecret: envVars.STRIPE_WEBHOOK_SECRET || '',
  },
  redis: {
    enabled: envVars.REDIS_ENABLED,
    host: envVars.REDIS_HOST,
    port: envVars.REDIS_PORT,
    password: envVars.REDIS_PASSWORD || undefined,
  },
  r2: {
    accessKeyId: envVars.R2_ACCESS_KEY_ID,
    secretAccessKey: envVars.R2_SECRET_ACCESS_KEY,
    endpoint: envVars.R2_ENDPOINT,
    buckets: {
      public: envVars.R2_BUCKET_PUBLIC,
      private: envVars.R2_BUCKET_PRIVATE,
      ftp: envVars.R2_BUCKET_FTP,
    },
    publicUrl: (envVars.R2_PUBLIC_URL || '').replace(/\/$/, '').trim(),
  },
  ftpServer: {
    forceTls: envVars.FTP_FORCE_TLS,
    tlsCertPath: envVars.FTP_TLS_CERT_PATH,
    tlsKeyPath: envVars.FTP_TLS_KEY_PATH,
  },
  push: {
    vapidPublicKey: envVars.VAPID_PUBLIC_KEY,
    vapidPrivateKey: envVars.VAPID_PRIVATE_KEY,
    vapidSubject: envVars.VAPID_SUBJECT,
  },
  apns: {
    keyId: envVars.APNS_KEY_ID || '',
    teamId: envVars.APNS_TEAM_ID || '',
    bundleId: envVars.APNS_BUNDLE_ID || '',
    privateKey: envVars.APNS_PRIVATE_KEY || '',
    privateKeyPath: envVars.APNS_PRIVATE_KEY_PATH || '',
    env: envVars.APNS_ENV || 'production',
  },
};

export default config;