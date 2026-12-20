import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import { CallLog, CommunicationMessage, Conversation } from '../models/communication.model';
import WebChatMessage from '../models/WebChatMessage.model';
import { ApiError } from '../utils/ApiError';
import { isContactRestrictedError } from './contactRestriction.service';
import { isSmsOptedOut, sendSmsFromUser } from './communication.service';
import { hasActiveSmsConsent } from './smsConsent';

export const EXTERNAL_REP_SENDER_LABEL = 'External rep';
export const EXTERNAL_REP_SENDER_ID = 'external-rep';
export const EXTERNAL_REP_MAX_BODY = 480;
export const EXTERNAL_REP_PER_KEY_PER_MINUTE = 60;
export const EXTERNAL_REP_PER_LEAD_MS = 10_000;

const SSN_OR_DOB_REQUEST = /\b(ssn|social security(?: number)?|date of birth|birth ?date|d\.o\.b\.?|dob)\b/i;

const keyHits = new Map<string, number[]>();
const leadHits = new Map<string, number>();

export function resetExternalRepReplyLimitsForTests(): void {
  keyHits.clear();
  leadHits.clear();
}

export function asksForSsnOrDob(body: string): boolean {
  return SSN_OR_DOB_REQUEST.test(body);
}

function prune(times: number[], windowMs: number, now: number): number[] {
  return times.filter((at) => now - at < windowMs);
}

export function assertExternalRepRateLimit(keyId: string, leadId: string, now = Date.now()): void {
  const keyWindow = prune(keyHits.get(keyId) || [], 60_000, now);
  if (keyWindow.length >= EXTERNAL_REP_PER_KEY_PER_MINUTE) {
    throw new ApiError(429, 'Too many messages for this API key');
  }
  const lastLead = leadHits.get(`${keyId}:${leadId}`) || 0;
  if (lastLead && now - lastLead < EXTERNAL_REP_PER_LEAD_MS) {
    throw new ApiError(429, 'Wait before sending another message to this lead');
  }
  keyWindow.push(now);
  keyHits.set(keyId, keyWindow);
  leadHits.set(`${keyId}:${leadId}`, now);
}

async function findLeadForReply(organizationId: string, input: {
  suprah_lead_id?: unknown;
  lead_phone?: unknown;
  lead_id?: unknown;
}): Promise<any> {
  const suprahLeadId = typeof input.suprah_lead_id === 'string' ? input.suprah_lead_id.trim() : '';
  if (suprahLeadId) {
    if (!mongoose.isValidObjectId(suprahLeadId)) throw new ApiError(404, 'Lead not found');
    const lead = await Lead.findOne({ _id: suprahLeadId, organizationId }).lean();
    if (!lead) throw new ApiError(404, 'Lead not found');
    return lead;
  }

  const dcLeadId = typeof input.lead_id === 'string' ? input.lead_id.trim() : '';
  if (dcLeadId) {
    const lead = await Lead.findOne({
      organizationId,
      'externalRefs.dealersCloud.id': dcLeadId,
    }).lean();
    if (!lead) throw new ApiError(404, 'Lead not found');
    return lead;
  }

  const phone = typeof input.lead_phone === 'string' ? input.lead_phone.trim() : '';
  if (phone) {
    const last10 = phone.replace(/\D/g, '').slice(-10);
    if (last10.length < 10) throw new ApiError(400, 'lead_phone is not a usable phone number');
    const lead = await Lead.findOne({
      organizationId,
      $or: [{ phone }, { normalizedPhone: phone }, { phone: { $regex: `${last10}$` } }, { normalizedPhone: { $regex: `${last10}$` } }],
    }).sort({ updatedAt: -1 }).lean();
    if (!lead) throw new ApiError(404, 'Lead not found');
    return lead;
  }

  throw new ApiError(400, 'suprah_lead_id, lead_phone, or lead_id is required');
}

/** True when the customer already started the conversation (inbound SMS, chat, or call). */
export async function customerStartedConversation(organizationId: string, lead: { _id?: unknown; firstContactBy?: unknown }): Promise<boolean> {
  if (lead?.firstContactBy === 'customer') return true;
  const leadId = lead?._id;
  if (!leadId) return false;
  const [sms, chat, call] = await Promise.all([
    CommunicationMessage.exists({
      orgId: organizationId,
      leadId,
      direction: 'inbound',
      origin: { $ne: 'inquiry' },
    }),
    WebChatMessage.exists({
      organizationId: String(organizationId),
      leadId,
      direction: 'inbound',
    }),
    CallLog.exists({
      orgId: organizationId,
      leadId,
      direction: 'inbound',
    }),
  ]);
  return Boolean(sms || chat || call);
}

