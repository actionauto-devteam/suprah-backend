import mongoose from 'mongoose';
import ExternalRepWebhookConfig, {
  EXTERNAL_REP_WEBHOOK_EVENTS,
  ExternalRepWebhookEvent,
} from '../models/ExternalRepWebhookConfig.model';
import AuditLog from '../models/AuditLog.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { envEnabled } from '../utils/envFlag';
import { decryptPii, encryptPii, ensurePiiKeysReady, reencryptPii } from './dealDesk/pii';
import { httpsWebhookUrl } from './supraspaceAgentSettings.service';

export const EXTERNAL_REP_WEBHOOK_KILL_SWITCH = 'EXTERNAL_REP_WEBHOOK_ENABLED';

export interface PublicExternalRepWebhookConfig {
  enabled: boolean;
  url: string;
  hasSecret: boolean;
  events: ExternalRepWebhookEvent[];
  killSwitchOn: boolean;
  updatedBy: { id: string; name: string } | null;
  updatedAt: string | null;
}

export interface ExternalRepWebhookDelivery {
  url: string;
  secret: string;
  events: ExternalRepWebhookEvent[];
  active: boolean;
}

const DEFAULT_EVENTS: ExternalRepWebhookEvent[] = ['new_lead', 'customer_reply', 'handoff'];

function idOf(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const record = value as { _id?: unknown; toString?: () => string };
    if (record._id && record._id !== value) return idOf(record._id);
    if (typeof record.toString === 'function') {
      const text = record.toString();
      if (text && text !== '[object Object]') return text;
    }
  }
  return '';
}

export function externalRepWebhookKillSwitchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return envEnabled(EXTERNAL_REP_WEBHOOK_KILL_SWITCH);
}

function parseEvents(raw: unknown, fallback: ExternalRepWebhookEvent[]): ExternalRepWebhookEvent[] {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw)) throw new ApiError(400, 'events must be an array');
  const allowed = new Set<string>(EXTERNAL_REP_WEBHOOK_EVENTS);
  const events = [...new Set(raw.map((item) => String(item)))];
  if (!events.length || events.some((item) => !allowed.has(item))) {
    throw new ApiError(400, 'events must be new_lead, customer_reply, handoff, or test');
  }
  return events as ExternalRepWebhookEvent[];
}

export function toPublicExternalRepWebhookConfig(doc: {
  enabled?: unknown;
  url?: unknown;
  secretCiphertext?: unknown;
  events?: unknown;
  updatedById?: unknown;
  updatedByName?: unknown;
  updatedAt?: unknown;
} | null): PublicExternalRepWebhookConfig {
  const events = Array.isArray(doc?.events)
    ? (doc!.events.filter((item) => (EXTERNAL_REP_WEBHOOK_EVENTS as readonly string[]).includes(String(item))) as ExternalRepWebhookEvent[])
    : DEFAULT_EVENTS;
  const updatedById = idOf(doc?.updatedById);
  const updatedAt = doc?.updatedAt ? new Date(doc.updatedAt as string | number | Date) : null;
  return {
    enabled: doc?.enabled === true,
    url: typeof doc?.url === 'string' ? doc.url : '',
    hasSecret: typeof doc?.secretCiphertext === 'string' && doc.secretCiphertext.length > 0,
    events: events.length ? events : DEFAULT_EVENTS,
    killSwitchOn: externalRepWebhookKillSwitchOn(),
    updatedBy: updatedById
      ? { id: updatedById, name: typeof doc?.updatedByName === 'string' ? doc.updatedByName : '' }
      : null,
    updatedAt: updatedAt && !Number.isNaN(updatedAt.getTime()) ? updatedAt.toISOString() : null,
  };
}

export async function getPublicExternalRepWebhookConfig(organizationId: string): Promise<PublicExternalRepWebhookConfig> {
  const doc = await ExternalRepWebhookConfig.findOne({ organizationId }).lean();
  return toPublicExternalRepWebhookConfig(doc);
}

async function encryptSecretOrThrow(secret: string): Promise<string> {
  try {
    await ensurePiiKeysReady();
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[ExternalRep] Secret storage key unavailable');
    throw new ApiError(503, 'Webhook secret storage could not be provisioned');
  }
  const encrypted = encryptPii(secret);
  if (!encrypted) throw new ApiError(503, 'Webhook secret storage could not be provisioned');
  return encrypted;
}

