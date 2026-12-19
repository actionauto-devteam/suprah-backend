import mongoose from 'mongoose';
import {
  AUTO_PII_KEY_ID,
  ENV_PII_KEY_ID,
  createMemoryPiiKeyStoreForTests,
  ensurePiiKeysReady,
  racePiiKeyLoadForTests,
  resetPiiKeyProviderForTests,
  setPiiKeyStoreForTests,
} from '../../src/services/dealDesk/piiKeyProvider';
import { decryptPii, encryptPii } from '../../src/services/dealDesk/pii';
import PiiEncryptionKey from '../../src/models/PiiEncryptionKey.model';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';

describe('PII key provider', () => {
  const originalEnvKey = process.env.DEAL_PII_KEY;
  const originalAccess = process.env.JWT_ACCESS_SECRET;
  const originalRefresh = process.env.JWT_REFRESH_SECRET;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
      await mongoose.connect(TEST_URI);
    }
    await PiiEncryptionKey.syncIndexes();
  });

  afterAll(async () => {
    setPiiKeyStoreForTests(null);
    resetPiiKeyProviderForTests();
    if (originalEnvKey === undefined) delete process.env.DEAL_PII_KEY;
    else process.env.DEAL_PII_KEY = originalEnvKey;
    if (originalAccess === undefined) delete process.env.JWT_ACCESS_SECRET;
    else process.env.JWT_ACCESS_SECRET = originalAccess;
    if (originalRefresh === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = originalRefresh;
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  beforeEach(async () => {
    delete process.env.DEAL_PII_KEY;
    process.env.JWT_ACCESS_SECRET = originalAccess || 'unit-access-not-for-production';
    process.env.JWT_REFRESH_SECRET = originalRefresh || 'unit-refresh-not-for-production';
    setPiiKeyStoreForTests(null);
    resetPiiKeyProviderForTests();
    await PiiEncryptionKey.deleteMany({});
  });

  it('provisions a key on a fresh database and reuses it after a restart', async () => {
    await ensurePiiKeysReady();
    const first = encryptPii('secret-value');
    expect(first).toMatch(new RegExp(`^v2:${AUTO_PII_KEY_ID}:`));
    expect(await PiiEncryptionKey.countDocuments({ name: 'deal-pii' })).toBe(1);
    const stored = await PiiEncryptionKey.findOne({ name: 'deal-pii' }).lean();
    expect(JSON.stringify(stored)).not.toContain('secret-value');
    expect(stored?.wraps?.length).toBeGreaterThan(0);
    for (const wrap of stored?.wraps || []) {
      expect(wrap.payload.startsWith('v1:')).toBe(true);
    }

    resetPiiKeyProviderForTests();
    await ensurePiiKeysReady();
    expect(decryptPii(first)).toBe('secret-value');
    expect(await PiiEncryptionKey.countDocuments({ name: 'deal-pii' })).toBe(1);
  });

  it('lets concurrent first-use callers share one persisted key', async () => {
    resetPiiKeyProviderForTests();
    await PiiEncryptionKey.deleteMany({});
    await racePiiKeyLoadForTests();
    expect(await PiiEncryptionKey.countDocuments({ name: 'deal-pii' })).toBe(1);
    const ciphertext = encryptPii('race-secret');
    resetPiiKeyProviderForTests();
    await ensurePiiKeysReady();
    expect(decryptPii(ciphertext)).toBe('race-secret');
  });

  it('prefers DEAL_PII_KEY for new writes and still decrypts auto-key values', async () => {
    await ensurePiiKeysReady();
    const autoCipher = encryptPii('from-auto');
    expect(autoCipher?.startsWith(`v2:${AUTO_PII_KEY_ID}:`)).toBe(true);

    process.env.DEAL_PII_KEY = 'ab'.repeat(32);
    resetPiiKeyProviderForTests();
    await ensurePiiKeysReady();
    const envCipher = encryptPii('from-env');
    expect(envCipher?.startsWith(`v2:${ENV_PII_KEY_ID}:`)).toBe(true);
    expect(decryptPii(autoCipher)).toBe('from-auto');
    expect(decryptPii(envCipher)).toBe('from-env');
  });

  it('decrypts a legacy v1 value written with DEAL_PII_KEY', async () => {
    process.env.DEAL_PII_KEY = 'cd'.repeat(32);
    resetPiiKeyProviderForTests();
    await ensurePiiKeysReady();
    const crypto = require('crypto') as typeof import('crypto');
    const key = Buffer.from(process.env.DEAL_PII_KEY, 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update('legacy-ssn', 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const legacy = `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
    expect(decryptPii(legacy)).toBe('legacy-ssn');
  });

  it('still unwraps the auto key after one wrapping secret rotates', async () => {
    await ensurePiiKeysReady();
    const ciphertext = encryptPii('survive-rotation');
    process.env.JWT_ACCESS_SECRET = 'rotated-access-secret-not-for-production';
    resetPiiKeyProviderForTests();
    await ensurePiiKeysReady();
    expect(decryptPii(ciphertext)).toBe('survive-rotation');
  });

  it('reuses an in-memory store across a simulated restart', async () => {
    const store = createMemoryPiiKeyStoreForTests();
    setPiiKeyStoreForTests(store);
    await ensurePiiKeysReady();
    const ciphertext = encryptPii('memory-secret');
    resetPiiKeyProviderForTests();
    setPiiKeyStoreForTests(store);
    await ensurePiiKeysReady();
    expect(decryptPii(ciphertext)).toBe('memory-secret');
  });
});
