import crypto from 'crypto';

/**
 * SupraSpace agent webhook and bot settings.
 *
 * SUPRASPACE_AGENT_WEBHOOK              feature flag. Unset or empty keeps it on.
 *                                       false / 0 / off / no turns it off.
 * SUPRASPACE_AGENT_WEBHOOK_URL          where message.created is POSTed
 * SUPRASPACE_AGENT_WEBHOOK_SECRET       HMAC secret for X-Hub-Signature-256
 * SUPRASPACE_AGENT_WEBHOOK_CHANNELS     comma-separated channel ids or exact names
 * SUPRASPACE_AGENT_BOT_NAME             display name (default "Suprah Web Dev")
 * SUPRASPACE_AGENT_BOT_TOKEN            bearer token for the bot endpoints
 *
 * The webhook stays idle unless the flag is on and both the URL and secret are set.
 * Values are never logged.
 */

const DISABLED = new Set(['false', '0', 'off', 'no']);

export interface SupraSpaceAgentConfig {
  /** Flag is on (the default when SUPRASPACE_AGENT_WEBHOOK is unset). */
  enabled: boolean;
  /** On, with an http(s) URL and a secret: deliveries may be sent. */
  webhookActive: boolean;
  url: string;
  secret: string;
  channels: string[];
  botName: string;
  botToken: string;
}

export interface AgentAttachment {
  name: string;
  url: string;
  mimeType: string;
}

export interface AgentAuthor {
  id: string;
  name: string;
}

export type AgentChannelPurpose = 'feedback' | 'learn';

/** Public message shape shared by the webhook and the read endpoint. */
export interface AgentMessageRecord {
  messageId: string;
  channelId: string;
  channelName: string;
  grokEnabled: boolean;
  purpose: AgentChannelPurpose;
  threadId: string | null;
  parentMessageId: string | null;
  author: AgentAuthor;
  text: string;
  attachments: AgentAttachment[];
  createdAt: string;
  permalink: string;
}

export interface AgentMessageCreatedPayload extends AgentMessageRecord {
  event: 'message.created';
}

type Env = Record<string, string | undefined>;

export function isAgentWebhookEnabled(raw: string | undefined): boolean {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return true;
  return !DISABLED.has(value);
}

export function parseChannelWatchList(raw: string | undefined): string[] {
  return String(raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const DEAL_DESK_FEEDBACK = /deal desk feedback/i;

/** A channel is watched when Grok is on for it, or it is on the optional allowlist. */
export function channelIsWatched(
  channel: { id?: string | null; name?: string | null; grokEnabled?: boolean | null },
  watch: string[],
): boolean {
  if (channel.grokEnabled === true) return true;
  if (!watch.length) return false;
  const id = String(channel.id ?? '').trim().toLowerCase();
  const name = String(channel.name ?? '').trim().toLowerCase();
  return watch.some((token) => {
    const value = token.trim().toLowerCase();
    if (!value) return false;
    return value === id || (name.length > 0 && value === name);
  });
}

/** Deal Desk Feedback is a feedback channel. Every other watched channel is for learning. */
export function channelPurpose(name: string | null | undefined): AgentChannelPurpose {
  return DEAL_DESK_FEEDBACK.test(String(name ?? '')) ? 'feedback' : 'learn';
}

function httpUrl(raw: string | undefined): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return value;
  } catch {
    return '';
  }
}

export function getSupraSpaceAgentConfig(env: Env = process.env): SupraSpaceAgentConfig {
  const enabled = isAgentWebhookEnabled(env.SUPRASPACE_AGENT_WEBHOOK);
  const url = httpUrl(env.SUPRASPACE_AGENT_WEBHOOK_URL);
  const secret = String(env.SUPRASPACE_AGENT_WEBHOOK_SECRET ?? '').trim();
  const botName = String(env.SUPRASPACE_AGENT_BOT_NAME ?? '').trim() || 'Suprah Web Dev';
  return {
    enabled,
    webhookActive: enabled && Boolean(url) && Boolean(secret),
    url,
    secret,
    channels: parseChannelWatchList(env.SUPRASPACE_AGENT_WEBHOOK_CHANNELS),
    botName: botName.slice(0, 80),
    botToken: String(env.SUPRASPACE_AGENT_BOT_TOKEN ?? '').trim(),
  };
}

/**
 * GitHub-style signature of the raw JSON body.
 * Header: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256>`
 */
export function signSupraSpaceAgentBody(rawBody: string, secret: string): string {
  const hex = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

/** Bot token derived from the webhook secret when SUPRASPACE_AGENT_BOT_TOKEN is unset. */
export function derivedAgentBotToken(secret: string): string {
  return crypto.createHmac('sha256', secret).update('suprah-agent-bot-token', 'utf8').digest('hex');
}

/** Constant-time check of `Authorization: Bearer <token>`. */
export function agentBotTokenMatches(authorization: unknown, token: string): boolean {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(String(authorization ?? '').trim());
  if (!match || !token) return false;
  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

/** Deep link the SupraSpace app opens from `conversationId` and `messageId`. */
export function supraSpaceMessagePermalink(channelId: string, messageId: string): string {
  const params = new URLSearchParams({
    conversationId: channelId,
    messageId,
  });
  return `https://space.suprah-app.com/?${params.toString()}`;
}

export function buildAgentMessageRecord(input: AgentMessageRecord): AgentMessageRecord {
  return {
    messageId: input.messageId,
    channelId: input.channelId,
    channelName: input.channelName,
    grokEnabled: input.grokEnabled === true,
    purpose: input.purpose,
    threadId: input.threadId,
    parentMessageId: input.parentMessageId,
    author: { id: input.author.id, name: input.author.name },
    text: input.text,
    attachments: input.attachments.map((attachment) => ({
      name: attachment.name,
      url: attachment.url,
      mimeType: attachment.mimeType,
    })),
    createdAt: input.createdAt,
    permalink: input.permalink,
  };
}

export function buildMessageCreatedPayload(input: AgentMessageRecord): AgentMessageCreatedPayload {
  return {
    event: 'message.created',
    ...buildAgentMessageRecord(input),
  };
}
