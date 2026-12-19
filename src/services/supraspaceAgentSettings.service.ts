import mongoose from 'mongoose';
import SupraSpaceAgentConfig from '../models/SupraSpaceAgentConfig.model';
import CrmUser from '../models/CrmUser.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import AuditLog from '../models/AuditLog.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { decryptPii, encryptPii } from './dealDesk/pii';
import {
  agentBotTokenMatches,
  derivedAgentBotToken,
  getSupraSpaceAgentConfig,
} from './supraspaceAgentProtocol';
import { canManagePlan } from './planManage.util';
import Organization from '../models/Organization.model';
import User from '../models/User.model';

export const GROK_TOGGLE_DENIED = "You can't turn Grok on or off for this dealership.";
export const GROK_CONFIG_DENIED = "Only people who can manage this dealership's billing can change its Grok settings.";

export interface GrokToggleUser {
  id: string;
  name: string;
  email: string;
}

export interface PublicAgentConfig {
  webhookUrl: string;
  enabled: boolean;
  hasSecret: boolean;
  grokToggleUserIds: string[];
  grokToggleUsers: GrokToggleUser[];
  updatedBy: { id: string; name: string } | null;
  updatedAt: string | null;
}

export interface AgentWebhookDelivery {
  url: string;
  secret: string;
  active: boolean;
}

function idOf(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const record = value as { _id?: unknown; toString?: () => string };
    // Mongoose/bson ObjectId._id returns itself; recursing would overflow the stack.
    if (record._id && record._id !== value) return idOf(record._id);
    if (typeof record.toString === 'function') {
      const text = record.toString();
      if (text && text !== '[object Object]') return text;
    }
  }
  return '';
}

function warnLookup(error: unknown, message: string): void {
  logger.warn({ error }, message);
}

/** When a billing lookup fails, still allow a CRM admin or the org owner. */
function billingLookupFallback(user: any, org?: { ownerId?: unknown } | null): boolean {
  if (user?.role === 'admin') return true;
  const userId = idOf(user?._id);
  const ownerId = idOf(org?.ownerId);
  return Boolean(userId && ownerId && userId === ownerId);
}

