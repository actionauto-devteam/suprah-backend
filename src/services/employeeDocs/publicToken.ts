import crypto from 'crypto';
import { decryptPii, encryptPii, ensurePiiKeysReady } from '../dealDesk/pii';
import { ApiError } from '../../utils/ApiError';

export const DEFAULT_PUBLIC_TOKEN_DAYS = 14;
export const MIN_PUBLIC_TOKEN_DAYS = 1;
export const MAX_PUBLIC_TOKEN_DAYS = 90;

export function clampExpiresInDays(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_PUBLIC_TOKEN_DAYS;
  return Math.min(MAX_PUBLIC_TOKEN_DAYS, Math.max(MIN_PUBLIC_TOKEN_DAYS, Math.round(parsed)));
}

export function generatePublicToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashPublicToken(token: string): string {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
}

export async function encryptPublicToken(token: string): Promise<string> {
  await ensurePiiKeysReady();
  const encrypted = encryptPii(token);
  if (!encrypted) throw new ApiError(500, 'Signing links cannot be stored without encryption.');
  return encrypted;
}

export async function decryptPublicToken(payload?: string | null): Promise<string | null> {
  await ensurePiiKeysReady();
  return decryptPii(payload);
}

export function frontendBaseUrl(): string {
  const raw = String(process.env.FRONTEND_URL || process.env.CLIENT_URL || 'https://www.suprah-app.com').trim();
  return raw.replace(/\/+$/, '') || 'https://www.suprah-app.com';
}

export function signingUrlForToken(token: string): string {
  return `${frontendBaseUrl()}/sign-document/${encodeURIComponent(token)}`;
}

export function managerApprovalUrlForToken(token: string): string {
  return `${frontendBaseUrl()}/manager-approval/${encodeURIComponent(token)}`;
}

export function publicTokenExpiry(days = DEFAULT_PUBLIC_TOKEN_DAYS, from = new Date()): Date {
  return new Date(from.getTime() + clampExpiresInDays(days) * 24 * 60 * 60 * 1000);
}

export function isPublicTokenExpired(expiresAt?: Date | null, now = new Date()): boolean {
  if (!expiresAt) return true;
  return expiresAt.getTime() <= now.getTime();
}