function decryptStoredSecret(ciphertext: unknown): string {
  if (typeof ciphertext !== 'string' || !ciphertext) return '';
  try {
    return decryptPii(ciphertext) || '';
  } catch {
    return '';
  }
}

export async function saveExternalRepWebhookConfig(input: {
  organizationId: string;
  actorId: string;
  actorName: string;
  enabled?: unknown;
  url?: unknown;
  secret?: unknown;
  events?: unknown;
}): Promise<PublicExternalRepWebhookConfig> {
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new ApiError(400, 'enabled must be true or false');
  }
  const url = input.url === undefined ? undefined : httpsWebhookUrl(input.url);
  if (url === null) throw new ApiError(400, 'Webhook URL must be an https URL');

  const existing = await ExternalRepWebhookConfig.findOne({ organizationId: input.organizationId });
  let ciphertext = existing?.secretCiphertext || '';
  let secretChanged = false;
  if (input.secret !== undefined) {
    if (typeof input.secret !== 'string') throw new ApiError(400, 'Webhook secret must be a string');
    const secret = input.secret.trim();
    if (!secret) {
      ciphertext = '';
      secretChanged = Boolean(existing?.secretCiphertext);
    } else {
      if (secret.length > 512) throw new ApiError(400, 'Webhook secret is too long');
      ciphertext = await encryptSecretOrThrow(secret);
      secretChanged = true;
    }
  }

  const nextUrl = url === undefined ? (existing?.url || '') : url;
  const nextEnabled = input.enabled === undefined ? existing?.enabled === true : input.enabled;
  const nextEvents = parseEvents(input.events, existing?.events?.length ? existing.events : DEFAULT_EVENTS);
  if (nextEnabled && (!nextUrl || !ciphertext)) {
    throw new ApiError(400, 'Enable the webhook only after a URL and secret are saved');
  }

  const name = input.actorName.trim().slice(0, 200) || 'Someone';
  const saved = await ExternalRepWebhookConfig.findOneAndUpdate(
    { organizationId: input.organizationId },
    {
      $set: {
        enabled: nextEnabled,
        url: nextUrl,
        secretCiphertext: ciphertext,
        events: nextEvents,
        updatedById: mongoose.isValidObjectId(input.actorId) ? input.actorId : null,
        updatedByName: name,
      },
      $setOnInsert: { organizationId: input.organizationId },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean();

  try {
    await AuditLog.create({
      entityType: 'Organization',
      entityId: input.organizationId,
      action: 'UPDATE',
      reason: 'External rep webhook settings changed',
      performedBy: input.actorId,
      organizationId: input.organizationId,
      changes: {
        enabled: nextEnabled,
        url: nextUrl,
        events: nextEvents,
        secretChanged,
      },
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[ExternalRep] Settings audit failed');
  }

  return toPublicExternalRepWebhookConfig(saved);
}

export async function resolveExternalRepWebhookDelivery(organizationId: string): Promise<ExternalRepWebhookDelivery> {
  if (!externalRepWebhookKillSwitchOn()) {
    return { url: '', secret: '', events: DEFAULT_EVENTS, active: false };
  }
  const stored = await ExternalRepWebhookConfig.findOne({ organizationId }).lean();
  if (!stored || stored.enabled !== true) {
    return { url: '', secret: '', events: DEFAULT_EVENTS, active: false };
  }
  const url = typeof stored.url === 'string' ? stored.url : '';
  try {
    await ensurePiiKeysReady();
  } catch {
    return { url: '', secret: '', events: DEFAULT_EVENTS, active: false };
  }
  const secret = decryptStoredSecret(stored.secretCiphertext);
  if (secret && stored.secretCiphertext) {
    const next = reencryptPii(stored.secretCiphertext);
    if (next && next !== stored.secretCiphertext) {
      await ExternalRepWebhookConfig.updateOne(
        { organizationId },
        { $set: { secretCiphertext: next } },
      ).catch(() => undefined);
    }
  }
  const events = Array.isArray(stored.events) && stored.events.length
    ? stored.events
    : DEFAULT_EVENTS;
  return { url, secret, events, active: Boolean(url && secret) };
}
