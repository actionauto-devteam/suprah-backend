import mongoose from 'mongoose';
import DelayedRepAlert from '../models/DelayedRepAlert.model';
import Lead from '../models/lead.model';
import { CommunicationMessage } from '../models/communication.model';
import WebChatMessage from '../models/WebChatMessage.model';
import { notifyUsers } from '../utils/safeNotification';
import logger from '../utils/logger';

/**
 * Labeled config: AI_INBOUND_REP_ALERT_DELAY_MINUTES
 * Delay before pinging a rep about an inbound customer text.
 * Default: 5 minutes. After the delay, send only if no human rep has replied
 * in that conversation since the customer's message.
 */
export function inboundRepAlertDelayMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AI_INBOUND_REP_ALERT_DELAY_MINUTES;
  if (raw == null || String(raw).trim() === '') return 5;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return 5;
  return value;
}

export function inboundRepAlertDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  return inboundRepAlertDelayMinutes(env) * 60 * 1000;
}

export interface DelayedRepAlertInput {
  organizationId: string;
  leadId: string;
  kind: 'lead_message' | 'ai_handoff' | 'ai_note_mention';
  customerMessageAt?: Date;
  payload: {
    userIds?: string[];
    type: string;
    title: string;
    message: string;
    metadata?: Record<string, unknown>;
    notifyLeadPeople?: boolean;
    ownerIds?: string[];
    topicText?: string;
    tagText?: string;
  };
}

async function sendNow(input: DelayedRepAlertInput): Promise<boolean> {
  if (input.payload.notifyLeadPeople) {
    const { notifyLeadPeople } = await import('./leadNoticeRouting.service');
    const audience = await notifyLeadPeople({
      organizationId: input.organizationId,
      leadId: input.leadId,
      ownerIds: input.payload.ownerIds || [],
      type: input.payload.type,
      title: input.payload.title,
      message: input.payload.message,
      metadata: input.payload.metadata,
      topicText: input.payload.topicText,
      tagText: input.payload.tagText,
    });
    return audience !== 'nobody';
  }
  const userIds = (input.payload.userIds || []).filter(Boolean);
  if (!userIds.length) return false;
  const result = await notifyUsers(
    userIds,
    input.organizationId,
    input.payload.type,
    input.payload.title,
    input.payload.message,
    input.payload.metadata,
  );
  return Number((result as { successful?: number } | null)?.successful || 0) > 0;
}

export async function humanRepRepliedSince(input: {
  organizationId: string;
  leadId: string;
  since: Date;
}): Promise<boolean> {
  const since = input.since;
  try {
    const lead: any = await Lead.findOne({ _id: input.leadId, organizationId: input.organizationId })
      .select('followUp.lastRepResponseAt')
      .lean();
    const lastRep = lead?.followUp?.lastRepResponseAt ? new Date(lead.followUp.lastRepResponseAt) : null;
    if (lastRep && lastRep.getTime() >= since.getTime()) return true;
  } catch (err) {
    logger.warn({ err, leadId: input.leadId }, '[DelayedRepAlert] Lead reply lookup failed');
  }

  try {
    const sms = await CommunicationMessage.exists({
      leadId: input.leadId,
      direction: 'outbound',
      createdAt: { $gte: since },
      'sentBy.userId': { $nin: ['ai-agent', 'system', 'system-webchat-ack'] },
    });
    if (sms) return true;
  } catch (err) {
    logger.warn({ err, leadId: input.leadId }, '[DelayedRepAlert] SMS reply lookup failed');
  }

  try {
    const chat = await WebChatMessage.exists({
      leadId: input.leadId,
      direction: 'outbound',
      createdAt: { $gte: since },
      'sentBy.userId': { $nin: ['ai-agent', 'system', 'system-webchat-ack'] },
    });
    if (chat) return true;
  } catch (err) {
    logger.warn({ err, leadId: input.leadId }, '[DelayedRepAlert] Webchat reply lookup failed');
  }

  return false;
}

export async function enqueueOrSendRepAlert(input: DelayedRepAlertInput): Promise<'queued' | 'sent' | 'skipped'> {
  const delayMs = inboundRepAlertDelayMs();
  if (delayMs <= 0 || mongoose.connection.readyState !== 1) {
    return (await sendNow(input)) ? 'sent' : 'skipped';
  }

  const customerMessageAt = input.customerMessageAt || new Date();
  try {
    await DelayedRepAlert.create({
      organizationId: String(input.organizationId),
      leadId: String(input.leadId),
      kind: input.kind,
      customerMessageAt,
      dueAt: new Date(customerMessageAt.getTime() + delayMs),
      status: 'pending',
      payload: input.payload,
    });
    return 'queued';
  } catch (err) {
    logger.error({ err, leadId: input.leadId }, '[DelayedRepAlert] Could not persist delayed alert; sending now');
    await sendNow(input);
    return 'sent';
  }
}

export async function deliverDueRepAlert(alert: any, now = new Date()): Promise<'sent' | 'skipped' | 'failed'> {
  const replied = await humanRepRepliedSince({
    organizationId: String(alert.organizationId),
    leadId: String(alert.leadId),
    since: new Date(alert.customerMessageAt),
  }).catch((err) => {
    logger.warn({ err, alertId: String(alert._id) }, '[DelayedRepAlert] Reply check failed; sending alert');
    return false;
  });

  if (replied) {
    await DelayedRepAlert.updateOne(
      { _id: alert._id, status: 'pending' },
      { $set: { status: 'skipped', sentAt: now } },
    );
    return 'skipped';
  }

  try {
    await sendNow({
      organizationId: String(alert.organizationId),
      leadId: String(alert.leadId),
      kind: alert.kind,
      payload: alert.payload,
    });
    await DelayedRepAlert.updateOne(
      { _id: alert._id },
      { $set: { status: 'sent', sentAt: now }, $unset: { lastError: 1 } },
    );
    return 'sent';
  } catch (err: any) {
    await DelayedRepAlert.updateOne(
      { _id: alert._id },
      { $set: { status: 'pending', lastError: String(err?.message || err).slice(0, 500), claimedAt: null } },
    );
    return 'failed';
  }
}

