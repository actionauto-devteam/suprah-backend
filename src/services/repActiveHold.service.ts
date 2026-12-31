import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import { CommunicationMessage } from '../models/communication.model';
import WebChatMessage from '../models/WebChatMessage.model';
import { isWithinSendingHours } from '../utils/sendingWindow';
import { addLeadNoteAndNotify } from '../utils/leadNote';
import logger from '../utils/logger';

export const REP_ACTIVE_ONE_LINER = 'Sales rep is busy at the moment and will respond ASAP.';
const AUTOMATED_SENDER_IDS = ['ai-agent', 'system', 'system-webchat-ack', 'external-rep'];

function flagOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[name];
  if (raw == null || String(raw).trim() === '') return true;
  return !['false', '0', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

function hours(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

/** Needs Reply guard: automated sends put Needs Reply back if they cleared it. Default on. */
export function needsReplyGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn('AI_NEEDS_REPLY_GUARD_ENABLED', env);
}
export function repActiveHoldEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn('AI_REP_ACTIVE_HOLD_ENABLED', env);
}
export function repActiveWindowHours(env: NodeJS.ProcessEnv = process.env): number {
  return hours('AI_REP_ACTIVE_WINDOW_HOURS', 12, env);
}
export function repActiveAssignedColdHours(env: NodeJS.ProcessEnv = process.env): number {
  return hours('AI_REP_ACTIVE_ASSIGNED_COLD_HOURS', 12, env);
}

export function isHumanSenderId(userId: unknown): boolean {
  const id = String(userId ?? '').trim();
  if (!id || AUTOMATED_SENDER_IDS.includes(id)) return false;
  return mongoose.isValidObjectId(id);
}

function leadIsAssignedToHuman(lead: any): boolean {
  return [lead?.assignedTo, lead?.splitRep?.userId, lead?.onlineRep].some((id) => isHumanSenderId(id));
}

async function latestHumanMessageAt(leadId: unknown): Promise<number> {
  const humanSender = { $nin: AUTOMATED_SENDER_IDS, $ne: null };
  let latest = 0;
  try {
    const sms: any = await CommunicationMessage.findOne({
      leadId,
      direction: 'outbound',
      status: { $nin: ['failed', 'queued'] },
      'sentBy.userId': humanSender,
    }).sort({ createdAt: -1 }).select('createdAt sentAt sentBy.userId').lean();
    if (sms && isHumanSenderId(sms.sentBy?.userId)) latest = Math.max(latest, new Date(sms.sentAt || sms.createdAt).getTime());
  } catch (err) {
    logger.warn({ err, leadId: String(leadId) }, '[RepActiveHold] SMS lookup failed');
  }
  try {
    const chat: any = await WebChatMessage.findOne({
      leadId,
      direction: 'outbound',
      'sentBy.userId': humanSender,
    }).sort({ createdAt: -1 }).select('createdAt sentBy.userId').lean();
    if (chat && isHumanSenderId(chat.sentBy?.userId)) latest = Math.max(latest, new Date(chat.createdAt).getTime());
  } catch (err) {
    logger.warn({ err, leadId: String(leadId) }, '[RepActiveHold] Webchat lookup failed');
  }
  return latest;
}

export interface RepActiveState {
  active: boolean;
  stretchAt: Date | null;
  lastHumanReplyAt: Date | null;
}

export async function getRepActiveState(leadId: unknown, organizationId: unknown, now = new Date()): Promise<RepActiveState> {
  const none = { active: false, stretchAt: null, lastHumanReplyAt: null };
  if (!leadId || !mongoose.isValidObjectId(String(leadId))) return none;
  const lead: any = await Lead.findOne({ _id: leadId, ...(organizationId ? { organizationId } : {}) })
    .select('assignedTo splitRep onlineRep followUp.lastRepResponseAt')
    .lean();
  if (!lead) return none;
  const lastRep = lead.followUp?.lastRepResponseAt ? new Date(lead.followUp.lastRepResponseAt).getTime() : 0;
  const lastMessage = await latestHumanMessageAt(lead._id);
  const last = Math.max(Number.isFinite(lastRep) ? lastRep : 0, lastMessage);
  if (!last) return none;
  const windowHours = leadIsAssignedToHuman(lead)
    ? Math.max(repActiveWindowHours(), repActiveAssignedColdHours())
    : repActiveWindowHours();
  const active = now.getTime() - last <= windowHours * 60 * 60 * 1000;
  const lastHumanReplyAt = new Date(last);
  return { active, stretchAt: active ? lastHumanReplyAt : null, lastHumanReplyAt };
}

/** Reps on the lead (assigned, split, online) so the hold note tags and notifies them. */
async function assignedRepIds(leadId: unknown): Promise<string[]> {
  try {
    const lead: any = await Lead.findById(leadId).select('assignedTo splitRep onlineRep').lean();
    const ids = [lead?.assignedTo, lead?.splitRep?.userId, lead?.onlineRep]
      .map((id) => String(id ?? '').trim())
      .filter((id) => isHumanSenderId(id));
    return Array.from(new Set(ids));
  } catch {
    return [];
  }
}

export type RepActiveChannel = 'sms' | 'webchat' | 'email';