/** https URL for storage. Empty string clears it. null means the value is not a usable https URL. */
export function httpsWebhookUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function parseGrokToggleEnv(raw: string | undefined): string[] {
  return String(raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function toPublicAgentConfig(doc: {
  webhookUrl?: unknown;
  webhookSecretCiphertext?: unknown;
  enabled?: unknown;
  grokToggleUserIds?: unknown;
  updatedById?: unknown;
  updatedByName?: unknown;
  updatedAt?: unknown;
} | null, users: GrokToggleUser[] = []): PublicAgentConfig {
  if (!doc) {
    return {
      webhookUrl: '',
      enabled: false,
      hasSecret: false,
      grokToggleUserIds: [],
      grokToggleUsers: [],
      updatedBy: null,
      updatedAt: null,
    };
  }
  const updatedById = idOf(doc.updatedById);
  const updatedAt = doc.updatedAt ? new Date(doc.updatedAt as string | number | Date) : null;
  const grokToggleUserIds = Array.isArray(doc.grokToggleUserIds)
    ? doc.grokToggleUserIds.map(idOf).filter(Boolean)
    : [];
  return {
    webhookUrl: typeof doc.webhookUrl === 'string' ? doc.webhookUrl : '',
    enabled: doc.enabled === true,
    hasSecret: typeof doc.webhookSecretCiphertext === 'string' && doc.webhookSecretCiphertext.length > 0,
    grokToggleUserIds,
    grokToggleUsers: users,
    updatedBy: updatedById
      ? { id: updatedById, name: typeof doc.updatedByName === 'string' ? doc.updatedByName : '' }
      : null,
    updatedAt: updatedAt && !Number.isNaN(updatedAt.getTime()) ? updatedAt.toISOString() : null,
  };
}

async function storedToggleIds(organizationId: string): Promise<string[]> {
  const doc = await SupraSpaceAgentConfig.findOne({ organizationId }).select('grokToggleUserIds').lean();
  return Array.isArray(doc?.grokToggleUserIds) ? doc.grokToggleUserIds.map(idOf).filter(Boolean) : [];
}

async function envToggleIds(organizationId: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const tokens = parseGrokToggleEnv(env.SUPRASPACE_GROK_TOGGLE_USERS);
  if (!tokens.length || !organizationId) return [];
  const ids = tokens.filter((token) => mongoose.isValidObjectId(token));
  const emails = tokens.filter((token) => token.includes('@')).map((token) => token.toLowerCase());
  const or: Record<string, unknown>[] = [];
  if (ids.length) or.push({ _id: { $in: ids } });
  if (emails.length) or.push({ email: { $in: emails } });
  if (!or.length) return [];
  const people = await CrmUser.find({
    organizationId,
    isBot: { $ne: true },
    $or: or,
  }).select('_id').lean();
  return people.map((person) => idOf((person as { _id?: unknown })._id)).filter(Boolean);
}

/**
 * Same people who can buy or change this dealership's plan: its owner and its admins.
 * `canManagePlan` in plan billing. A CRM admin counts as an org admin. The owner is
 * matched through their website account in this same organization.
 */
export async function userCanManageOrgBilling(user: any): Promise<boolean> {
  const organizationId = idOf(user?.organizationId);
  if (!organizationId || !mongoose.isValidObjectId(organizationId)) return false;

  let org: { ownerId?: unknown } | null = null;
  try {
    org = await Organization.findById(organizationId).select('ownerId').lean();
  } catch (error) {
    warnLookup(error, '[SupraSpace] Organization billing lookup failed');
    return billingLookupFallback(user, null);
  }
  if (!org) return false;

  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  let account: { _id?: unknown; role?: string } | null = null;
  if (email) {
    try {
      account = await User.findOne({ email, organizationId }).select('_id role').lean() as {
        _id?: unknown;
        role?: string;
      } | null;
    } catch (error) {
      warnLookup(error, '[SupraSpace] Website account billing lookup failed');
      return billingLookupFallback(user, org);
    }
  }
  const accountRole = account?.role;
  return canManagePlan(
    {
      _id: account?._id || user?._id,
      role: accountRole || (user?.role === 'admin' ? 'admin' : 'employee'),
    },
    user?.role === 'admin' ? 'admin' : undefined,
    org,
  );
}

/** Saved ids for this organization win. An empty list falls back to billing managers and the env bootstrap. */
export async function userCanToggleGrok(user: any, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const userId = idOf(user?._id);
    const organizationId = idOf(user?.organizationId);
    if (!userId || !organizationId) return false;

    let stored: string[] = [];
    try {
      stored = await storedToggleIds(organizationId);
    } catch (error) {
      warnLookup(error, '[SupraSpace] Grok toggle list lookup failed');
    }
    if (stored.length) return stored.includes(userId);

    try {
      if ((await envToggleIds(organizationId, env)).includes(userId)) return true;
    } catch (error) {
      warnLookup(error, '[SupraSpace] Grok env toggle lookup failed');
    }
    return await userCanManageOrgBilling(user);
  } catch (error) {
    warnLookup(error, '[SupraSpace] Grok toggle permission failed');
    return false;
  }
}

/** Billing managers of this organization edit its agent config. The request org is the user's org. */
export async function userCanEditAgentConfig(user: any): Promise<boolean> {
  return userCanManageOrgBilling(user);
}

export function assertGrokPermission(allowed: boolean): void {
  if (!allowed) throw new ApiError(403, GROK_TOGGLE_DENIED);
}

async function toggleUsers(ids: string[], organizationId: string): Promise<GrokToggleUser[]> {
  if (!ids.length) return [];
  const people = await CrmUser.find({
    _id: { $in: ids },
    organizationId,
  }).select('fullName email').lean();
  const byId = new Map(people.map((person) => {
    const row = person as { _id?: unknown; fullName?: string; email?: string };
    return [idOf(row._id), row] as const;
  }));
  return ids.map((id) => {
    const person = byId.get(id);
    return {
      id,
      name: person?.fullName || '',
      email: person?.email || '',
    };
  });
}

async function presentStoredConfig(doc: Parameters<typeof toPublicAgentConfig>[0], organizationId: string): Promise<PublicAgentConfig> {
  const base = toPublicAgentConfig(doc);
  return { ...base, grokToggleUsers: await toggleUsers(base.grokToggleUserIds, organizationId) };
}

function decryptStoredSecret(ciphertext: unknown): string {
  if (typeof ciphertext !== 'string' || !ciphertext) return '';
  try {
    return decryptPii(ciphertext) || '';
  } catch {
    return '';
  }
}

export async function getPublicAgentConfig(organizationId: string): Promise<PublicAgentConfig> {
  const doc = await SupraSpaceAgentConfig.findOne({ organizationId }).lean();
  return presentStoredConfig(doc, organizationId);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function searchOrgUsers(organizationId: string, rawQuery: unknown): Promise<GrokToggleUser[]> {
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!query) return [];
  const pattern = new RegExp(escapeRegex(query).slice(0, 80), 'i');
  const people = await CrmUser.find({
    organizationId,
    isBot: { $ne: true },
    isActive: { $ne: false },
    $or: [{ fullName: pattern }, { email: pattern }],
  }).select('fullName email').limit(20).lean();
  return people.map((person) => {
    const row = person as { _id?: unknown; fullName?: string; email?: string };
    return { id: idOf(row._id), name: row.fullName || '', email: row.email || '' };
  });
}

async function toggleIdsFromInput(organizationId: string, raw: unknown, existing: string[]): Promise<string[]> {
  if (raw === undefined) return existing;
  if (!Array.isArray(raw) || raw.length > 50 || raw.some((id) => typeof id !== 'string' || !mongoose.isValidObjectId(id))) {
    throw new ApiError(400, 'grokToggleUserIds must be user ids from this dealership');
  }
  const ids = [...new Set(raw)];
  if (!ids.length) return [];
  const count = await CrmUser.countDocuments({
    _id: { $in: ids },
    organizationId,
    isBot: { $ne: true },
  });
  if (count !== ids.length) throw new ApiError(400, 'grokToggleUserIds must be user ids from this dealership');
  return ids;
}

export async function saveAgentConfig(input: {
  organizationId: string;
  actorId: string;
  actorName: string;
  webhookUrl?: unknown;
  webhookSecret?: unknown;
  enabled: boolean;
  grokToggleUserIds?: unknown;
}): Promise<PublicAgentConfig> {
  if (typeof input.enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
  const webhookUrl = input.webhookUrl === undefined ? undefined : httpsWebhookUrl(input.webhookUrl);
  if (webhookUrl === null) throw new ApiError(400, 'Webhook URL must be an https URL');

  const existing = await SupraSpaceAgentConfig.findOne({ organizationId: input.organizationId });
  let ciphertext = existing?.webhookSecretCiphertext || '';
  let secretChanged = false;
  if (input.webhookSecret !== undefined) {
    if (typeof input.webhookSecret !== 'string') throw new ApiError(400, 'Webhook secret must be a string');
    const secret = input.webhookSecret.trim();
    if (!secret) {
      ciphertext = '';
      secretChanged = Boolean(existing?.webhookSecretCiphertext);
    } else {
      if (secret.length > 512) throw new ApiError(400, 'Webhook secret is too long');
      const encrypted = encryptPii(secret);
      if (!encrypted) throw new ApiError(503, 'Webhook secret storage is not configured');
      ciphertext = encrypted;
      secretChanged = true;
    }
  }

  const nextUrl = webhookUrl === undefined ? (existing?.webhookUrl || '') : webhookUrl;
  const existingIds = Array.isArray(existing?.grokToggleUserIds) ? existing.grokToggleUserIds.map(idOf).filter(Boolean) : [];
  const nextIds = await toggleIdsFromInput(input.organizationId, input.grokToggleUserIds, existingIds);
  const name = input.actorName.trim().slice(0, 200) || 'Someone';
  const saved = await SupraSpaceAgentConfig.findOneAndUpdate(
    { organizationId: input.organizationId },
    {
      $set: {
        webhookUrl: nextUrl,
        webhookSecretCiphertext: ciphertext,
        enabled: input.enabled,
        grokToggleUserIds: nextIds,
        updatedById: input.actorId,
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
      reason: 'SupraSpace agent webhook settings changed',
      performedBy: input.actorId,
      organizationId: input.organizationId,
      changes: {
        webhookUrl: nextUrl,
        enabled: input.enabled,
        secretChanged,
        grokToggleUserIds: nextIds,
      },
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[SupraSpaceAgent] Settings audit failed');
  }

  return presentStoredConfig(saved, input.organizationId);
}

export async function channelOrganizationId(channelId: string, conversation?: any): Promise<string> {
  const memberIds = [
    idOf(conversation?.createdBy),
    ...(Array.isArray(conversation?.members) ? conversation.members.map(idOf) : []),
  ].filter(Boolean);
  let ids = memberIds;
  if (!ids.length && channelId) {
    const loaded = await SupraSpaceConversation.findById(channelId).select('members createdBy').lean();
    ids = [idOf(loaded?.createdBy), ...((loaded?.members || []).map(idOf))].filter(Boolean);
  }
  if (!ids.length) return '';
  const person = await CrmUser.findOne({
    _id: { $in: ids },
    organizationId: { $ne: null },
    isBot: { $ne: true },
  }).select('organizationId').lean();
  return idOf((person as { organizationId?: unknown } | null)?.organizationId);
}

/** Env URL and secret win over the org record. The feature flag still disables delivery. */
export async function resolveAgentWebhookDelivery(input: {
  organizationId?: string;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<AgentWebhookDelivery> {
  const config = getSupraSpaceAgentConfig(input.env);
  if (!config.enabled) return { url: '', secret: '', active: false };
  if (config.url && config.secret) return { url: config.url, secret: config.secret, active: true };

  const organizationId = input.organizationId || '';
  const stored = organizationId
    ? await SupraSpaceAgentConfig.findOne({ organizationId }).lean()
    : null;
  const url = config.url || (typeof stored?.webhookUrl === 'string' ? stored.webhookUrl : '');
  const secret = config.secret || decryptStoredSecret(stored?.webhookSecretCiphertext);
  const active = Boolean(url && secret && stored?.enabled === true);
  return { url, secret, active };
}

export async function resolveAgentWebhookDeliveryForChannel(
  channelId: string,
  conversation?: any,
): Promise<AgentWebhookDelivery> {
  const config = getSupraSpaceAgentConfig();
  if (!config.enabled) return { url: '', secret: '', active: false };
  if (config.url && config.secret) return { url: config.url, secret: config.secret, active: true };
  const organizationId = await channelOrganizationId(channelId, conversation);
  return resolveAgentWebhookDelivery({ organizationId });
}

/** Explicit bot token, or hex HMAC of the configured webhook secret. */
export async function agentRequestIsAuthorized(authorization: unknown): Promise<'ok' | 'unconfigured' | 'rejected'> {
  const envToken = getSupraSpaceAgentConfig().botToken;
  if (envToken) return agentBotTokenMatches(authorization, envToken) ? 'ok' : 'rejected';

  const candidates: string[] = [];
  const envSecret = getSupraSpaceAgentConfig().secret;
  if (envSecret) candidates.push(derivedAgentBotToken(envSecret));
  if (!envSecret) {
    const stored = await SupraSpaceAgentConfig.find({
      webhookSecretCiphertext: { $nin: ['', null] },
    }).select('webhookSecretCiphertext').lean();
    for (const doc of stored) {
      const secret = decryptStoredSecret(doc.webhookSecretCiphertext);
      if (secret) candidates.push(derivedAgentBotToken(secret));
    }
  }
  if (!candidates.length) return 'unconfigured';
  let accepted = false;
  for (const candidate of candidates) {
    if (agentBotTokenMatches(authorization, candidate)) accepted = true;
  }
  return accepted ? 'ok' : 'rejected';
}

export function assertOrganizationId(value: unknown): string {
  const id = idOf(value);
  if (!id || !mongoose.isValidObjectId(id)) throw new ApiError(403, 'Your account is not linked to an organization');
  return id;
}
