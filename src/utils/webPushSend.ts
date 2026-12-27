import type { RequestOptions } from 'web-push';
import { deriveWebPushTopic } from './pushPayload';

export const DEFAULT_WEB_PUSH_TTL_SECONDS = 86400;
export const DEFAULT_WEB_PUSH_TIMEOUT_MS = 15_000;
export const APPLE_WEB_PUSH_TOPIC_MAX = 32;
const BASE64URL_TOPIC = /^[A-Za-z0-9_-]{1,32}$/;

export type WebPushUrgency = 'very-low' | 'low' | 'normal' | 'high';

export type WebPushSendOptionInput = {
  ttlSeconds?: number;
  timeoutMs?: number;
  topic?: string;
  urgency?: string;
};

function numericTtl(ttlSeconds?: number): number {
  const ttl = Number(ttlSeconds);
  if (Number.isInteger(ttl) && ttl >= 0 && ttl <= DEFAULT_WEB_PUSH_TTL_SECONDS) return ttl;
  return DEFAULT_WEB_PUSH_TTL_SECONDS;
}

function numericTimeout(timeoutMs?: number): number {
  const timeout = Number(timeoutMs);
  if (Number.isFinite(timeout) && timeout > 0) return Math.round(timeout);
  return DEFAULT_WEB_PUSH_TIMEOUT_MS;
}

/** Apple accepts only `high` or `normal` for user-visible Web Push. */
export function normalizeWebPushUrgency(urgency?: string): 'high' | 'normal' {
  return urgency === 'normal' ? 'normal' : 'high';
}

/**
 * RFC 8030 Topic must be <= 32 URL/filename-safe characters.
 * Apple's web.push.apple.com rejects anything else with HTTP 400.
 */
export function sanitizeWebPushTopic(topic?: string | null): string | undefined {
  const value = String(topic ?? '').trim();
  if (!value) return undefined;
  if (BASE64URL_TOPIC.test(value)) return value;
  return deriveWebPushTopic(value).slice(0, APPLE_WEB_PUSH_TOPIC_MAX);
}

/**
 * web-push options that Apple Web Push (`web.push.apple.com`) accepts:
 * numeric TTL, high/normal urgency, and a base64url topic of at most 32 chars.
 */
export function buildWebPushSendOptions(input: WebPushSendOptionInput = {}): RequestOptions {
  const topic = sanitizeWebPushTopic(input.topic);
  return {
    TTL: numericTtl(input.ttlSeconds),
    urgency: normalizeWebPushUrgency(input.urgency),
    timeout: numericTimeout(input.timeoutMs),
    ...(topic ? { topic } : {}),
  };
}

export function safeEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'invalid-endpoint';
  }
}

function sanitizeErrorText(value: unknown, maxLength = 500): string {
  const text = String(value ?? '')
    .replace(/("?(?:auth|p256dh|vapidPrivateKey|privateKey|authorization)"?\s*[:=]\s*"?)[^"',\s}]+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

export type SanitizedWebPushError = {
  endpointHost: string;
  statusCode: number | null;
  reason: string;
  body: string;
  message: string;
};

export function sanitizeWebPushError(error: any, endpoint: string): SanitizedWebPushError {
  const statusCode = Number.isInteger(error?.statusCode) ? Number(error.statusCode) : null;
  const body = sanitizeErrorText(error?.body);
  const message = sanitizeErrorText(error?.message || error);
  const reason = [statusCode ? `HTTP ${statusCode}` : null, body || message || 'Push send failed']
    .filter(Boolean)
    .join(': ');
  return {
    endpointHost: safeEndpointHost(endpoint),
    statusCode,
    reason,
    body,
    message,
  };
}

export function isExpiredPushEndpoint(statusCode: number | null | undefined): boolean {
  return statusCode === 404 || statusCode === 410;
}
