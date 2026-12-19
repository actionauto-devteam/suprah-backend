/**
 * Field-level encryption for the most sensitive credit-app field (SSN)
 * and for stored webhook secrets.
 *
 * AES-256-GCM. DEAL_PII_KEY is used when set. Otherwise a key is provisioned
 * automatically. When no key is available we refuse to store the full SSN
 * and keep only the last 4 digits — never plaintext at rest.
 *
 * Ciphertext:
 *   v1:<iv>:<tag>:<ct>                 legacy values written with DEAL_PII_KEY
 *   v2:<keyId>:<iv>:<tag>:<ct>         values that record which key wrote them
 */
import crypto from 'crypto';
import {
  AUTO_PII_KEY_ID,
  ENV_PII_KEY_ID,
  allPiiKeys,
  currentEncryptKey,
  ensurePiiKeysReady,
  piiEncryptionReady,
  piiKeyById,
} from './piiKeyProvider';

export { ensurePiiKeysReady, resetPiiKeyProviderForTests } from './piiKeyProvider';

function aesEncrypt(plain: string, key: Buffer): { iv: string; tag: string; ct: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64'), tag: tag.toString('base64'), ct: ct.toString('base64') };
}

function aesDecrypt(key: Buffer, ivB64: string, tagB64: string, ctB64: string): string | null {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function piiEncryptionAvailable(): boolean {
  try {
    return piiEncryptionReady();
  } catch {
    return false;
  }
}

export function encryptPii(plain: string): string | null {
  const current = currentEncryptKey();
  if (!current) return null;
  const parts = aesEncrypt(plain, current.key);
  return `v2:${current.id}:${parts.iv}:${parts.tag}:${parts.ct}`;
}

function decryptWithKey(key: Buffer | null, ivB64: string, tagB64: string, ctB64: string): string | null {
  if (!key) return null;
  return aesDecrypt(key, ivB64, tagB64, ctB64);
}

export function decryptPii(payload?: string | null): string | null {
  if (!payload) return null;
  const parts = payload.split(':');
  if (parts[0] === 'v1') {
    const [, ivB64, tagB64, ctB64] = parts;
    if (!ivB64 || !tagB64 || !ctB64) return null;
    const envPlain = decryptWithKey(piiKeyById(ENV_PII_KEY_ID), ivB64, tagB64, ctB64);
    if (envPlain) return envPlain;
    for (const loaded of allPiiKeys()) {
      const plain = decryptWithKey(loaded.key, ivB64, tagB64, ctB64);
      if (plain) return plain;
    }
    return null;
  }
  if (parts[0] === 'v2') {
    const [, keyId, ivB64, tagB64, ctB64] = parts;
    if (!keyId || !ivB64 || !tagB64 || !ctB64) return null;
    const named = decryptWithKey(piiKeyById(keyId), ivB64, tagB64, ctB64);
    if (named) return named;
    for (const loaded of allPiiKeys()) {
      if (loaded.id === keyId) continue;
      const plain = decryptWithKey(loaded.key, ivB64, tagB64, ctB64);
      if (plain) return plain;
    }
    return null;
  }
  return null;
}

export function piiPayloadKeyId(payload?: string | null): string | null {
  if (!payload) return null;
  const parts = payload.split(':');
  if (parts[0] === 'v1') return ENV_PII_KEY_ID;
  if (parts[0] === 'v2' && parts[1]) return parts[1];
  return null;
}

export function piiNeedsReencrypt(payload?: string | null): boolean {
  const current = currentEncryptKey();
  if (!payload || !current) return false;
  return piiPayloadKeyId(payload) !== current.id;
}

export function reencryptPii(payload?: string | null): string | null {
  const plain = decryptPii(payload);
  if (!plain) return null;
  if (!piiNeedsReencrypt(payload)) return payload || null;
  return encryptPii(plain);
}

/** Normalizes "123-45-6789" → "123456789"; returns null if not 9 digits. */
export function normalizeSsn(input?: string | null): string | null {
  const digits = String(input || '').replace(/\D/g, '');
  return digits.length === 9 ? digits : null;
}

export function maskSsn(last4?: string | null): string {
  return last4 ? `•••-••-${last4}` : '';
}

export { AUTO_PII_KEY_ID, ENV_PII_KEY_ID };
