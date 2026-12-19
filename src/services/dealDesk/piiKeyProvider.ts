/**
 * Data-encryption keys for deal PII and webhook-secret storage.
 *
 * DEAL_PII_KEY wins when it is set. Otherwise a random 32-byte key is created
 * once, wrapped with HKDF-SHA256 keys derived from existing server secrets,
 * and stored in Mongo. The plaintext key is never logged.
 *
 * A persisted random key is used instead of deriving the data key from a
 * server secret: rotating JWT_ACCESS_SECRET (or another wrapping secret)
 * alone does not change the data key, so previously encrypted values stay
 * readable. Dual wraps let the process re-wrap after one wrapping secret
 * rotates.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import PiiEncryptionKey from '../../models/PiiEncryptionKey.model';
import logger from '../../utils/logger';

export const ENV_PII_KEY_ID = 'env';
export const AUTO_PII_KEY_ID = 'auto';
export const PII_KEY_DOC_NAME = 'deal-pii';

const WRAP_SALT = Buffer.from('suprah-pii-wrap-salt-v1', 'utf8');
const WRAP_INFO = Buffer.from('suprah-deal-pii-wrap-v1', 'utf8');

export interface PiiKeyWrap {
  wrappingKeyId: string;
  payload: string;
}

export interface PiiKeyRecord {
  keyId: string;
  wraps: PiiKeyWrap[];
}

export interface PiiKeyStore {
  read(): Promise<PiiKeyRecord | null>;
  insertIfAbsent(record: PiiKeyRecord): Promise<PiiKeyRecord>;
  updateWraps(wraps: PiiKeyWrap[]): Promise<void>;
}

export interface LoadedPiiKey {
  id: string;
  key: Buffer;
}

interface KeyState {
  encrypt: LoadedPiiKey | null;
  keys: Map<string, Buffer>;
}

let state: KeyState | null = null;
let loading: Promise<void> | null = null;
let storeOverride: PiiKeyStore | null = null;
let fullyLoaded = false;

function parseEnvKey(raw: string): Buffer {
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('DEAL_PII_KEY must be 32 bytes (64 hex chars or base64)');
  return buf;
}

function envKeyFromProcess(): LoadedPiiKey | null {
  const raw = (process.env.DEAL_PII_KEY || '').trim();
  if (!raw) return null;
  return { id: ENV_PII_KEY_ID, key: parseEnvKey(raw) };
}

function wrappingSources(): { id: string; secret: string }[] {
  const sources: { id: string; secret: string }[] = [];
  const access = (process.env.JWT_ACCESS_SECRET || '').trim();
  const refresh = (process.env.JWT_REFRESH_SECRET || '').trim();
  const crm = (process.env.CRM_JWT_SECRET || process.env.JWT_SECRET || '').trim();
  if (access) sources.push({ id: 'jwt-access', secret: access });
  if (refresh) sources.push({ id: 'jwt-refresh', secret: refresh });
  if (!sources.length && crm) sources.push({ id: 'crm-jwt', secret: crm });
  return sources;
}

function wrappingKey(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, WRAP_SALT, WRAP_INFO, 32));
}

function wrapDek(dek: Buffer, wrappingKeyId: string, secret: string): PiiKeyWrap {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', wrappingKey(secret), iv);
  const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    wrappingKeyId,
    payload: `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`,
  };
}

function unwrapDek(payload: string, secret: string): Buffer | null {
  try {
    const [version, ivB64, tagB64, ctB64] = payload.split(':');
    if (version !== 'v1' || !ivB64 || !tagB64 || !ctB64) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', wrappingKey(secret), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const dek = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
    return dek.length === 32 ? dek : null;
  } catch {
    return null;
  }
}

function currentWraps(dek: Buffer): PiiKeyWrap[] {
  return wrappingSources().map((source) => wrapDek(dek, source.id, source.secret));
}

function unwrapRecord(record: PiiKeyRecord): Buffer | null {
  const sources = new Map(wrappingSources().map((source) => [source.id, source.secret]));
  for (const wrap of record.wraps || []) {
    const secret = sources.get(wrap.wrappingKeyId);
    if (!secret) continue;
    const dek = unwrapDek(wrap.payload, secret);
    if (dek) return dek;
  }
  return null;
}

function wrapsNeedRefresh(record: PiiKeyRecord): boolean {
  const expected = new Set(wrappingSources().map((source) => source.id));
  const present = new Set((record.wraps || []).map((wrap) => wrap.wrappingKeyId));
  if (expected.size !== present.size) return true;
  for (const id of expected) if (!present.has(id)) return true;
  return false;
}

class MongoPiiKeyStore implements PiiKeyStore {
  async read(): Promise<PiiKeyRecord | null> {
    const doc = await PiiEncryptionKey.findOne({ name: PII_KEY_DOC_NAME }).lean();
    if (!doc) return null;
    return {
      keyId: typeof doc.keyId === 'string' && doc.keyId ? doc.keyId : AUTO_PII_KEY_ID,
      wraps: Array.isArray(doc.wraps) ? doc.wraps.map((wrap) => ({
        wrappingKeyId: String(wrap.wrappingKeyId || ''),
        payload: String(wrap.payload || ''),
      })) : [],
    };
  }

  async insertIfAbsent(record: PiiKeyRecord): Promise<PiiKeyRecord> {
    try {
      await PiiEncryptionKey.create({
        name: PII_KEY_DOC_NAME,
        keyId: record.keyId,
        wraps: record.wraps,
      });
      return record;
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code !== 11000) throw error;
      const existing = await this.read();
      if (!existing) throw error;
      return existing;
    }
  }

  async updateWraps(wraps: PiiKeyWrap[]): Promise<void> {
    await PiiEncryptionKey.updateOne({ name: PII_KEY_DOC_NAME }, { $set: { wraps } });
  }
}

class MemoryPiiKeyStore implements PiiKeyStore {
  private record: PiiKeyRecord | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  private serialize<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  read(): Promise<PiiKeyRecord | null> {
    return this.serialize(() => (this.record ? { keyId: this.record.keyId, wraps: [...this.record.wraps] } : null));
  }

  insertIfAbsent(record: PiiKeyRecord): Promise<PiiKeyRecord> {
    return this.serialize(() => {
      if (!this.record) this.record = { keyId: record.keyId, wraps: [...record.wraps] };
      return { keyId: this.record.keyId, wraps: [...this.record.wraps] };
    });
  }

  updateWraps(wraps: PiiKeyWrap[]): Promise<void> {
    return this.serialize(() => {
      if (this.record) this.record = { ...this.record, wraps: [...wraps] };
    });
  }
}

function mongoReady(): boolean {
  return mongoose.connection.readyState === 1;
}

function activeStore(): PiiKeyStore | null {
  if (storeOverride) return storeOverride;
  if (mongoReady()) return new MongoPiiKeyStore();
  return null;
}

async function loadAutoKey(store: PiiKeyStore): Promise<LoadedPiiKey> {
  const sources = wrappingSources();
  if (!sources.length) {
    throw new Error('PII encryption key could not be provisioned');
  }

  let record = await store.read();
  if (!record) {
    const dek = crypto.randomBytes(32);
    record = await store.insertIfAbsent({
      keyId: AUTO_PII_KEY_ID,
      wraps: currentWraps(dek),
    });
  }

  const dek = unwrapRecord(record);
  if (!dek) throw new Error('PII encryption key could not be provisioned');

  if (wrapsNeedRefresh(record)) {
    try {
      await store.updateWraps(currentWraps(dek));
    } catch (error) {
      logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[pii] Key wrap refresh failed');
    }
  }

  return { id: record.keyId || AUTO_PII_KEY_ID, key: dek };
}

async function loadState(): Promise<void> {
  const keys = new Map<string, Buffer>();
  let env: LoadedPiiKey | null = null;
  try {
    env = envKeyFromProcess();
  } catch (error) {
    state = { encrypt: null, keys };
    throw error;
  }
  if (env) keys.set(env.id, env.key);

  const store = activeStore();
  let auto: LoadedPiiKey | null = null;
  if (store) {
    const existing = await store.read();
    if (existing || !env) {
      try {
        auto = await loadAutoKey(store);
        keys.set(auto.id, auto.key);
      } catch (error) {
        if (!env) throw error;
        logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[pii] Auto key unavailable; using DEAL_PII_KEY');
      }
    }
  } else if (!env) {
    throw new Error('PII encryption key could not be provisioned');
  }

  state = {
    encrypt: env || auto,
    keys,
  };
  fullyLoaded = true;
}

export async function ensurePiiKeysReady(): Promise<void> {
  if (fullyLoaded && state?.encrypt) return;
  if (!loading) {
    loading = loadState().finally(() => {
      loading = null;
    });
  }
  await loading;
}

export function currentEncryptKey(): LoadedPiiKey | null {
  if (state?.encrypt) return state.encrypt;
  try {
    return envKeyFromProcess();
  } catch {
    return null;
  }
}

export function piiKeyById(keyId: string): Buffer | null {
  if (state?.keys.has(keyId)) return state.keys.get(keyId) || null;
  if (keyId === ENV_PII_KEY_ID) {
    try {
      return envKeyFromProcess()?.key || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function allPiiKeys(): LoadedPiiKey[] {
  const keys: LoadedPiiKey[] = [];
  if (state) {
    for (const [id, key] of state.keys) keys.push({ id, key });
    return keys;
  }
  const current = currentEncryptKey();
  return current ? [current] : [];
}

export function piiEncryptionReady(): boolean {
  try {
    return !!currentEncryptKey() || !!state?.encrypt;
  } catch {
    return false;
  }
}

/** Test helper: two overlapping first-use loads, without the in-process lock. */
export async function racePiiKeyLoadForTests(): Promise<void> {
  fullyLoaded = false;
  loading = null;
  state = null;
  await Promise.all([loadState(), loadState()]);
}

/** Test helper. Production callers do not reset this. */
export function resetPiiKeyProviderForTests(): void {
  state = null;
  loading = null;
  fullyLoaded = false;
}

export function setPiiKeyStoreForTests(store: PiiKeyStore | null): void {
  storeOverride = store;
  resetPiiKeyProviderForTests();
}

export function createMemoryPiiKeyStoreForTests(): PiiKeyStore {
  return new MemoryPiiKeyStore();
}
