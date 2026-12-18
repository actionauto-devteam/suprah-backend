import http2 from 'http2';
import crypto from 'crypto';
import fs from 'fs';
import config from '../config';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import logger from '../utils/logger';
import { normalizePushPayload } from '../utils/pushPayload';
import { NativePushDevice, NativePushEnvironment, normalizeApnsToken } from './nativePushDevices';

const LOG_PREFIX = '[ApnsService]';
const JWT_LIFETIME_SECONDS = 50 * 60;
const REQUEST_TIMEOUT_MS = 15_000;

export interface ApnsSendResult {
  sent: number;
  failed: number;
  pruned: number;
  skipped: number;
  prunedTokens: string[];
}

interface ApnsSettings {
  keyId: string;
  teamId: string;
  bundleId: string;
  privateKey: string;
  env: NativePushEnvironment;
}

interface ApnsConfigShape {
  keyId?: string;
  teamId?: string;
  bundleId?: string;
  privateKey?: string;
  privateKeyPath?: string;
  env?: string;
}

let cachedJwt: { cacheKey: string; token: string; issuedAt: number } | null = null;
let loggedUnconfigured = false;

export function resetApnsForTests(): void {
  cachedJwt = null;
  loggedUnconfigured = false;
}

function configuredValue(configValue: unknown, envName: string): string {
  if (typeof configValue === 'string' && configValue.trim()) return configValue.trim();
  const fromEnv = process.env[envName];
  return typeof fromEnv === 'string' ? fromEnv.trim() : '';
}

export function normalizeApnsPrivateKey(raw: string): string {
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  value = value.replace(/\\n/g, '\n').trim();
  if (!value.includes('BEGIN')) {
    const decoded = Buffer.from(value, 'base64').toString('utf8').trim();
    if (decoded.includes('BEGIN')) return decoded;
  }
  return value;
}

export function loadApnsPrivateKey(options: { inline?: string; filePath?: string }): string | null {
  if (options.inline && options.inline.trim()) {
    const key = normalizeApnsPrivateKey(options.inline);
    return key.includes('BEGIN') ? key : null;
  }
  if (options.filePath && options.filePath.trim()) {
    try {
      const key = normalizeApnsPrivateKey(fs.readFileSync(options.filePath, 'utf8'));
      return key.includes('BEGIN') ? key : null;
    } catch (error) {
      logger.warn({ err: error }, `${LOG_PREFIX} Failed to read APNS_PRIVATE_KEY_PATH`);
      return null;
    }
  }
  return null;
}

function resolveSettings(): ApnsSettings | null {
  const apns = (config as { apns?: ApnsConfigShape }).apns;
  const keyId = configuredValue(apns?.keyId, 'APNS_KEY_ID');
  const teamId = configuredValue(apns?.teamId, 'APNS_TEAM_ID');
  const bundleId = configuredValue(apns?.bundleId, 'APNS_BUNDLE_ID');
  const privateKey = loadApnsPrivateKey({
    inline: configuredValue(apns?.privateKey, 'APNS_PRIVATE_KEY'),
    filePath: configuredValue(apns?.privateKeyPath, 'APNS_PRIVATE_KEY_PATH'),
  });
  if (!keyId || !teamId || !bundleId || !privateKey) return null;
  const envRaw = configuredValue(apns?.env, 'APNS_ENV');
  return {
    keyId,
    teamId,
    bundleId,
    privateKey,
    env: envRaw === 'sandbox' ? 'sandbox' : 'production',
  };
}

export function isApnsConfigured(): boolean {
  return resolveSettings() !== null;
}

function base64url(value: Buffer | string): string {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return buffer.toString('base64url');
}

