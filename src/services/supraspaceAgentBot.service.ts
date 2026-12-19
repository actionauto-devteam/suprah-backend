import crypto from 'crypto';
import mongoose from 'mongoose';
import CrmUser from '../models/CrmUser.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import { ApiError } from '../utils/ApiError';
import { createSupraSpaceMessageOnce } from './supraspaceDelivery.service';
import { validateSupraSpaceReply } from './supraspaceValidation.service';
import {
  AgentMessageRecord,
  channelIsWatched,
  getSupraSpaceAgentConfig,
} from './supraspaceAgentProtocol';
import { presentAgentMessage, rememberAgentBotId } from './supraspaceAgentWebhook.service';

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

function exactName(name: string): RegExp {
  return new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
}

function assertWatched(channel: { _id: unknown; name?: string | null; grokEnabled?: boolean | null }): void {
  const config = getSupraSpaceAgentConfig();
  const allowed = channelIsWatched(
    { id: idOf(channel._id), name: channel.name, grokEnabled: channel.grokEnabled === true },
    config.channels,
  );
  if (!allowed) throw new ApiError(403, 'Channel is not enabled for the agent');
}

export async function resolveWatchedChannel(input: {
  channelId?: unknown;
  channelName?: unknown;
}): Promise<any> {
  const channelId = typeof input.channelId === 'string' ? input.channelId.trim() : '';
  const channelName = typeof input.channelName === 'string' ? input.channelName.trim() : '';
  if (!channelId && !channelName) throw new ApiError(400, 'channelId or channelName is required');

  if (channelId) {
    if (!mongoose.isValidObjectId(channelId)) throw new ApiError(400, 'Invalid channel id');
    const channel = await SupraSpaceConversation.findOne({
      _id: channelId,
      isActive: true,
      deletedAt: null,
    });
    if (!channel) throw new ApiError(404, 'Channel not found');
    if (channelName && String(channel.name || '').toLowerCase() !== channelName.toLowerCase()) {
      throw new ApiError(400, 'channelId and channelName do not match');
    }
    assertWatched(channel);
    return channel;
  }

  const matches = await SupraSpaceConversation.find({
    name: exactName(channelName),
    isActive: true,
    deletedAt: null,
  }).limit(2);
  if (matches.length === 0) throw new ApiError(404, 'Channel not found');
  if (matches.length > 1) throw new ApiError(409, 'Channel name matches more than one channel; use channelId');
  assertWatched(matches[0]);
  return matches[0];
}

export async function resolveWatchedChannelParam(idOrName: string): Promise<any> {
  const value = String(idOrName || '').trim();
  if (!value) throw new ApiError(400, 'Channel is required');
  if (mongoose.isValidObjectId(value)) return resolveWatchedChannel({ channelId: value });
  return resolveWatchedChannel({ channelName: value });
}

async function organizationIdForChannel(channel: any): Promise<string> {
  const ids = [...new Set([idOf(channel.createdBy), ...(channel.members || []).map(idOf)].filter(Boolean))];
  if (!ids.length) throw new ApiError(422, 'Channel is not linked to an organization');
  const people = await CrmUser.find({
    _id: { $in: ids },
    isBot: { $ne: true },
    organizationId: { $ne: null },
  }).select('organizationId').limit(1).lean();
  const organizationId = idOf((people[0] as { organizationId?: unknown } | undefined)?.organizationId);
  if (organizationId) return organizationId;
  const fallback = await CrmUser.findOne({
    _id: { $in: ids },
    organizationId: { $ne: null },
  }).select('organizationId').lean();
  const resolved = idOf((fallback as { organizationId?: unknown } | null)?.organizationId);
  if (!resolved) throw new ApiError(422, 'Channel is not linked to an organization');
  return resolved;
}

async function availableUsername(organizationId: string): Promise<string> {
  const candidates = [
    'suprah-web-dev',
    'suprah-web-dev-bot',
    `suprah-web-dev-${organizationId.slice(-6)}`,
  ];
  for (const username of candidates) {
    const taken = await CrmUser.exists({ organizationId, username, isBot: { $ne: true } });
    if (!taken) return username;
  }
  return `suprah-web-dev-${organizationId.slice(-8)}`;
}

