import crypto from 'crypto';
import mongoose from 'mongoose';
import AiStoreCall, { AiStoreCallAudit, AI_STORE_CALL_LIVE_STATUSES, IAiStoreCall } from '../models/AiStoreCall.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import Lead from '../models/lead.model';
import SmsOptOut from '../models/SmsOptOut.model';
import { CallLog, Conversation } from '../models/communication.model';
import ContactRestrictionIdentifier from '../models/ContactRestrictionIdentifier.model';
import { ApiError } from '../utils/ApiError';
import { lookupSmsConsent } from './smsConsent';
import { resolveContactRestriction, recordContactRestrictionAudit } from './contactRestriction.service';
import { resolveOutboundNumber } from './dealershipPhoneNumber.service';
import { normalizePhone } from './communication.service';
import { outboundOutcome, outboundStatus } from './callLifecycle.service';
import { postSystemMessage } from './dealDesk/queue';
import { addLeadNoteAndNotify } from '../utils/leadNote';
import { summarizeCallTranscript } from './callSummary.service';
import {
  createGeminiClient,
  createCompletionWithFallback,
  hasGeminiApiKey,
} from '../utils/aiOutboundSafety';
import * as telnyx from './telnyx.service';
import logger from '../utils/logger';
import {
  AI_CALL_DISCLOSURE,
  AI_CALL_REFUSAL,
  AiCallRefusalReason,
  aiCallsEnabled,
  consentRefusal,
  customerAskedForHuman,
  customerAskedToStopCalling,
  phonesMatch,
  preflightAiCall,
  restrictionRefusal,
  safeSpokenReply,
} from './aiStoreCallGates';

const HOURLY_LIMIT = 20;
const gemini = createGeminiClient();
const GENERATION_MODEL = process.env.AI_AGENT_GEMINI_MODEL || 'gemini-flash-lite-latest';
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-lite-latest';