export function signApnsJwt(options: {
  keyId: string;
  teamId: string;
  privateKey: string;
  issuedAt: number;
}): string {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: options.keyId }));
  const payload = base64url(JSON.stringify({ iss: options.teamId, iat: options.issuedAt }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('SHA256', Buffer.from(signingInput), {
    key: options.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64url(signature)}`;
}

function providerToken(settings: ApnsSettings, nowMs: number): string {
  const issuedAt = Math.floor(nowMs / 1000);
  const cacheKey = `${settings.keyId}|${settings.teamId}|${settings.privateKey}`;
  if (cachedJwt && cachedJwt.cacheKey === cacheKey && issuedAt - cachedJwt.issuedAt < JWT_LIFETIME_SECONDS) {
    return cachedJwt.token;
  }
  const token = signApnsJwt({
    keyId: settings.keyId,
    teamId: settings.teamId,
    privateKey: settings.privateKey,
    issuedAt,
  });
  cachedJwt = { cacheKey, token, issuedAt };
  return token;
}

export function getApnsProviderToken(nowMs = Date.now()): string | null {
  const settings = resolveSettings();
  if (!settings) return null;
  return providerToken(settings, nowMs);
}

export function apnsHost(environment: NativePushEnvironment): string {
  return environment === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
}

/** APNs collapse ids are header values of at most 64 bytes. */
export function apnsCollapseId(tag: unknown): string | undefined {
  if (typeof tag !== 'string' || !tag) return undefined;
  let sanitized = '';
  for (const char of tag) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code > 0x7e || char === '"' || char === '\\') continue;
    sanitized += char;
  }
  sanitized = sanitized.trim();
  if (!sanitized) return undefined;
  return sanitized.length <= 64 ? sanitized : sanitized.slice(0, 64);
}

export function formatApnsPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const title = typeof payload.title === 'string' ? payload.title : '';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag = typeof payload.tag === 'string' && payload.tag ? payload.tag : undefined;
  const sound = typeof payload.sound === 'string' && payload.sound.trim() ? payload.sound : 'default';
  const data = payload.data && typeof payload.data === 'object'
    ? payload.data as Record<string, unknown>
    : {};
  const dataUrl = typeof data.url === 'string' ? data.url : undefined;
  const url = typeof payload.url === 'string' && payload.url ? payload.url : dataUrl;

  const aps: Record<string, unknown> = {
    alert: { title, body },
    sound,
    'mutable-content': 1,
  };
  if (tag) aps['thread-id'] = tag;
  if (typeof payload.badge === 'number' && Number.isFinite(payload.badge)) aps.badge = payload.badge;

  const custom: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'aps') continue;
    custom[key] = value;
  }
  if (url) custom.url = url;

  return { aps, ...custom };
}

export function buildApnsHeaders(options: {
  token: string;
  jwt: string;
  topic: string;
  collapseId?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    ':method': 'POST',
    ':path': `/3/device/${options.token}`,
    authorization: `bearer ${options.jwt}`,
    'apns-topic': options.topic,
    'apns-push-type': 'alert',
    'apns-priority': '10',
  };
  if (options.collapseId) headers['apns-collapse-id'] = options.collapseId;
  return headers;
}

function noteUnconfigured(): void {
  if (loggedUnconfigured) return;
  loggedUnconfigured = true;
  logger.info(
    `${LOG_PREFIX} APNs is not configured. Set APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, and APNS_PRIVATE_KEY or APNS_PRIVATE_KEY_PATH. Native iOS pushes are skipped.`
  );
}

function isDeadToken(status: number, body: string): boolean {
  if (status === 410) return true;
  if (status !== 400) return false;
  let reason = '';
  try {
    reason = String(JSON.parse(body)?.reason || '');
  } catch {
    reason = body;
  }
  return reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic';
}

function postOnSession(
  client: http2.ClientHttp2Session,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (handler: () => void) => {
      if (settled) return;
      settled = true;
      handler();
    };

    const req = client.request(headers);
    const chunks: string[] = [];
    let status = 0;

    req.setEncoding('utf8');
    req.on('response', (responseHeaders) => {
      status = Number(responseHeaders[':status'] || 0);
    });
    req.on('data', (chunk: string) => chunks.push(chunk));
    req.on('end', () => finish(() => resolve({ status, body: chunks.join('') })));
    req.on('error', (error) => finish(() => reject(error)));
    if (typeof client.once === 'function') {
      client.once('error', (error) => finish(() => reject(error)));
    }
    if (typeof req.setTimeout === 'function') {
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        try { req.close(); } catch { /* already closed */ }
        finish(() => reject(new Error('APNs request timed out')));
      });
    }
    req.end(body);
  });
}

async function pruneNativeTokens(tokens: string[]): Promise<void> {
  const unique = [...new Set(tokens)];
  if (!unique.length) return;
  const filter = { 'nativePushDevices.token': { $in: unique } };
  const update = { $pull: { nativePushDevices: { token: { $in: unique } } } };
  await Promise.all([User, CrmUser].map(async (Model) => {
    if (typeof (Model as { updateMany?: unknown }).updateMany !== 'function') return;
    try {
      await (Model as { updateMany: Function }).updateMany(filter, update);
    } catch (error) {
      logger.warn({ err: error }, `${LOG_PREFIX} Failed to prune native push tokens`);
    }
  }));
}

const emptyResult = (): ApnsSendResult => ({ sent: 0, failed: 0, pruned: 0, skipped: 0, prunedTokens: [] });

/**
 * Deliver one alert to each device. Never throws: a missing APNs config or a
 * provider error is reported in the result so web push can still succeed.
 */
export async function sendApnsToDevices(
  devices: NativePushDevice[],
  payload: Record<string, unknown>,
): Promise<ApnsSendResult> {
  const result = emptyResult();
  if (!devices.length) return result;

  const settings = resolveSettings();
  if (!settings) {
    noteUnconfigured();
    result.skipped = devices.length;
    return result;
  }

  const normalized = normalizePushPayload(payload).payload;
  const body = JSON.stringify(formatApnsPayload(normalized));
  const collapseId = apnsCollapseId(normalized.tag);
  const jwt = providerToken(settings, Date.now());
  const sessions = new Map<string, http2.ClientHttp2Session>();
  const dead: string[] = [];

  const sessionFor = (origin: string) => {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = http2.connect(origin);
    session.on('error', () => {
      if (sessions.get(origin) === session) sessions.delete(origin);
    });
    sessions.set(origin, session);
    return session;
  };

  try {
    await Promise.allSettled(devices.map(async (device) => {
      const token = normalizeApnsToken(device.token) || device.token;
      const environment = device.environment === 'sandbox' || device.environment === 'production'
        ? device.environment
        : settings.env;
      const headers = buildApnsHeaders({
        token,
        jwt,
        topic: device.bundleId || settings.bundleId,
        collapseId,
      });
      try {
        const response = await postOnSession(sessionFor(`https://${apnsHost(environment)}`), headers, body);
        if (response.status >= 200 && response.status < 300) {
          result.sent += 1;
          return;
        }
        if (isDeadToken(response.status, response.body)) {
          dead.push(token);
          return;
        }
        result.failed += 1;
        logger.warn(
          { status: response.status, reason: response.body.slice(0, 300), tokenSuffix: token.slice(-8) },
          `${LOG_PREFIX} APNs push failed`
        );
      } catch (error) {
        result.failed += 1;
        logger.warn({ err: error, tokenSuffix: token.slice(-8) }, `${LOG_PREFIX} APNs push failed`);
      }
    }));
  } finally {
    for (const session of sessions.values()) {
      try { session.close(); } catch { /* already closed */ }
    }
  }

  if (dead.length > 0) {
    await pruneNativeTokens(dead);
    result.pruned = dead.length;
    result.prunedTokens = dead;
  }
  return result;
}
