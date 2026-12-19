import mongoose from 'mongoose';
import SupraSpaceAgentConfig from '../models/SupraSpaceAgentConfig.model';
import CrmUser from '../models/CrmUser.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import AuditLog from '../models/AuditLog.model';
import SystemConfig from '../models/SystemConfig.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { decryptPii, encryptPii, ensurePiiKeysReady, reencryptPii } from './dealDesk/pii';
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
export const GROK_PLATFORM_CONFIG_DENIED = 'Only a platform super admin can change the default Grok webhook.';
export const PLATFORM_AGENT_CONFIG_KEY = 'supraspaceAgentWebhook';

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
  scope: 'organization' | 'platform';
  platformDefaultActive: boolean;
  inheritsPlatformDefault: boolean;
  hideWebhookFields: boolean;
  canEditWebhook: boolean;
  canEditPlatformDefault: boolean;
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
      scope: 'organization',
      platformDefaultActive: false,
      inheritsPlatformDefault: false,
      hideWebhookFields: false,
      canEditWebhook: true,
      canEditPlatformDefault: false,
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
    scope: 'organization',
    platformDefaultActive: false,
    inheritsPlatformDefault: false,
    hideWebhookFields: false,
    canEditWebhook: true,
    canEditPlatformDefault: false,
  };
}

function emptyPublicAgentConfig(): PublicAgentConfig {
  return toPublicAgentConfig(null);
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

async function encryptSecretOrThrow(secret: string): Promise<string> {
  try {
    await ensurePiiKeysReady();
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[SupraSpaceAgent] Secret storage key unavailable');
    throw new ApiError(503, 'Webhook secret storage could not be provisioned');
  }
  const encrypted = encryptPii(secret);
  if (!encrypted) throw new ApiError(503, 'Webhook secret storage could not be provisioned');
  return encrypted;
}

interface PlatformAgentDefault {
  webhookUrl: string;
  webhookSecretCiphertext: string;
  updatedById: string;
  updatedByName: string;
  updatedAt: Date | null;
}

function platformDefaultFromValue(value: unknown): PlatformAgentDefault | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const webhookUrl = typeof record.webhookUrl === 'string' ? record.webhookUrl : '';
  const webhookSecretCiphertext = typeof record.webhookSecretCiphertext === 'string' ? record.webhookSecretCiphertext : '';
  if (!webhookUrl || !webhookSecretCiphertext) return null;
  const updatedAt = record.updatedAt ? new Date(record.updatedAt as string | number | Date) : null;
  return {
    webhookUrl,
    webhookSecretCiphertext,
    updatedById: idOf(record.updatedById),
    updatedByName: typeof record.updatedByName === 'string' ? record.updatedByName : '',
    updatedAt: updatedAt && !Number.isNaN(updatedAt.getTime()) ? updatedAt : null,
  };
}

export async function loadPlatformAgentDefault(): Promise<PlatformAgentDefault | null> {
  try {
    const doc = await SystemConfig.findOne({ key: PLATFORM_AGENT_CONFIG_KEY }).select('value').lean();
    return platformDefaultFromValue((doc as { value?: unknown } | null)?.value);
  } catch (error) {
    warnLookup(error, '[SupraSpace] Platform Grok webhook lookup failed');
    return null;
  }
}

export async function userIsPlatformSuperAdmin(user: any): Promise<boolean> {
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (!email) return false;
  try {
    const account = await User.findOne({ email, role: 'super_admin' }).select('_id role').lean();
    return Boolean(account);
  } catch (error) {
    warnLookup(error, '[SupraSpace] Super admin lookup failed');
    return false;
  }
}

function orgHasOwnWebhook(doc: { webhookUrl?: unknown; webhookSecretCiphertext?: unknown } | null): boolean {
  return Boolean(
    doc
    && typeof doc.webhookUrl === 'string'
    && doc.webhookUrl
    && typeof doc.webhookSecretCiphertext === 'string'
    && doc.webhookSecretCiphertext,
  );
}

function applyPlatformFlags(
  view: PublicAgentConfig,
  input: {
    platform: PlatformAgentDefault | null;
    orgDoc: { webhookUrl?: unknown; webhookSecretCiphertext?: unknown; enabled?: unknown } | null;
    canEditPlatformDefault: boolean;
  },
): PublicAgentConfig {
  const platformDefaultActive = Boolean(input.platform);
  const inheritsPlatformDefault = platformDefaultActive && !orgHasOwnWebhook(input.orgDoc);
  const hideWebhookFields = inheritsPlatformDefault && !input.canEditPlatformDefault;
  return {
    ...view,
    webhookUrl: hideWebhookFields ? '' : (inheritsPlatformDefault ? (input.platform?.webhookUrl || '') : view.webhookUrl),
    hasSecret: hideWebhookFields ? true : (view.hasSecret || inheritsPlatformDefault),
    enabled: orgHasOwnWebhook(input.orgDoc) || inheritsPlatformDefault,
    hideWebhookFields,
    inheritsPlatformDefault,
    platformDefaultActive,
    canEditPlatformDefault: input.canEditPlatformDefault,
    canEditWebhook: !hideWebhookFields,
    scope: 'organization',
  };
}

export async function getPublicAgentConfig(
  organizationId: string,
  options: { canEditPlatformDefault?: boolean } = {},
): Promise<PublicAgentConfig> {
  const doc = await SupraSpaceAgentConfig.findOne({ organizationId }).lean();
  const view = await presentStoredConfig(doc, organizationId);
  const platform = await loadPlatformAgentDefault();
  return applyPlatformFlags(view, {
    platform,
    orgDoc: doc,
    canEditPlatformDefault: options.canEditPlatformDefault === true,
  });
}

