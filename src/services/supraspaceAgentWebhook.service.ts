import logger from '../utils/logger';
import CrmUser from '../models/CrmUser.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import {
  AgentAttachment,
  AgentMessageCreatedPayload,
  AgentMessageRecord,
  buildAgentMessageRecord,
  buildMessageCreatedPayload,
  channelIsWatched,
  channelPurpose,
  getSupraSpaceAgentConfig,
  signSupraSpaceAgentBody,
  supraSpaceMessagePermalink,
} from './supraspaceAgentProtocol';
import { resolveAgentWebhookDeliveryForChannel } from './supraspaceAgentSettings.service';
import { shouldSkipThirdPartyAiForMobileSender } from './aiConsent.service';

const TIMEOUT_MS = 5_000;
const MAX_RETRIES = 2;
const RETRY_BACKOFF_MS = [250, 1_000];

const knownBotIds = new Set<string>();
const queuedMessageIds = new Set<string>();
let settlement: Promise<void> = Promise.resolve();
let fetchOverride: FetchLike | null = null;
let sleepOverride: ((ms: number) => Promise<void>) | null = null;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface WebhookDeliveryOptions {
  url?: string;
  secret?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
}

export function rememberAgentBotId(id: string): void {
  if (id) knownBotIds.add(id);
}

/** Test helper. Production callers do not reset this. */
export function resetSupraSpaceAgentWebhookStateForTests(): void {
  knownBotIds.clear();
  queuedMessageIds.clear();
  settlement = Promise.resolve();
  fetchOverride = null;
  sleepOverride = null;
}

/** Tests inject a fetch/sleep so retries do not wait on the network. */
export function setSupraSpaceAgentWebhookTransportForTests(
  transport: { fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void> } | null,
): void {
  fetchOverride = transport?.fetchImpl ?? null;
  sleepOverride = transport?.sleep ?? null;
}

export function agentWebhookSettled(): Promise<void> {
  return settlement;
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

function isoTimestamp(value: unknown): string {
  const date = value instanceof Date ? value : new Date(typeof value === 'string' || typeof value === 'number' ? value : '');
  if (Number.isNaN(date.getTime())) return new Date().toISOString();
  return date.toISOString();
}

function httpUrl(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^https?:\/\//i.test(text)) return '';
  return text;
}

async function attachmentUrl(attachment: { url?: unknown; fileKey?: unknown }): Promise<string> {
  const direct = httpUrl(attachment.url);
  if (direct) return direct;
  const key = typeof attachment.fileKey === 'string' && attachment.fileKey
    ? attachment.fileKey
    : typeof attachment.url === 'string'
      ? attachment.url
      : '';
  if (!key || httpUrl(key)) return httpUrl(key);
  try {
    const { getCachedSignedUrl } = await import('../utils/signedUrlCache');
    const signed = await getCachedSignedUrl('supraspace-agent-attachment', key);
    return httpUrl(signed);
  } catch {
    return '';
  }
}

async function mapAttachments(attachments: unknown): Promise<AgentAttachment[]> {
  if (!Array.isArray(attachments)) return [];
  const mapped: AgentAttachment[] = [];
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue;
    const record = attachment as { originalName?: unknown; name?: unknown; mimeType?: unknown; url?: unknown; fileKey?: unknown };
    const name = typeof record.originalName === 'string' && record.originalName.trim()
      ? record.originalName.trim()
      : typeof record.name === 'string' && record.name.trim()
        ? record.name.trim()
        : 'attachment';
    mapped.push({
      name: name.slice(0, 300),
      url: await attachmentUrl(record),
      mimeType: (typeof record.mimeType === 'string' && record.mimeType.trim()
        ? record.mimeType.trim()
        : 'application/octet-stream').slice(0, 200),
    });
  }
  return mapped;
}

async function senderIsAgentBot(senderId: string): Promise<boolean> {
  if (!senderId) return false;
  if (knownBotIds.has(senderId)) return true;
  const user = await CrmUser.findById(senderId).select('isBot').lean();
  if ((user as { isBot?: boolean } | null)?.isBot) {
    knownBotIds.add(senderId);
    return true;
  }
  return false;
}

async function authorName(message: { sender?: unknown; metadata?: { customerName?: unknown; crmUserName?: unknown } }): Promise<string> {
  const sender = message.sender;
  if (sender && typeof sender === 'object') {
    const fullName = (sender as { fullName?: unknown }).fullName;
    if (typeof fullName === 'string' && fullName.trim()) return fullName.trim().slice(0, 200);
  }
  const senderId = idOf(sender);
  if (senderId) {
    const user = await CrmUser.findById(senderId).select('fullName').lean();
    const fullName = (user as { fullName?: string } | null)?.fullName;
    if (typeof fullName === 'string' && fullName.trim()) return fullName.trim().slice(0, 200);
  }
  const meta = message.metadata;
  const fallback = typeof meta?.customerName === 'string' && meta.customerName.trim()
    ? meta.customerName
    : typeof meta?.crmUserName === 'string'
      ? meta.crmUserName
      : '';
  return fallback.trim().slice(0, 200) || 'Someone';
}