export interface StartAiCallInput {
  organizationId: string;
  keyId: string;
  dealNumber?: unknown;
  leadId?: unknown;
  deals?: unknown;
  leads?: unknown;
  phones?: unknown;
  purpose?: unknown;
  brief?: unknown;
  questions?: unknown;
  allowedTopics?: unknown;
  maxMinutes?: unknown;
  callbackWebhookUrl?: unknown;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function refusalStatus(reason: AiCallRefusalReason): number {
  if (reason === 'disabled' || reason === 'notConfigured') return 503;
  if (reason === 'lookupFailed') return 503;
  if (reason === 'busy' || reason === 'hourly') return 429;
  if (reason === 'notFound') return 404;
  if (reason === 'missingTarget' || reason === 'missingBrief' || reason === 'list') return 400;
  return 403;
}

async function audit(input: {
  organizationId: string;
  keyId?: string;
  callId?: unknown;
  dealNumber?: number | null;
  leadId?: string | null;
  phone?: string | null;
  action: string;
  reason?: string | null;
  detail?: Record<string, unknown>;
}) {
  await AiStoreCallAudit.create({
    organizationId: input.organizationId,
    keyId: input.keyId || null,
    callId: input.callId || null,
    dealNumber: input.dealNumber ?? null,
    leadId: input.leadId || null,
    phone: input.phone || null,
    action: input.action,
    reason: input.reason || null,
    detail: input.detail || null,
  }).catch((err) => logger.warn({ err }, '[AiStoreCall] audit write failed'));
}

function refuse(reason: AiCallRefusalReason): never {
  throw new ApiError(refusalStatus(reason), AI_CALL_REFUSAL[reason], [{ reason }]);
}

function stringList(value: unknown, max: number, each: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ApiError(400, 'questions and allowedTopics must be lists');
  return value.map((item) => String(item || '').trim()).filter(Boolean).slice(0, max).map((item) => item.slice(0, each));
}

function callbackUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const url = String(value).trim();
  if (!/^https:\/\//i.test(url) || url.length > 500) throw new ApiError(400, 'callbackWebhookUrl must be an https URL');
  return url;
}

async function loadTarget(organizationId: string, dealNumber: number | null, leadId: string | null) {
  let deal: any = null;
  let lead: any = null;
  if (dealNumber) {
    deal = await DealDeskDeal.findOne({ organizationId, dealNumber }).lean();
    if (!deal) refuse('notFound');
    if (deal.customer?.leadId) {
      lead = await Lead.findOne({ _id: deal.customer.leadId, organizationId }).lean();
    }
  }
  if (leadId) {
    if (!mongoose.isValidObjectId(leadId)) refuse('notFound');
    const byId = await Lead.findOne({ _id: leadId, organizationId }).lean();
    if (!byId) refuse('notFound');
    if (lead && String(lead._id) !== String(byId._id)) refuse('phoneMismatch');
    lead = byId;
    if (!deal) {
      deal = await DealDeskDeal.findOne({ organizationId, 'customer.leadId': lead._id }).sort({ updatedAt: -1 }).lean();
    }
  }
  if (!deal) refuse('noDeal');
  const dealPhone = String(deal.customer?.phone || '').trim();
  const leadPhone = String(lead?.phone || '').trim();
  const phone = dealPhone || leadPhone;
  if (!phone) refuse('noPhone');
  if (dealPhone && leadPhone && !phonesMatch(dealPhone, leadPhone)) refuse('phoneMismatch');
  if (leadId && leadPhone && !phonesMatch(phone, leadPhone)) refuse('phoneMismatch');
  return { deal, lead, phone: normalizePhone(phone) };
}

export async function startAiStoreCall(input: StartAiCallInput): Promise<{ callId: string; status: string }> {
  const organizationId = String(input.organizationId || '');
  const preflight = preflightAiCall({
    enabled: aiCallsEnabled(),
    connectionId: String(process.env.TELNYX_CALL_CONTROL_CONNECTION_ID || ''),
    relayUrl: String(process.env.DEAL_DESK_AI_RELAY_URL || ''),
    dealNumber: input.dealNumber,
    leadId: input.leadId,
    deals: input.deals,
    leads: input.leads,
    phones: input.phones,
    purpose: input.purpose,
    brief: input.brief,
  });
  if (!preflight.ok) {
    await audit({ organizationId, keyId: input.keyId, action: 'refused', reason: preflight.reason });
    refuse(preflight.reason);
  }

  let target: Awaited<ReturnType<typeof loadTarget>>;
  try {
    target = await loadTarget(organizationId, preflight.dealNumber, preflight.leadId);
  } catch (err) {
    if (err instanceof ApiError) {
      await audit({
        organizationId,
        keyId: input.keyId,
        dealNumber: preflight.dealNumber,
        leadId: preflight.leadId,
        action: 'refused',
        reason: String((err.errors?.[0] as { reason?: string } | undefined)?.reason || err.message),
      });
    }
    throw err;
  }

  let consentBlock: AiCallRefusalReason | null = null;
  try {
    const [optOut, consent] = await Promise.all([
      SmsOptOut.findOne({ organizationId, phone: target.phone }).select('optedOut').lean(),
      lookupSmsConsent(organizationId, target.phone),
    ]);
    consentBlock = consentRefusal({
      optedOut: Boolean((optOut as { optedOut?: boolean } | null)?.optedOut),
      consentStatus: consent?.status || null,
      consented: Boolean(consent?.consented),
      revokedAt: consent?.revokedAt || null,
    }, false);
  } catch (err) {
    logger.warn({ err, organizationId }, '[AiStoreCall] consent lookup failed');
    consentBlock = consentRefusal(null, true);
  }
  if (consentBlock) {
    await audit({ organizationId, keyId: input.keyId, dealNumber: target.deal.dealNumber, leadId: target.lead ? String(target.lead._id) : null, phone: target.phone, action: 'refused', reason: consentBlock });
    refuse(consentBlock);
  }

  let restriction: 'allowed' | 'restricted' | 'unavailable' = 'unavailable';
  try {
    const check = await resolveContactRestriction({
      organizationId,
      phone: target.phone,
      leadId: target.lead?._id,
    });
    restriction = check.status;
  } catch (err) {
    logger.warn({ err, organizationId }, '[AiStoreCall] Do Not Contact lookup failed');
    restriction = 'unavailable';
  }
  const dnc = restrictionRefusal(restriction);
  if (dnc) {
    await audit({ organizationId, keyId: input.keyId, dealNumber: target.deal.dealNumber, leadId: target.lead ? String(target.lead._id) : null, phone: target.phone, action: 'refused', reason: dnc });
    refuse(dnc);
  }

  const live = await AiStoreCall.exists({ organizationId, status: { $in: [...AI_STORE_CALL_LIVE_STATUSES] } });
  if (live) {
    await audit({ organizationId, keyId: input.keyId, dealNumber: target.deal.dealNumber, phone: target.phone, action: 'refused', reason: 'busy' });
    refuse('busy');
  }
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recent = await AiStoreCall.countDocuments({ organizationId, createdAt: { $gte: hourAgo } });
  if (recent >= HOURLY_LIMIT) {
    await audit({ organizationId, keyId: input.keyId, dealNumber: target.deal.dealNumber, phone: target.phone, action: 'refused', reason: 'hourly' });
    refuse('hourly');
  }

  const caller = await resolveOutboundNumber({
    organizationId,
    channel: 'calls',
    leadId: target.lead?._id,
  }).catch(() => null);
  if (!caller?.number) {
    await audit({ organizationId, keyId: input.keyId, dealNumber: target.deal.dealNumber, phone: target.phone, action: 'refused', reason: 'noStoreNumber' });
    refuse('noStoreNumber');
  }

  const maxMinutesRaw = input.maxMinutes === undefined || input.maxMinutes === null || input.maxMinutes === '' ? 5 : Number(input.maxMinutes);
  const maxMinutes = Number.isFinite(maxMinutesRaw) ? Math.min(15, Math.max(1, Math.round(maxMinutesRaw))) : 5;
  const relayToken = crypto.randomBytes(24).toString('hex');
  let call: IAiStoreCall;
  try {
    call = await AiStoreCall.create({
      organizationId,
      keyId: input.keyId,
      dealId: target.deal._id,
      dealNumber: target.deal.dealNumber,
      leadId: target.lead?._id || null,
      phone: target.phone,
      fromNumber: caller.number,
      purpose: String(input.purpose).trim().slice(0, 300),
      brief: String(input.brief).trim().slice(0, 4000),
      questions: stringList(input.questions, 8, 240),
      allowedTopics: stringList(input.allowedTopics, 12, 80),
      maxMinutes,
      callbackWebhookUrl: callbackUrl(input.callbackWebhookUrl),
      status: 'dialing',
      relayTokenHash: hashToken(relayToken),
      relayToken,
      startedAt: new Date(),
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      await audit({ organizationId, keyId: input.keyId, dealNumber: target.deal.dealNumber, phone: target.phone, action: 'refused', reason: 'busy' });
      refuse('busy');
    }
    throw err;
  }

  const conversation = await Conversation.findOneAndUpdate(
    { orgId: organizationId, customerPhone: target.phone },
    {
      $setOnInsert: {
        orgId: organizationId,
        customerPhone: target.phone,
        leadId: target.lead?._id || null,
        customerName: [target.deal.customer?.firstName, target.deal.customer?.lastName].filter(Boolean).join(' ') || undefined,
        messageCount: 0,
      },
    },
    { upsert: true, new: true },
  );
  const callLog = await CallLog.create({
    orgId: organizationId,
    leadId: target.lead?._id || null,
    conversationId: conversation._id,
    direction: 'outbound',
    from: caller.number,
    to: target.phone,
    status: 'ringing',
    placedBy: { userId: 'deal-desk-ai', name: 'Deal Desk AI' },
    startedAt: new Date(),
    customerName: conversation.customerName,
    lineLabel: caller.label || undefined,
  });
  call.callLogId = callLog._id;
  await call.save();

  try {
    const dialed = await telnyx.dialCall({
      connectionId: String(process.env.TELNYX_CALL_CONTROL_CONNECTION_ID || ''),
      to: target.phone,
      from: caller.number,
      clientState: { kind: 'ai-store-call', callId: String(call._id) },
      commandId: `ai-store-dial-${call._id}`,
    });
    call.providerCallControlId = dialed?.data?.call_control_id || null;
    call.providerCallSessionId = dialed?.data?.call_session_id || null;
    call.recordingId = dialed?.data?.recording_id || null;
    await call.save();
    if (call.providerCallControlId) {
      await CallLog.updateOne({ _id: callLog._id }, { $set: { providerCallControlId: call.providerCallControlId, providerCallSessionId: call.providerCallSessionId } });
    }
  } catch (err) {
    logger.error({ err, callId: String(call._id) }, '[AiStoreCall] dial failed');
    await finishAiStoreCall(call, { cause: 'dial-failed', failed: true, endReason: 'failed' });
    await audit({ organizationId, keyId: input.keyId, callId: call._id, dealNumber: call.dealNumber, phone: call.phone, action: 'failed', reason: 'dial-failed' });
    throw new ApiError(502, 'The store line could not place the call.');
  }

  relayTokens.set(String(call._id), relayToken);
  await audit({ organizationId, keyId: input.keyId, callId: call._id, dealNumber: call.dealNumber, leadId: call.leadId ? String(call.leadId) : null, phone: call.phone, action: 'started', reason: 'dialing' });
  return { callId: String(call._id), status: call.status };
}

const relayTokens = new Map<string, string>();

export function relayTokenFor(callId: string): string | null {
  return relayTokens.get(callId) || null;
}

export function relayUrlFor(callId: string, token: string): string {
  const base = String(process.env.DEAL_DESK_AI_RELAY_URL || '').replace(/\/$/, '');
  const join = base.includes('?') ? '&' : '?';
  return `${base}${join}callId=${encodeURIComponent(callId)}&token=${encodeURIComponent(token)}`;
}

export async function authorizeRelay(callId: string, token: string): Promise<IAiStoreCall | null> {
  if (!mongoose.isValidObjectId(callId) || !token) return null;
  const call = await AiStoreCall.findById(callId);
  if (!call || call.relayTokenHash !== hashToken(token)) return null;
  if (!AI_STORE_CALL_LIVE_STATUSES.includes(call.status as typeof AI_STORE_CALL_LIVE_STATUSES[number])) return null;
  return call;
}

function decodeState(value: unknown): { kind?: string; callId?: string } | null {
  try {
    return value ? JSON.parse(Buffer.from(String(value), 'base64').toString('utf8')) : null;
  } catch {
    return null;
  }
}

async function findCallFromPayload(payload: any): Promise<IAiStoreCall | null> {
  const state = decodeState(payload?.client_state);
  if (String(state?.kind || '').startsWith('ai-store') && state?.callId && mongoose.isValidObjectId(state.callId)) {
    return AiStoreCall.findById(state.callId);
  }
  // Telnyx usually echoes client_state. If a later event omits it, match only a
  // live AI call, and only when Mongo is already connected so unit tests that
  // mock the rep webhook never wait on a buffered query.
  if (!payload?.client_state && payload?.call_control_id && mongoose.connection.readyState === 1) {
    return AiStoreCall.findOne({
      providerCallControlId: String(payload.call_control_id),
      status: { $in: [...AI_STORE_CALL_LIVE_STATUSES] },
    });
  }
  return null;
}

export async function handleAiStoreCallEvent(type: string, payload: any): Promise<boolean> {
  const state = decodeState(payload?.client_state);
  const tagged = String(state?.kind || '').startsWith('ai-store');
  const call = await findCallFromPayload(payload);
  if (!call) return false;

  if (type === 'call.answered') {
    const updated = await AiStoreCall.findOneAndUpdate(
      { _id: call._id, status: 'dialing' },
      { $set: { status: 'disclosing', answeredAt: new Date(), providerCallControlId: payload.call_control_id || call.providerCallControlId } },
      { new: true },
    );
    if (!updated) return true;
    if (updated.callLogId) {
      await CallLog.updateOne({ _id: updated.callLogId }, { $set: { status: 'in-progress', answeredAt: new Date() } });
    }
    await telnyx.speakCall(
      String(updated.providerCallControlId),
      AI_CALL_DISCLOSURE,
      { kind: 'ai-store-disclosure', callId: String(updated._id) },
      `ai-store-disclosure-${updated._id}`,
    );
    await audit({ organizationId: String(updated.organizationId), callId: updated._id, action: 'answered', reason: 'disclosure-started' });
    const limitMs = updated.maxMinutes * 60 * 1000;
    setTimeout(() => {
      void endForTimeLimit(String(updated._id));
    }, limitMs).unref?.();
    return true;
  }

  if (type === 'call.speak.ended' && state?.kind === 'ai-store-disclosure') {
    if (payload?.status && payload.status !== 'completed') {
      await finishAiStoreCall(call, { cause: 'disclosure-failed', failed: true, endReason: 'failed' });
      return true;
    }
    const stored = await AiStoreCall.findById(call._id).select('+relayToken');
    const token = stored?.relayToken || relayTokenFor(String(call._id));
    if (!token || !call.providerCallControlId) {
      await finishAiStoreCall(call, { cause: 'relay-token-missing', failed: true, endReason: 'failed' });
      return true;
    }
    await AiStoreCall.updateOne({ _id: call._id }, { $set: { status: 'talking', disclosureCompletedAt: new Date() } });
    await telnyx.startConversationRelay(String(call.providerCallControlId), {
      url: relayUrlFor(String(call._id), token),
      greeting: 'Thanks for staying on the line. How can I help with your deal today?',
      commandId: `ai-store-relay-${call._id}`,
      clientState: { kind: 'ai-store-call', callId: String(call._id) },
    });
    await audit({ organizationId: String(call.organizationId), callId: call._id, action: 'disclosure', reason: 'relay-started' });
    return true;
  }

  if (type === 'call.hangup' || type === 'call.conversation.ended') {
    await finishAiStoreCall(call, {
      cause: payload?.hangup_cause,
      sipCode: payload?.sip_hangup_cause || payload?.sip_code,
      endReason: call.endReason || 'hangup',
    });
    return true;
  }

  return tagged;
}

async function endForTimeLimit(callId: string) {
  const call = await AiStoreCall.findById(callId);
  if (!call || !AI_STORE_CALL_LIVE_STATUSES.includes(call.status as typeof AI_STORE_CALL_LIVE_STATUSES[number])) return;
  call.endReason = 'max_minutes';
  await call.save();
  if (call.providerCallControlId) await telnyx.hangupCall(call.providerCallControlId).catch(() => undefined);
}

export async function appendTranscript(callId: string, line: string) {
  const text = String(line || '').trim();
  if (!text) return;
  const call = await AiStoreCall.findById(callId);
  if (!call) return;
  call.transcript = `${call.transcript ? `${call.transcript}\n` : ''}${text}`.slice(-12000);
  await call.save();
}

export async function runAiStoreCallTurn(call: IAiStoreCall, customerText: string): Promise<{ say: string; end: boolean }> {
  const spoken = String(customerText || '').trim();
  await appendTranscript(String(call._id), `Customer: ${spoken}`);
  if (customerAskedToStopCalling(spoken)) {
    await markDoNotContact(call);
    const say = 'Understood. We will not call you again. Goodbye.';
    await appendTranscript(String(call._id), `AI: ${say}`);
    call.endReason = 'stop_calling';
    call.salesOutcome = 'do_not_call';
    call.nextStep = 'Do not call. A manager must remove Do Not Contact before any later call.';
    await call.save();
    return { say, end: true };
  }
  if (customerAskedForHuman(spoken)) {
    const say = 'I can have a sales rep call you back. I will end this call now so they can follow up.';
    await appendTranscript(String(call._id), `AI: ${say}`);
    call.endReason = 'human_requested';
    call.salesOutcome = 'callback_requested';
    call.nextStep = 'A sales rep should call the customer back.';
    await call.save();
    return { say, end: true };
  }

  let say = 'I can have a sales rep follow up with you.';
  if (hasGeminiApiKey()) {
    try {
      const completion: any = await createCompletionWithFallback(gemini, {
        model: GENERATION_MODEL,
        temperature: 0.2,
        max_tokens: 220,
        messages: [
          { role: 'system', content: callPrompt(call) },
          { role: 'user', content: `Customer just said: ${spoken}\nTranscript so far:\n${call.transcript}` },
        ],
      }, GEMINI_FALLBACK_MODEL, 'AiStoreCall');
      const raw = String(completion?.choices?.[0]?.message?.content || '');
      const parsed = parseTurn(raw);
      say = safeSpokenReply(parsed.say || raw, call.brief);
      if (parsed.answers?.length) {
        call.answers = parsed.answers;
      }
      if (parsed.salesOutcome) call.salesOutcome = parsed.salesOutcome.slice(0, 80);
      if (parsed.nextStep) call.nextStep = parsed.nextStep.slice(0, 300);
      await call.save();
    } catch (err) {
      logger.warn({ err, callId: String(call._id) }, '[AiStoreCall] turn generation failed');
    }
  }
  await appendTranscript(String(call._id), `AI: ${say}`);
  return { say, end: false };
}

function callPrompt(call: IAiStoreCall): string {
  return [
    'You are a dealership AI assistant on a recorded phone call.',
    'Speak only about this customer\'s existing deal.',
    'Use only the brief. Never promise a price, approval, rate, payment, or auction detail unless that exact fact is written in the brief.',
    'If the customer asks for a person, say a sales rep will call back.',
    'If the customer says stop calling, say you will not call again.',
    `Purpose: ${call.purpose}`,
    `Brief: ${call.brief}`,
    `Allowed topics: ${(call.allowedTopics || []).join('; ') || 'the brief only'}`,
    `Questions to learn: ${(call.questions || []).join(' | ') || 'none'}`,
    'Reply with JSON only: {"say":"short spoken sentence","salesOutcome":"","nextStep":"","answers":[{"question":"","answer":""}]}',
  ].join('\n');
}

function parseTurn(raw: string): { say?: string; salesOutcome?: string; nextStep?: string; answers?: { question: string; answer: string }[] } {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return { say: raw };
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    const answers = Array.isArray(parsed.answers)
      ? parsed.answers.map((item: any) => ({ question: String(item?.question || '').slice(0, 240), answer: String(item?.answer || '').slice(0, 400) })).filter((item: { question: string }) => item.question)
      : [];
    return {
      say: typeof parsed.say === 'string' ? parsed.say : undefined,
      salesOutcome: typeof parsed.salesOutcome === 'string' ? parsed.salesOutcome : undefined,
      nextStep: typeof parsed.nextStep === 'string' ? parsed.nextStep : undefined,
      answers,
    };
  } catch {
    return { say: raw };
  }
}

async function markDoNotContact(call: IAiStoreCall) {
  if (!call.leadId) return;
  const lead: any = await Lead.findOne({ _id: call.leadId, organizationId: call.organizationId });
  if (!lead || lead.status === 'Do Not Contact') return;
  const fromStatus = String(lead.status || '');
  lead.status = 'Do Not Contact';
  lead.statusHistory = lead.statusHistory || [];
  lead.statusHistory.push({ from: fromStatus, to: 'Do Not Contact', changedAt: new Date(), reason: 'Customer asked the AI caller to stop calling' });
  await lead.save();
  const phone = String(lead.normalizedPhone || call.phone || '');
  if (phone) {
    await ContactRestrictionIdentifier.updateOne(
      { organizationId: call.organizationId, leadId: lead._id, kind: 'phone', value: phone, active: true },
      { $setOnInsert: { organizationId: call.organizationId, leadId: lead._id, kind: 'phone', value: phone, active: true, createdBy: 'deal-desk-ai' } },
      { upsert: true },
    );
  }
  await recordContactRestrictionAudit({
    organizationId: call.organizationId,
    leadId: lead._id,
    event: 'dnc_applied',
    actor: { kind: 'ai', userId: 'deal-desk-ai', name: 'Deal Desk AI' },
    channel: 'call',
    purpose: 'customer_asked_to_stop_calling',
    fromStatus,
    toStatus: 'Do Not Contact',
    reason: 'Customer asked the AI caller to stop calling',
    callLogId: call.callLogId,
  });
}

export async function finishAiStoreCall(call: IAiStoreCall, input: { cause?: unknown; sipCode?: unknown; failed?: boolean; endReason?: string }) {
  const current = await AiStoreCall.findOne({ _id: call._id, status: { $in: [...AI_STORE_CALL_LIVE_STATUSES, 'dialing'] } });
  if (!current) return AiStoreCall.findById(call._id);
  const endedAt = new Date();
  const answered = Boolean(current.answeredAt);
  const outcome = outboundOutcome({ answered, cause: input.cause, localHangup: input.endReason === 'max_minutes' || input.endReason === 'human_requested' || input.endReason === 'stop_calling' });
  const durationSec = current.answeredAt ? Math.max(0, Math.round((endedAt.getTime() - new Date(current.answeredAt).getTime()) / 1000)) : 0;
  const summary = current.transcript ? await summarizeCallTranscript(current.transcript, false).catch(() => null) : null;
  current.status = input.failed ? 'failed' : 'completed';
  current.endedAt = endedAt;
  current.durationSec = durationSec;
  current.telephonyOutcome = outcome;
  current.hangupCause = input.cause ? String(input.cause).slice(0, 80) : null;
  current.endReason = input.endReason || current.endReason || 'hangup';
  current.summary = summary?.points?.join(' ') || current.summary || null;
  if (!current.salesOutcome) current.salesOutcome = answered ? 'reached' : outcome;
  if (!current.nextStep) current.nextStep = answered ? 'Review the call and follow up if needed.' : 'Try again only after a person decides to call.';
  await current.save();
  relayTokens.delete(String(current._id));

  if (current.callLogId) {
    await CallLog.updateOne({ _id: current.callLogId }, {
      $set: {
        status: outboundStatus(outcome, input.failed === true),
        outcome,
        endedAt,
        durationSec,
        hangupCause: current.hangupCause,
        aiSummary: current.summary,
        aiTranscriptExcerpt: current.transcript.slice(0, 500),
        aiNextStep: current.nextStep,
        aiSalesOutcome: current.salesOutcome,
      },
    });
  }

  const excerpt = current.transcript.replace(/\s+/g, ' ').trim().slice(0, 280);
  const line = [
    `AI call ${current.salesOutcome || outcome}.`,
    current.nextStep ? `Next step: ${current.nextStep}` : '',
    excerpt ? `Transcript: ${excerpt}` : '',
  ].filter(Boolean).join(' ');

  if (current.leadId) {
    await addLeadNoteAndNotify({
      organizationId: String(current.organizationId),
      leadId: String(current.leadId),
      text: line.slice(0, 5000),
      authorType: 'ai',
      authorName: 'Deal Desk AI',
      suppressNotification: true,
    }).catch((err) => logger.warn({ err }, '[AiStoreCall] lead note failed'));
  }
  if (current.dealId) {
    await postSystemMessage({ _id: current.dealId, organizationId: current.organizationId }, line.slice(0, 4000), 'ai');
  }
  await deliverCallback(current);
  await audit({ organizationId: String(current.organizationId), callId: current._id, dealNumber: current.dealNumber, phone: current.phone, action: 'ended', reason: current.endReason });
  return current;
}

async function deliverCallback(call: IAiStoreCall) {
  const url = String(call.callbackWebhookUrl || '');
  const secret = String(process.env.DEAL_DESK_AI_CALLBACK_SECRET || '');
  if (!url || !secret || call.webhookDeliveredAt) return;
  const body = JSON.stringify(publicCall(call));
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Suprah-Signature': signature },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      call.webhookDeliveredAt = new Date();
      await call.save();
    }
  } catch (err) {
    logger.warn({ err, callId: String(call._id) }, '[AiStoreCall] callback webhook failed');
  }
}

export function publicCall(call: IAiStoreCall) {
  return {
    callId: String(call._id),
    status: call.status,
    duration: call.durationSec ?? null,
    telephonyOutcome: call.telephonyOutcome || null,
    transcript: call.transcript || '',
    summary: call.summary || null,
    salesOutcome: call.salesOutcome || null,
    nextStep: call.nextStep || null,
    answers: call.answers || [],
    dealNumber: call.dealNumber ?? null,
    leadId: call.leadId ? String(call.leadId) : null,
  };
}

export async function readAiStoreCall(organizationId: string, callId: string) {
  if (!mongoose.isValidObjectId(callId)) throw new ApiError(404, 'Call not found');
  const call = await AiStoreCall.findOne({ _id: callId, organizationId });
  if (!call) throw new ApiError(404, 'Call not found');
  return publicCall(call);
}

export async function hangupAiStoreCall(call: IAiStoreCall) {
  if (call.providerCallControlId) await telnyx.hangupCall(call.providerCallControlId).catch(() => undefined);
}