export interface RepActiveHoldInput {
  organizationId: unknown;
  lead: any;
  channel: RepActiveChannel;
  customerWaiting: boolean;
  sendOneLiner?: (text: string) => Promise<boolean>;
  agentName?: string;
  now?: Date;
}

export async function holdAiForActiveRep(input: RepActiveHoldInput): Promise<boolean> {
  if (!repActiveHoldEnabled()) return false;
  const leadId = input.lead?._id;
  if (!leadId) return false;
  const now = input.now || new Date();
  let state: RepActiveState;
  try {
    state = await getRepActiveState(leadId, input.organizationId, now);
  } catch (err) {
    logger.warn({ err, leadId: String(leadId) }, '[RepActiveHold] Lookup failed; letting the normal AI flow decide');
    return false;
  }
  if (!state.active || !state.stretchAt) return false;

  if (input.customerWaiting) {
    const stretch = state.stretchAt;
    const claimed = await Lead.updateOne(
      {
        _id: leadId,
        $or: [
          { 'followUp.repActiveNoticeStretchAt': { $exists: false } },
          { 'followUp.repActiveNoticeStretchAt': null },
          { 'followUp.repActiveNoticeStretchAt': { $lt: stretch } },
        ],
      },
      { $set: { 'followUp.repActiveNoticeStretchAt': stretch } },
      { timestamps: false },
    ).catch(() => null);

    if (claimed?.modifiedCount) {
      const quiet = input.channel !== 'webchat' && !isWithinSendingHours(now);
      let sent = false;
      let threw = false;
      if (input.sendOneLiner && !quiet) {
        try {
          sent = await input.sendOneLiner(REP_ACTIVE_ONE_LINER);
        } catch (err) {
          threw = true;
          logger.warn({ err, leadId: String(leadId) }, '[RepActiveHold] One-line reply was not sent');
        }
      }
      const notDelivered = !sent && !threw && Boolean(input.sendOneLiner);
      if (notDelivered) {
        // Quiet hours, a paused conversation, or AI not live: nothing reached the customer,
        // so release the claim and let the next customer message try the one line again.
        await Lead.updateOne(
          { _id: leadId, 'followUp.repActiveNoticeStretchAt': stretch },
          { $unset: { 'followUp.repActiveNoticeStretchAt': 1 } },
          { timestamps: false },
        ).catch(() => undefined);
      }
      const repIds = notDelivered ? [] : await assignedRepIds(leadId);
      if (!notDelivered) await addLeadNoteAndNotify({
        organizationId: String(input.organizationId),
        leadId: String(leadId),
        text: `${input.agentName || 'AI'} stepped back because a sales rep is active in this conversation.${sent ? ' The customer was told the rep will respond ASAP.' : ''} The rep gets the usual delayed customer-message alert.`,
        authorType: 'ai',
        authorName: input.agentName || 'AI',
        ...(repIds.length ? { mentionedUserIds: repIds } : {}),
      }).catch((err) => logger.warn({ err, leadId: String(leadId) }, '[RepActiveHold] Internal note failed'));
    }
  }
  return true;
}

export async function captureNeedsReply(leadId: unknown): Promise<Date | null> {
  if (!leadId || !mongoose.isValidObjectId(String(leadId))) return null;
  try {
    const lead: any = await Lead.findById(leadId).select('followUp.awaitingReplySince').lean();
    return lead?.followUp?.awaitingReplySince ? new Date(lead.followUp.awaitingReplySince) : null;
  } catch {
    return null;
  }
}

export async function restoreNeedsReplyAfterAutomation(leadId: unknown, organizationId: unknown, before: Date | null, startedAt: Date): Promise<boolean> {
  if (!needsReplyGuardEnabled()) return false;
  if (!before || !leadId) return false;
  try {
    const lead: any = await Lead.findById(leadId).select('followUp.awaitingReplySince followUp.lastRepResponseAt followUp.lastAnsweredAt').lean();
    if (!lead || lead.followUp?.awaitingReplySince) return false;
    const repStamp = lead.followUp?.lastRepResponseAt ? new Date(lead.followUp.lastRepResponseAt).getTime() : 0;
    // lastAnsweredAt only moves when a person answers (text, email, chat, call) or marks "no reply needed".
    const answeredStamp = lead.followUp?.lastAnsweredAt ? new Date(lead.followUp.lastAnsweredAt).getTime() : 0;
    const humanReplied = Math.max(await latestHumanMessageAt(leadId), repStamp, answeredStamp) >= startedAt.getTime();
    if (humanReplied) return false;
    const result = await Lead.updateOne(
      { _id: leadId, $or: [{ 'followUp.awaitingReplySince': null }, { 'followUp.awaitingReplySince': { $exists: false } }] },
      { $set: { 'followUp.awaitingReplySince': before } },
      { timestamps: false },
    );
    if (result.modifiedCount && organizationId) {
      const { emitToOrg } = await import('../utils/socketEmitter');
      emitToOrg(String(organizationId), 'lead:update', { leadId: String(leadId) });
    }
    return result.modifiedCount > 0;
  } catch (err) {
    logger.warn({ err, leadId: String(leadId) }, '[NeedsReply] Could not restore needs-reply after an automated message');
    return false;
  }
}