export async function presentAgentMessage(
  message: {
    _id?: unknown;
    conversationId?: unknown;
    sender?: unknown;
    content?: unknown;
    attachments?: unknown;
    replyTo?: unknown;
    createdAt?: unknown;
    metadata?: { customerName?: unknown; crmUserName?: unknown };
  },
  channel: { _id?: unknown; name?: unknown; grokEnabled?: unknown },
): Promise<AgentMessageRecord> {
  const channelId = idOf(channel._id) || idOf(message.conversationId);
  const messageId = idOf(message._id);
  const parent = idOf(message.replyTo) || null;
  const channelName = typeof channel.name === 'string' ? channel.name : '';
  return buildAgentMessageRecord({
    messageId,
    channelId,
    channelName,
    grokEnabled: channel.grokEnabled === true,
    purpose: channelPurpose(channelName),
    threadId: parent,
    parentMessageId: parent,
    author: { id: idOf(message.sender), name: await authorName(message) },
    text: typeof message.content === 'string' ? message.content : '',
    attachments: await mapAttachments(message.attachments),
    createdAt: isoTimestamp(message.createdAt),
    permalink: supraSpaceMessagePermalink(channelId, messageId),
  });
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, ms);
});

/** POST the raw body. Retries at most twice. Never throws. */
export async function deliverSignedWebhook(
  rawBody: string,
  options: WebhookDeliveryOptions = {},
): Promise<{ ok: boolean; attempts: number }> {
  const config = getSupraSpaceAgentConfig();
  const url = options.url ?? config.url;
  const secret = options.secret ?? config.secret;
  if (!url || !secret) return { ok: false, attempts: 0 };

  const fetchImpl = options.fetchImpl ?? fetchOverride ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? sleepOverride ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const signature = signSupraSpaceAgentBody(rawBody, secret);
  const maxAttempts = maxRetries + 1;
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signature,
          'User-Agent': 'Suprah-SupraSpace',
        },
        body: rawBody,
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.ok) return { ok: true, attempts: attempt };
      logger.warn({ status: response.status, attempt }, '[SupraSpaceAgent] Webhook delivery rejected');
    } catch (error) {
      logger.warn(
        { attempt, reason: error instanceof Error ? error.name : 'error' },
        '[SupraSpaceAgent] Webhook delivery failed',
      );
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? 1_000);
  }
  return { ok: false, attempts: attempt };
}

async function safeNotify(message: any, conversation?: any): Promise<void> {
  try {
    const config = getSupraSpaceAgentConfig();
    if (!config.enabled) return;
    if (!message || message.isDeleted) return;
    if (message.scheduledStatus === 'pending' || message.scheduledStatus === 'cancelled') return;

    const channelId = idOf(conversation?._id) || idOf(message.conversationId);
    if (!channelId) return;

    let channel = conversation;
    if (!channel || channel.name === undefined) {
      channel = await SupraSpaceConversation.findById(channelId).select('name grokEnabled members createdBy').lean();
    }
    const channelName = typeof channel?.name === 'string' ? channel.name : '';
    const grokEnabled = channel?.grokEnabled === true;
    if (!channelIsWatched({ id: channelId, name: channelName, grokEnabled }, config.channels)) return;

    const senderId = idOf(message.sender);
    if (!senderId) return;
    const { isDemoWorkspaceUserId } = await import('./demoWorkspace.service');
    if (await isDemoWorkspaceUserId(senderId)) return;
    if (message.sender && typeof message.sender === 'object' && message.sender.isBot) return;
    const sender = await CrmUser.findById(senderId).select('organizationId').lean();
    if (sender?.organizationId && await shouldSkipThirdPartyAiForMobileSender({
      organizationId: String(sender.organizationId),
      senderIds: [senderId],
    })) {
      return;
    }
    try {
      if (await senderIsAgentBot(senderId)) return;
    } catch {
      logger.warn('[SupraSpaceAgent] Bot lookup failed; skipping webhook');
      return;
    }

    const delivery = await resolveAgentWebhookDeliveryForChannel(channelId, channel);
    if (!delivery.active) return;

    const record = await presentAgentMessage(message, { _id: channelId, name: channelName, grokEnabled });
    const payload: AgentMessageCreatedPayload = buildMessageCreatedPayload(record);
    const rawBody = JSON.stringify(payload);
    await deliverSignedWebhook(rawBody, { url: delivery.url, secret: delivery.secret });
  } catch (error) {
    logger.warn(
      { reason: error instanceof Error ? error.name : 'error' },
      '[SupraSpaceAgent] Webhook dispatch failed',
    );
  }
}

export function notifySupraSpaceMessageCreated(message: any, conversation?: any): void {
  try {
    const task = safeNotify(message, conversation);
    settlement = settlement.then(() => task.then(() => undefined, () => undefined));
  } catch (error) {
    logger.warn(
      { reason: error instanceof Error ? error.name : 'error' },
      '[SupraSpaceAgent] Webhook dispatch failed',
    );
  }
}

/**
 * Fire-and-forget after a message is saved. Pending scheduled messages wait
 * until they are released. A second call for the same in-memory document is ignored.
 * Failures are logged inside the dispatcher and never thrown.
 */
export function queueAgentWebhookForMessage(message: any, conversation?: any): void {
  try {
    if (!message || typeof message !== 'object') return;
    if (message.isDeleted) return;
    if (message.scheduledStatus === 'pending' || message.scheduledStatus === 'cancelled') return;
    const messageId = idOf(message._id);
    if (messageId) {
      if (queuedMessageIds.has(messageId)) return;
      queuedMessageIds.add(messageId);
      setTimeout(() => queuedMessageIds.delete(messageId), 60_000).unref?.();
    }
    const locals = message.$locals as Record<string, unknown> | undefined;
    if (locals?.agentWebhookQueued) return;
    if (!locals && message.__agentWebhookQueued) return;
    if (locals) locals.agentWebhookQueued = true;
    else message.__agentWebhookQueued = true;
    notifySupraSpaceMessageCreated(message, conversation);
  } catch (error) {
    logger.warn(
      { reason: error instanceof Error ? error.name : 'error' },
      '[SupraSpaceAgent] Webhook skipped',
    );
  }
}
