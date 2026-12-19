import mongoose from 'mongoose';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import AuditLog from '../models/AuditLog.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { channelOrganizationId, GROK_TOGGLE_DENIED, userCanToggleGrok } from './supraspaceAgentSettings.service';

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

/** The actor may change Grok only on a channel that belongs to their own organization. */
export async function canToggleChannelGrok(conversation: any, user: any): Promise<boolean> {
  const actorOrg = idOf(user?.organizationId);
  const channelOrg = await channelOrganizationId(idOf(conversation?._id), conversation);
  if (!actorOrg || !channelOrg || actorOrg !== channelOrg) return false;
  return userCanToggleGrok(user);
}

/** Every channel payload includes the flag, including channels saved before the field existed. */
export function presentChannelGrok<T extends Record<string, unknown>>(
  conversation: T,
  canToggleGrok = false,
): T & { grokEnabled: boolean; canToggleGrok: boolean } {
  return {
    ...conversation,
    grokEnabled: conversation?.grokEnabled === true,
    canToggleGrok,
  };
}

function actorName(user: any): string {
  const name = typeof user?.fullName === 'string' ? user.fullName.trim() : '';
  return name.slice(0, 200) || 'Someone';
}

export async function setSupraSpaceChannelGrok(input: {
  channelId: string;
  enabled: boolean;
  actor: any;
}): Promise<{ conversation: any; activityMessage: any | null; changed: boolean }> {
  if (!mongoose.isValidObjectId(input.channelId)) throw new ApiError(400, 'Invalid channel id');
  const conversation = await SupraSpaceConversation.findOne({
    _id: input.channelId,
    isActive: true,
    deletedAt: null,
  });
  if (!conversation) throw new ApiError(404, 'Channel not found');
  if (!(await canToggleChannelGrok(conversation, input.actor))) {
    throw new ApiError(403, GROK_TOGGLE_DENIED);
  }

  if (conversation.grokEnabled === input.enabled) {
    return { conversation, activityMessage: null, changed: false };
  }

  const name = actorName(input.actor);
  const enabled = input.enabled;
  conversation.grokEnabled = enabled;
  conversation.grokEnabledBy = input.actor._id;
  conversation.grokEnabledAt = new Date();
  await conversation.save();

  const content = `Grok was turned ${enabled ? 'on' : 'off'} for this channel by ${name}.`;
  try {
    await AuditLog.create({
      entityType: 'Conversation',
      entityId: conversation._id,
      action: 'UPDATE',
      reason: content,
      performedBy: input.actor._id,
      organizationId: input.actor.organizationId ? idOf(input.actor.organizationId) : undefined,
      changes: { grokEnabled: enabled },
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[SupraSpace] Grok audit entry failed');
  }

  let activityMessage: any = null;
  try {
    const message = await SupraSpaceMessage.create({
      conversationId: conversation._id,
      sender: input.actor._id,
      content,
      type: 'system',
      readBy: [input.actor._id],
      metadata: { source: 'grok-toggle' },
    });
    if (typeof message.populate === 'function') {
      await message.populate('sender', 'fullName username avatar');
    }
    conversation.lastMessage = message._id;
    conversation.lastMessageAt = message.createdAt || new Date();
    await conversation.save();
    activityMessage = typeof message.toObject === 'function' ? message.toObject() : message;
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[SupraSpace] Grok system message failed');
  }

  return { conversation, activityMessage, changed: true };
}