export async function sendExternalRepSms(input: {
  organizationId: string;
  keyId: string;
  suprah_lead_id?: unknown;
  lead_phone?: unknown;
  lead_id?: unknown;
  channel?: unknown;
  body?: unknown;
}): Promise<{ messageId: string; status: string; leadId: string }> {
  if (input.channel !== undefined && input.channel !== 'sms') {
    throw new ApiError(400, 'channel must be sms');
  }
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (!body) throw new ApiError(400, 'body is required');
  if (body.length > EXTERNAL_REP_MAX_BODY) throw new ApiError(400, `body must be ${EXTERNAL_REP_MAX_BODY} characters or fewer`);
  if (asksForSsnOrDob(body)) throw new ApiError(400, 'Messages cannot ask for SSN or date of birth');

  const lead = await findLeadForReply(input.organizationId, input);
  const phone = String(lead.phone || lead.normalizedPhone || '').trim();
  if (!phone) throw new ApiError(409, 'This lead has no phone number to text');

  if (await isSmsOptedOut(input.organizationId, phone)) {
    throw new ApiError(409, 'This customer opted out of texts (replied STOP)');
  }

  const replyToCustomer = await customerStartedConversation(input.organizationId, lead);
  if (!replyToCustomer && !(await hasActiveSmsConsent(input.organizationId, phone))) {
    throw new ApiError(409, 'This lead has not granted SMS consent for proactive outreach');
  }

  assertExternalRepRateLimit(input.keyId, String(lead._id));

  try {
    const result = await sendSmsFromUser({
      orgId: input.organizationId,
      user: { userId: EXTERNAL_REP_SENDER_ID, name: EXTERNAL_REP_SENDER_LABEL },
      toPhone: phone,
      body,
      leadId: lead._id,
      customerName: [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || undefined,
      destinationPolicy: 'automated',
    });
    const message = (result as { message?: { _id?: unknown; status?: string } })?.message;
    return {
      messageId: message?._id ? String(message._id) : '',
      status: message?.status || 'queued',
      leadId: String(lead._id),
    };
  } catch (error: any) {
    if (isContactRestrictedError(error)) {
      throw new ApiError(409, 'This customer cannot be contacted');
    }
    if (error?.statusCode) throw new ApiError(error.statusCode, error.message || 'Message could not be sent');
    throw error;
  }
}

export async function readExternalRepConversation(input: {
  organizationId: string;
  leadId: string;
  limit?: unknown;
}): Promise<{ leadId: string; messages: Array<{ id: string; channel: string; direction: string; body: string; sender: string | null; createdAt: string }> }> {
  if (!mongoose.isValidObjectId(input.leadId)) throw new ApiError(404, 'Lead not found');
  const lead = await Lead.findOne({ _id: input.leadId, organizationId: input.organizationId }).select('_id phone').lean();
  if (!lead) throw new ApiError(404, 'Lead not found');

  const limitRaw = Number(input.limit);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 50) : 30;

  const sms = await CommunicationMessage.find({
    orgId: input.organizationId,
    leadId: lead._id,
  }).sort({ createdAt: -1 }).limit(limit).lean();

  const chat = await WebChatMessage.find({
    organizationId: String(input.organizationId),
    leadId: lead._id,
  }).sort({ createdAt: -1 }).limit(limit).lean();

  const messages = [
    ...sms.map((row: any) => ({
      id: String(row._id),
      channel: 'sms',
      direction: row.direction,
      body: String(row.body || '').slice(0, 1000),
      sender: row.direction === 'outbound' ? (row.sentBy?.name || null) : 'customer',
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    })),
    ...chat.map((row: any) => ({
      id: String(row._id),
      channel: 'webchat',
      direction: row.direction,
      body: String(row.body || '').slice(0, 1000),
      sender: row.direction === 'outbound' ? (row.sentBy?.name || null) : 'customer',
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    })),
  ]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-limit);

  return { leadId: String(lead._id), messages };
}

export async function conversationExistsForLead(organizationId: string, leadId: string): Promise<boolean> {
  return Boolean(await Conversation.exists({ orgId: organizationId, leadId }));
}