export async function ensureAgentBot(organizationId: string): Promise<any> {
  const { botName } = getSupraSpaceAgentConfig();
  const email = `supraspace-agent+${organizationId}@bot.invalid`;
  let bot = await CrmUser.findOne({ organizationId, isBot: true });
  if (!bot) {
    try {
      bot = await CrmUser.create({
        organizationId,
        fullName: botName,
        username: await availableUsername(organizationId),
        email,
        password: crypto.randomBytes(32).toString('hex'),
        role: 'employee',
        isActive: true,
        isSystem: true,
        isBot: true,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      bot = await CrmUser.findOne({ organizationId, isBot: true })
        || await CrmUser.findOne({ email, isBot: true });
      if (!bot) throw error;
    }
  }
  if (bot.fullName !== botName) {
    bot.fullName = botName;
    await bot.save();
  }
  rememberAgentBotId(bot._id.toString());
  return bot;
}

async function ensureChannelMember(channel: any, botId: any): Promise<void> {
  const members = (channel.members || []).map(idOf);
  if (members.includes(idOf(botId))) return;
  await SupraSpaceConversation.updateOne({ _id: channel._id }, { $addToSet: { members: botId } });
  channel.members.push(botId);
}

function parentMessageId(body: any): string | null {
  const threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : '';
  const parent = typeof body?.parentMessageId === 'string' ? body.parentMessageId.trim() : '';
  if (threadId && parent && threadId !== parent) {
    throw new ApiError(400, 'threadId and parentMessageId do not match');
  }
  return threadId || parent || null;
}

export interface PreparedAgentPost {
  channel: any;
  message: any;
  bot: any;
  replyTo: string | null;
  organizationId: string;
  text: string;
}

export async function prepareAgentPost(body: any): Promise<PreparedAgentPost> {
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text) throw new ApiError(400, 'Message text is required');
  if (text.length > 10000) throw new ApiError(400, 'Invalid message content');

  const channel = await resolveWatchedChannel({
    channelId: body?.channelId,
    channelName: body?.channelName,
  });
  const replyTo = parentMessageId(body);
  await validateSupraSpaceReply(replyTo, channel._id.toString());
  const organizationId = await organizationIdForChannel(channel);
  const bot = await ensureAgentBot(organizationId);
  await ensureChannelMember(channel, bot._id);

  const { message } = await createSupraSpaceMessageOnce({
    conversationId: channel._id,
    sender: bot._id,
    content: text,
    type: 'text',
    attachments: [],
    replyTo: replyTo || null,
    readBy: [bot._id],
    sentAt: new Date(),
  });

  return { channel, message, bot, replyTo, organizationId, text };
}

function parseSince(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  const numeric = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const date = Number.isFinite(numeric)
    ? new Date(numeric < 1_000_000_000_000 ? numeric * 1000 : numeric)
    : new Date(raw);
  if (Number.isNaN(date.getTime())) throw new ApiError(400, 'Invalid since cursor');
  return date;
}

function parseLimit(value: unknown): number {
  const parsed = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 50;
  return Math.min(parsed, 100);
}

export async function readAgentChannelMessages(
  idOrName: string,
  query: { since?: unknown; limit?: unknown },
): Promise<{ channelId: string; channelName: string; messages: AgentMessageRecord[] }> {
  const channel = await resolveWatchedChannelParam(idOrName);
  const since = parseSince(query.since);
  const limit = parseLimit(query.limit);
  const filter: Record<string, unknown> = {
    conversationId: channel._id,
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
  };
  if (since) filter.createdAt = { $gt: since };

  const rows = await SupraSpaceMessage.find(filter)
    .populate('sender', 'fullName')
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();

  const messages: AgentMessageRecord[] = [];
  for (const row of rows.reverse()) {
    messages.push(await presentAgentMessage(row, channel));
  }
  return {
    channelId: channel._id.toString(),
    channelName: typeof channel.name === 'string' ? channel.name : '',
    messages,
  };
}