export async function getPublicPlatformAgentConfig(): Promise<PublicAgentConfig> {
  const platform = await loadPlatformAgentDefault();
  const updatedAt = platform?.updatedAt || null;
  return {
    ...emptyPublicAgentConfig(),
    webhookUrl: platform?.webhookUrl || '',
    enabled: Boolean(platform),
    hasSecret: Boolean(platform?.webhookSecretCiphertext),
    updatedBy: platform?.updatedById
      ? { id: platform.updatedById, name: platform.updatedByName }
      : null,
    updatedAt: updatedAt ? updatedAt.toISOString() : null,
    scope: 'platform',
    platformDefaultActive: Boolean(platform),
    inheritsPlatformDefault: false,
    hideWebhookFields: false,
    canEditWebhook: true,
    canEditPlatformDefault: true,
  };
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
      ciphertext = await encryptSecretOrThrow(secret);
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

  const view = await presentStoredConfig(saved, input.organizationId);
  const platform = await loadPlatformAgentDefault();
  return applyPlatformFlags(view, {
    platform,
    orgDoc: saved,
    canEditPlatformDefault: false,
  });
}

export async function savePlatformAgentConfig(input: {
  actorId: string;
  actorName: string;
  webhookUrl?: unknown;
  webhookSecret?: unknown;
}): Promise<PublicAgentConfig> {
  const webhookUrl = input.webhookUrl === undefined ? undefined : httpsWebhookUrl(input.webhookUrl);
  if (webhookUrl === null) throw new ApiError(400, 'Webhook URL must be an https URL');

  const existing = await loadPlatformAgentDefault();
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
      ciphertext = await encryptSecretOrThrow(secret);
      secretChanged = true;
    }
  }

  const nextUrl = webhookUrl === undefined ? (existing?.webhookUrl || '') : webhookUrl;
  if ((nextUrl && !ciphertext) || (!nextUrl && ciphertext)) {
    throw new ApiError(400, 'Platform default needs both a webhook URL and a secret');
  }

  const name = input.actorName.trim().slice(0, 200) || 'Someone';
  const updatedAt = new Date();
  await SystemConfig.findOneAndUpdate(
    { key: PLATFORM_AGENT_CONFIG_KEY },
    {
      $set: {
        value: {
          webhookUrl: nextUrl,
          webhookSecretCiphertext: ciphertext,
          updatedById: input.actorId,
          updatedByName: name,
          updatedAt: updatedAt.toISOString(),
        },
        description: 'SupraSpace: platform-default Grok agent webhook (super admins)',
      },
    },
    { upsert: true, new: true },
  );

  try {
    await AuditLog.create({
      entityType: 'System',
      entityId: PLATFORM_AGENT_CONFIG_KEY,
      action: 'UPDATE',
      reason: 'Platform default SupraSpace agent webhook settings changed',
      performedBy: input.actorId,
      changes: {
        webhookUrl: nextUrl,
        secretChanged,
      },
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[SupraSpaceAgent] Platform settings audit failed');
  }

  return getPublicPlatformAgentConfig();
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

async function decryptedSecretWithRefresh(
  ciphertext: unknown,
  refresh?: (nextCiphertext: string) => Promise<void>,
): Promise<string> {
  if (typeof ciphertext !== 'string' || !ciphertext) return '';
  try {
    await ensurePiiKeysReady();
  } catch {
    return '';
  }
  const secret = decryptStoredSecret(ciphertext);
  if (secret && refresh) {
    const next = reencryptPii(ciphertext);
    if (next && next !== ciphertext) {
      try {
        await refresh(next);
      } catch (error) {
        warnLookup(error, '[SupraSpace] Webhook secret re-encrypt failed');
      }
    }
  }
  return secret;
}

/** Env URL and secret win. Then the org webhook. Then the platform default. Channel Grok is the delivery switch. */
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
  if (orgHasOwnWebhook(stored)) {
    const url = config.url || (typeof stored?.webhookUrl === 'string' ? stored.webhookUrl : '');
    const secret = config.secret || await decryptedSecretWithRefresh(
      stored?.webhookSecretCiphertext,
      organizationId
        ? async (nextCiphertext) => {
          await SupraSpaceAgentConfig.updateOne(
            { organizationId },
            { $set: { webhookSecretCiphertext: nextCiphertext } },
          );
        }
        : undefined,
    );
    return { url, secret, active: Boolean(url && secret) };
  }

  const platform = await loadPlatformAgentDefault();
  const url = config.url || platform?.webhookUrl || '';
  const secret = config.secret || await decryptedSecretWithRefresh(
    platform?.webhookSecretCiphertext,
    async (nextCiphertext) => {
      await SystemConfig.updateOne(
        { key: PLATFORM_AGENT_CONFIG_KEY },
        { $set: { 'value.webhookSecretCiphertext': nextCiphertext } },
      );
    },
  );
  return { url, secret, active: Boolean(url && secret) };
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
    try {
      await ensurePiiKeysReady();
    } catch {
      return 'unconfigured';
    }
    const stored = await SupraSpaceAgentConfig.find({
      webhookSecretCiphertext: { $nin: ['', null] },
    }).select('webhookSecretCiphertext').lean();
    for (const doc of stored) {
      const secret = decryptStoredSecret(doc.webhookSecretCiphertext);
      if (secret) candidates.push(derivedAgentBotToken(secret));
    }
    const platform = await loadPlatformAgentDefault();
    const platformSecret = decryptStoredSecret(platform?.webhookSecretCiphertext);
    if (platformSecret) candidates.push(derivedAgentBotToken(platformSecret));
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
