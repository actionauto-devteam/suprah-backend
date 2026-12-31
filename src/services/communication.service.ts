import mongoose from "mongoose";
import { startVoicemailRecording } from "./callRecording.service";
import { CallRecordingSettings } from "../models/CallRecording.model";
import { buildVoicemailGreeting } from "../utils/voicemailGreeting";
import {
  Conversation,
  CommunicationMessage,
  CallLog,
  TelephonyCredential,
  TelephonyTabCredential,
  IActorRef,
  ICommunicationMessage,
} from "../models/communication.model";
import { firstContactForConversation } from "../utils/leadFirstContact";
import * as telnyx from "./telnyx.service";
import { getSocketIO } from "../utils/socketEmitter";
import { orgEventRoom } from "../utils/crmStaffRoom";
import { ApiError } from "../utils/ApiError";
import Organization from "../models/Organization.model";
import Appointment from "../models/Appointment.model";
import User from "../models/User.model";
import { addLeadNoteAndNotify } from "../utils/leadNote";
import { writeAiHandoff } from "./aiHandoffRouting.service";
import { notifyExternalRepSafe } from "./externalRepNotify";
import { describeSmsFailure } from "../utils/smsFailure";
import { readableSmsErrorDetail, telnyxDeliveryErrorDetail } from "../utils/telnyxDeliveryErrors";
import { assertSmsDestination, isSmsDestinationError, resolveSmsDestination, SmsDestinationPolicy } from "../utils/smsDestination";
import { recordAppointmentSmsDelivery } from "../utils/appointmentSmsNotice";
import { assertContactAllowed, auditActorFromRef, checkContactForSend, isContactRestrictedError, contactRestrictionSkipReason, resolveContactRestriction } from "./contactRestriction.service";
import WebChatSession from "../models/WebChatSession.model";
import { authorizeOutboundCall, grantCallbackPermission } from "./callbackPermission.service";
import { notificationTemplates } from "../utils/notificationTemplates";
import { CALENDAR_TZ } from "../constants/calendarTimezone";
import {
  appointmentKindNote,
  appointmentTypeKey,
  appointmentTypeLabel,
  isRemoteAppointmentType,
} from "../utils/appointmentType";
import SmsOptOut from "../models/SmsOptOut.model";
import IntakeClaim from "../models/IntakeClaim.model";
import SmsCampaignRecipient from "../models/SmsCampaignRecipient.model";
import Vehicle from "../models/Vehicle.model";
import AiAgentLog from "../models/AiAgentLog.model";
import {
  resolveAiAgentSettings,
  processAlexTurn,
} from "./aiAgent.service";
import { getRelevantAiCoaching } from "./aiAgentCoaching.service";
import { buildSmsTranscript, resolveCurrentVehicleAndPrice } from "./aiReplyContext.service";
import { carfaxLinkFromVehicle } from "../utils/aiCustomerOutboundGuard";
import { describeVehicleInterest } from "./vehicleInterest.service";
import { queueShadowDraft, queueShadowAttentionSkip, ShadowDraftSource } from "./aiShadowDraft.service";
import {
  resolveVehicleContextForReply,
  buildVehicleContextNote,
  formatVehicleLabel,
  loadPhoneLeads,
  classifyInquiryScope,
} from "./vehicleInquiryContext.service";
import { resolveOrgSystemUserId } from "../utils/orgSystemUser";
import { resolveAiAgentIdentity } from "../utils/aiAgentIdentity";
import { retryDbWrite } from "../utils/retryDbWrite";
import { LEAD_SOURCE } from "../constants/leadSource";
import { getLeadIntakeMode } from "./leadIntakeControl.service";
import type { LeadIntakeMode } from "../models/LeadIntakeControl.model";
import { LIFECYCLE_TERMINAL_STATUSES } from "../constants/leadStatus";
import { moveConversationToLead } from "../utils/conversationOwnership";
import {
  CONFIRM_KEYWORDS,
  HELP_KEYWORDS,
  NOT_INTERESTED_KEYWORDS,
  OPT_IN_KEYWORDS,
  OPT_OUT_KEYWORDS,
  RESCHEDULE_KEYWORDS,
  isSmsKeyword,
  normalizeSmsCommand,
} from "../utils/smsKeywords";
import { isReactionText } from "../utils/courtesyReply";

const lifecycleIntake = () => import("./leadIntake.service");
const appointmentTexts = () => import("./appointmentTexts.service");
const inquiryRecords = () => import("./leadInquiry.service");
const notifyLeadPeople = async (input: LeadNoticeInput) => (await import("./leadNoticeRouting.service")).notifyLeadPeople(input);
import { getInboundRoutingConfig, getConfiguredInboundOrganization, routingGroupRecipients } from './callRoutingConfig.service';
import { allLocationsRing } from './allLocationsRing.service';
import CrmUser from "../models/CrmUser.model";
import UnifiedPushService from "./unifiedPush.service";
import { leadDisplayName, notifyLeadMessage, notifyLeadMessageUnlessHandoff } from "./leadMessageNotice.service";
import type { LeadNoticeInput } from "./leadNoticeRouting.service";
import { loadReplyKnowledge } from "./aiKnowledgeRuntime.service";
import { DealershipLine, findDealershipLine, leadFieldsForLine, resolveCallLocationCode, resolveOutboundNumber } from './dealershipPhoneNumber.service';
import { closeOutboundCall, markOutboundAnswered } from './callLifecycle.service';
import { isRequestTimeout, isTelnyxRejection, TelnyxError } from './telnyxErrors';
import { isDealershipNumber } from './dealershipOwnNumbers.service';
import { inboundTextOf, isPictureOnly, mediaLabel, prepareOutgoingTextFiles, storeIncomingTextMedia, type OutgoingTextFile } from './textMedia.service';
import { IvrInboundClaim } from '../models/CallRoutingConfig.model';
import { AttentionCheck, beginAiAttentionCheck, finishAiAttentionCheck, screenAiHumanAttention,
  canSendAiReply, assertAiReplyAllowed, AiReplySuppressedError, claimAiGeneration, claimAiReplyDispatch,
  attentionOrgIds, recoverAiHumanAttention, screenAiHumanAttentionFast } from './aiHumanAttention.service';
import { resolveAiChannelMode, decideAiDelivery, assertAiDispatchAllowed, isAttentionScreeningMode, AiWorkflow } from './aiOperatingMode.service';
import { resolveSalesRepSettings } from './aiSalesRepSettings.service';
import { canSendAutomatedText, claimAutomatedOutreachLock, noteOpenDealInternalOnly } from './aiSalesRepGate.service';
import { buildSoldVehicleContextNote } from './aiSalesRepVehicle.service';
import { logSalesRepTiming, markSalesRepTiming, startSalesRepTiming, type SalesRepTiming } from '../utils/aiSalesRepTiming';
import { customerNumberOf, dealershipNumberOf, LIVE_CALL_STATUSES, liveCallCutoff } from "../utils/callActivity";
import { markLeadAwaitingReply, recordLeadAnswered, recordPhoneAnswered, touchLeadActivity, touchLeadEngagement } from "../utils/leadActivity";
import { initializeIvr, handleIvrGather, handleIvrCustomerAnswered, emitIvrCall, clearIvrTimer, canReceiveIvrCall, ivrAgentFailed, recoverIvrCalls, startHoldAudio, stopHoldAudio, armIvrTimer } from './ivr.service';

const AI_AGENT_ACTOR_ID = "ai-agent";

function emitToOrg(orgId: any, event: string, payload: any) {
  try {
    const io = getSocketIO();
    if (!io || !orgId) return;
    io.to(orgEventRoom(String(orgId), event)).emit(event, { ...payload, orgId: String(orgId) });
  } catch {
    /* socket emission must never break a request or webhook */
  }
}

const RING_TIMEOUT_MS = 35_000;
const RING_RETRY_MIN_MS = 5_000;
const BROWSER_ANSWER_WINDOW_MS = 25_000;
const LEGACY_TRANSFER_WAIT_MS = 50_000;
const INCOMING_CALL_PUSH_TTL_SECONDS = 60;
const TAB_SLOT_LIMIT = 10;
const TAB_LINE_LIMIT = 12;
const TAB_CLEANUP_BATCHES = 10;
const TAB_CREDENTIAL_IDLE_MS = 48 * 60 * 60 * 1000;
const TAB_CREDENTIAL_CLEANUP_MS = 6 * 60 * 60 * 1000;

/** Resolve the tenant dealership's display name for voice/SMS copy. */
export async function resolveDealerName(organizationId: any): Promise<string> {
  if (!organizationId) return "Your Dealership";
  try {
    const org = await Organization.findById(organizationId).select("name").lean();
    return org?.name || "Your Dealership";
  } catch {
    return "Your Dealership";
  }
}

/** Resolve the org's review link. Organization.metadata.reviewLinks holds
 *  per-location overrides (matched against Vehicle.dealerCity, case-
 *  insensitive); Organization.metadata.reviewLink is the default/fallback,
 *  used when no location is given or no location matches. Both are set via
 *  the org-settings PATCH. */
export async function resolveReviewLink(
  organizationId: any,
  dealerCity?: string | null,
): Promise<string | null> {
  if (!organizationId) return null;
  try {
    const org = await Organization.findById(organizationId).select("metadata").lean();
    const metadata = (org?.metadata as any) || {};

    if (dealerCity && dealerCity.trim()) {
      const target = dealerCity.trim().toLowerCase();
      const perLocation = Array.isArray(metadata.reviewLinks) ? metadata.reviewLinks : [];
      const match = perLocation.find(
        (row: any) => typeof row?.location === "string" && row.location.trim().toLowerCase() === target,
      );
      if (match?.url && typeof match.url === "string" && match.url.trim()) {
        return match.url.trim();
      }
    }

    const link = metadata.reviewLink;
    return typeof link === "string" && link.trim() ? link.trim() : null;
  } catch {
    return null;
  }
}

function buildMissedCallMessage(dealerName: string): string {
  return `Thank you for calling ${dealerName}. All of our team members are currently unavailable. Please send us a text message and we will get back to you as soon as possible.`;
}


async function startVoicemail(call: any): Promise<void> {
  const dealerName = await resolveDealerName(call.orgId);
  const saved: any = await CallRecordingSettings.findOne({ organizationId: String(call.orgId) }).select('voicemailGreeting').lean().catch(() => null);
  const greeting = String(saved?.voicemailGreeting || '').trim() || buildVoicemailGreeting(dealerName);
  try {
    if (!call.routing?.customerAnswered) await telnyx.answerCall(call.providerCallControlId);
    await telnyx.speakIvr(call.providerCallControlId, greeting, {
      kind: 'voicemail-greeting', callLogId: String(call._id), revision: call.routing?.revision ?? 0,
    });
  } catch (err) {
    console.error("[voicemail] Greeting could not play; using the short missed-call message", err);
    await telnyx.playMissedAndHangup(call.providerCallControlId, buildMissedCallMessage(dealerName)).catch(() => {});
  }
}

export function senderIntro(dealerName: string, agentName?: string | null): string {
  return agentName ? `${agentName} from ${dealerName}` : dealerName;
}

async function resolveSenderIntro(orgId: any): Promise<string> {
  const [dealerName, agent] = await Promise.all([resolveDealerName(orgId), resolveAiAgentIdentity(orgId)]);
  return senderIntro(dealerName, agent.name);
}

async function automatedActor(orgId: any): Promise<IActorRef> {
  const agent = await resolveAiAgentIdentity(orgId);
  return { userId: "system", name: agent.displayName };
}

export function buildMissedCallTextBackMessage(sender: string): string {
  return `Hi, this is ${sender}. Sorry we missed your call! Reply to this text and we'll get right back to you. Reply STOP to opt out.`;
}

export class SmsDeliveryUncertainError extends Error {
  messageId: string;
  providerMessageId: string;
  constructor(message: string, info: { messageId: string; providerMessageId: string }) {
    super(message);
    this.name = "SmsDeliveryUncertainError";
    this.messageId = info.messageId;
    this.providerMessageId = info.providerMessageId;
  }
}

const SMS_PROVIDER_NOT_REACHED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

function isDefiniteSmsRejection(err: any): boolean {
  const LocalBlock = telnyx.LocalUiAcceptanceModeBlockedError;
  if (typeof LocalBlock === "function" && err instanceof LocalBlock) return true;
  if (SMS_PROVIDER_NOT_REACHED.has(err?.cause?.code ?? err?.code)) return true;
  const status = Number(err?.status);
  return Number.isInteger(status) && ((status >= 400 && status < 500) || status === 503);
}

export async function isSmsOptedOut(orgId: any, phone: string): Promise<boolean> {
  const record: any = await SmsOptOut.findOne({
    organizationId: String(orgId),
    phone: normalizePhone(phone),
  })
    .select("optedOut")
    .lean();
  return Boolean(record?.optedOut);
}

export async function sendAutomatedSms(opts: {
  orgId: any;
  toPhone: string;
  body: string;
  customerId?: any;
  customerName?: string;
  leadId?: any;
  aiWorkflow?: AiWorkflow;
  senderName?: string;
  uncertainOnTransportError?: boolean;
}): Promise<boolean> {
  if (await isSmsOptedOut(opts.orgId, opts.toPhone)) return false;
  const { aiWorkflow, senderName, ...rest } = opts;
  await sendSmsFromUser({
    ...rest,
    answersCustomer: aiWorkflow === "sms_reply",
    user: senderName ? { userId: "system", name: senderName } : await automatedActor(opts.orgId),
    beforeDispatch: aiWorkflow ? aiSmsDispatchGuard(opts.orgId, aiWorkflow, opts.toPhone, opts.leadId) : undefined,
  });
  return true;
}

async function sendAutomatedReplySms(opts: Parameters<typeof sendAutomatedSms>[0]): Promise<boolean> {
  try {
    return await sendAutomatedSms(opts);
  } catch (err) {
    if (isContactRestrictedError(err)) {
      console.warn("[comm] automatic SMS reply skipped: customer is not contactable", {
        restricted: err.restricted,
        leadId: opts.leadId ? String(opts.leadId) : undefined,
      });
      return false;
    }
    if (!isSmsDestinationError(err)) throw err;
    console.warn("[comm] automatic SMS reply skipped:", {
      reason: err.reason,
      leadId: opts.leadId ? String(opts.leadId) : undefined,
    });
    return false;
  }
}

function aiSmsDispatchGuard(orgId: any, workflow: AiWorkflow, toPhone: string, leadId?: any) {
  return async () => {
    await assertAiDispatchAllowed({ organizationId: orgId, channel: "sms", workflow, toPhone, leadId });
  };
}

/** Same opt-out guard as sendAutomatedSms, but attributed to the staff
 *  member who actually triggered the send (e.g. a campaign) instead of the
 *  system actor, so the conversation thread shows who sent it. */
export async function sendStaffAttributedSms(opts: {
  orgId: any;
  toPhone: string;
  body: string;
  customerId?: any;
  customerName?: string;
  leadId?: any;
  actor: IActorRef;
  beforeSend?: () => Promise<void>;
  beforeDispatch?: () => Promise<void>;
  aiWorkflow?: AiWorkflow;
}): Promise<false | Awaited<ReturnType<typeof sendSmsFromUser>>> {
  if (await isSmsOptedOut(opts.orgId, opts.toPhone)) return false;
  let body = opts.body;
  if (opts.aiWorkflow) {
    const { guardCustomerOutboundText } = await import("../utils/aiCustomerOutboundGuard");
    const guarded = guardCustomerOutboundText(body, { internalOnly: true });
    if (guarded.action === "hold") return false;
    if (guarded.action === "strip") body = guarded.text;
  }
  const { actor, aiWorkflow, beforeDispatch, ...rest } = opts;
  const aiGuard = aiWorkflow ? aiSmsDispatchGuard(opts.orgId, aiWorkflow, opts.toPhone, opts.leadId) : undefined;
  return sendSmsFromUser({
    ...rest,
    body,
    user: actor,
    answersCustomer: aiWorkflow === "sms_reply",
    beforeDispatch: aiGuard || beforeDispatch
      ? async () => {
          await beforeDispatch?.();
          await aiGuard?.();
        }
      : undefined,
  });
}

async function automationTextsMissedCall(call: any): Promise<string | null> {
  try {
    const { automationForMissedCallText } = await import('./crmAutomationCalls.service');
    return await automationForMissedCallText(call);
  } catch (err) {
    console.error("[comm] missed-call automation check failed, sending the built-in text", err);
    return null;
  }
}

const TEXT_BACK_WINDOW_MS = 60 * 60 * 1000;

async function textBackClaimedEarlier(call: any): Promise<boolean> {
  if (!call?._id || !call.from) return false;
  const claimedAt = call.textBackSentAt ? new Date(call.textBackSentAt) : new Date();
  return Boolean(await CallLog.exists({
    orgId: call.orgId,
    from: call.from,
    _id: { $ne: call._id },
    $or: [
      { textBackSentAt: { $gte: new Date(claimedAt.getTime() - TEXT_BACK_WINDOW_MS), $lt: claimedAt } },
      { textBackSentAt: claimedAt, _id: { $lt: call._id } },
    ],
  }));
}

async function sendMissedCallTextBack(call: any): Promise<void> {
  const automation = await automationTextsMissedCall(call);
  if (automation) {
    console.info("[comm] missed-call text-back skipped: an automation sends its own text", { automation, callId: String(call?._id || "") });
    return;
  }
  if (await isDealershipNumber(call.orgId, call.from).catch(() => false)) {
    console.info("[comm] missed-call text-back skipped: the caller is a dealership number", { callId: String(call?._id || "") });
    return;
  }
  if (await textBackClaimedEarlier(call).catch(() => false)) {
    console.info("[comm] missed-call text-back skipped: this number already got one in the last hour", { callId: String(call?._id || "") });
    return;
  }
  try {
    const sender = await resolveSenderIntro(call.orgId);
    await sendAutomatedSms({
      orgId: call.orgId,
      toPhone: call.from,
      body: buildMissedCallTextBackMessage(sender),
      customerId: call.customerId,
      customerName: call.customerName,
      leadId: call.leadId,
    });
  } catch (err) {
    if (isContactRestrictedError(err)) {
      console.warn("[comm] missed-call text-back skipped: customer is not contactable", { restricted: err.restricted, callId: String(call?._id || "") });
      return;
    }
    console.error("[comm] missed-call text-back failed:", err);
  }
}

/** Customer phone fields to match inbound numbers against.
 *  Adjust to your Customer schema if needed. */

/* ------------------------------ phone utils ----------------------------- */

export function normalizePhone(raw: string): string {
  const digits = (raw || "").replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return digits;
  const only = digits.replace(/\D/g, "");
  if (only.length === 10) return `+1${only}`; // US default
  if (only.length === 11 && only.startsWith("1")) return `+${only}`;
  return `+${only}`;
}

const last10 = (p: string) => (p || "").replace(/\D/g, "").slice(-10);

/* --------------------------- customer matching -------------------------- */

export async function findCustomerByPhone(orgId: any, phone: string): Promise<any | null> {
  return findUniqueCustomerByPhone(String(orgId || ''), phone).catch(error => {
    console.error('[comm] Organization-scoped Customer lookup failed', error);
    return null;
  });
}

export async function findLeadByPhone(orgId: any, phone: string): Promise<any | null> {
  const normalizedPhone = normalizeIdentityPhone(phone);
  if (!orgId || !normalizedPhone) return null;
  let LeadModel: mongoose.Model<any>;
  try { LeadModel = mongoose.model('Lead'); } catch { return null; }
  const leads: any[] = [];
  const cursor = LeadModel.find({
    organizationId: orgId,
    $or: [{ normalizedPhone }, { normalizedPhone: null }],
  }).sort({ updatedAt: -1, _id: -1 }).maxTimeMS(5000).lean().cursor();
  try {
    for await (const lead of cursor) {
      if (normalizeIdentityPhone(lead.phone) === normalizedPhone) leads.push(lead);
    }
  } catch (error) {
    console.error('[comm] Organization-scoped Lead lookup failed', error);
    return null;
  } finally {
    await cursor.close();
  }
  if (!leads.length) return null;
  if (leads.some(lead => ['ambiguous', 'conflict'].includes(lead.customerLink?.status))) return null;
  const customers = new Set(leads.map(lead => String(lead.customerId || 'unresolved')));
  if (customers.size > 1) return null;
  return leads[0];
}


const APPOINTMENT_REPLY_WINDOW_HOURS = parseInt(process.env.APPOINTMENT_REPLY_WINDOW_HOURS || "72", 10);
const APPOINTMENT_ASK_GRACE_MS = 5 * 60 * 1000;

function appointmentAskedAt(appointment: any, afterConfirmation: boolean): number {
  const times = [appointment?.reminderSentAt, appointment?.confirmationRequestedAt, appointment?.dayBeforeReminderSentAt, afterConfirmation ? appointment?.confirmedReplyAt : null];
  return Math.max(...times.map((value) => new Date(value || 0).getTime()));
}

async function textedSince(conversationId: any, since: number): Promise<boolean> {
  if (!conversationId) return false;
  const latest: any = await CommunicationMessage.findOne({ conversationId, direction: "outbound" }).sort({ createdAt: -1 }).select("createdAt").lean();
  return Boolean(latest?.createdAt && new Date(latest.createdAt).getTime() > since + APPOINTMENT_ASK_GRACE_MS);
}

async function findAppointmentForReply(orgId: any, phone: string, conversationId?: any, leadId?: any, afterConfirmation = false): Promise<any | null> {
  const tail = last10(phone);
  if (tail.length < 7) return null;

  const now = Date.now();
  const askedAfter = new Date(now - APPOINTMENT_REPLY_WINDOW_HOURS * 60 * 60 * 1000);
  const contact: Record<string, unknown>[] = [{ "customerBooking.phone": { $regex: `${tail.split("").join("[^0-9]*")}$` } }];
  if (leadId && mongoose.isValidObjectId(leadId)) contact.push({ leadId });

  const appointment = await Appointment.findOne({
    organizationId: orgId,
    entryType: "appointment",
    status: { $in: ["scheduled", "confirmed"] },
    startTime: { $gte: new Date(now - 24 * 60 * 60 * 1000) },
    $and: [{ $or: contact }, { $or: [{ reminderSentAt: { $gte: askedAfter } }, { confirmationRequestedAt: { $gte: askedAfter } }, { dayBeforeReminderSentAt: { $gte: askedAfter } }, ...(afterConfirmation ? [{ confirmedReplyAt: { $gte: askedAfter } }] : [])] }],
  })
    .sort({ confirmationRequestedAt: -1, reminderSentAt: -1 })
    .catch(() => null);
  if (!appointment) return null;
  if (await textedSince(conversationId, appointmentAskedAt(appointment, afterConfirmation))) return null;
  return appointment;
}

async function findNoShowForReply(orgId: any, phone: string, conversationId?: any, leadId?: any): Promise<any | null> {
  const tail = last10(phone);
  if (tail.length < 7) return null;
  const askedAfter = new Date(Date.now() - APPOINTMENT_REPLY_WINDOW_HOURS * 60 * 60 * 1000);
  const contact: Record<string, unknown>[] = [{ "customerBooking.phone": { $regex: `${tail.split("").join("[^0-9]*")}$` } }];
  if (leadId && mongoose.isValidObjectId(leadId)) contact.push({ leadId });
  const appointment: any = await Appointment.findOne({
    organizationId: orgId,
    entryType: "appointment",
    status: "no-show",
    noShowFollowUpSentAt: { $gte: askedAfter },
    $or: contact,
  })
    .sort({ noShowFollowUpSentAt: -1 })
    .catch(() => null);
  if (!appointment) return null;
  if (await textedSince(conversationId, new Date(appointment.noShowFollowUpSentAt).getTime())) return null;
  return appointment;
}

export function formatApptTimeForSms(date: Date): string {
  return date.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: CALENDAR_TZ,
  });
}

export function buildConfirmReplyMessage(timeLabel: string, type?: unknown, repFirstName?: string): string {
  const key = type ? appointmentTypeKey(type) : '';
  if (key === 'phone' || key === 'video-walkaround') {
    return `You're confirmed for ${timeLabel}. ${appointmentKindNote(type, repFirstName)}`;
  }
  if (key === 'test-drive') {
    return `You're confirmed for your in-person test drive at the dealership on ${timeLabel}! See you then.`;
  }
  return `You're confirmed for ${timeLabel}! See you then.`;
}

export const RESCHEDULE_ASK_REPLY = "Got it! What day and time works best for you? We'll get you rebooked.";

/** `newPlace`: the address and directions lines, when the address changed in the same edit (2026-12-15). */
export function buildRescheduleNoticeMessage(
  sender: string,
  firstName: string,
  timeLabel: string,
  newPlace = "",
  type?: unknown,
  repFirstName?: string,
): string {
  const key = type ? appointmentTypeKey(type) : '';
  const visit = key === 'test-drive' || key === 'phone' || key === 'video' || key === 'video-walkaround'
    ? appointmentTypeLabel(type).toLowerCase()
    : 'appointment';
  const moved = `Hi ${firstName}, this is ${sender}. Your ${visit} has been moved to ${timeLabel}`;
  const note = key === 'phone' || key === 'video-walkaround' || key === 'test-drive'
    ? ` ${appointmentKindNote(type, repFirstName)}`
    : '';
  const place = newPlace && !(type && isRemoteAppointmentType(type)) ? newPlace : '';
  return place
    ? `${moved} and has a new address.\n${place}${note}\nReply STOP to opt out.`
    : `${moved}.${note} Reply STOP to opt out.`;
}

function appointmentTextNoticeMeta(appointment: any) {
  const leadId = appointment.leadId ? String(appointment.leadId) : "";
  return {
    appointmentId: appointment._id.toString(),
    ...(/^[a-f0-9]{24}$/i.test(leadId) ? { leadId, route: `/crm/leads?leadId=${leadId}` } : {}),
  };
}

async function handleAppointmentSmsReply(orgId: any, from: string, body: string, conversationId?: any, leadId?: any): Promise<boolean> {
  const command = normalizeSmsCommand(body);
  const isConfirm = CONFIRM_KEYWORDS.has(command);
  const isNotInterested = NOT_INTERESTED_KEYWORDS.has(command);
  const isReschedule = RESCHEDULE_KEYWORDS.has(command);
  if (!isConfirm && !isReschedule && !isNotInterested) return false;

  const appointment = await findAppointmentForReply(orgId, from, conversationId, leadId, !isConfirm);
  if (!appointment) {
    const asksNewTime = command === "RESCHEDULE" || command === "CHANGE";
    if (!isNotInterested && !asksNewTime) return false;
    const missed = await findNoShowForReply(orgId, from, conversationId, leadId);
    if (!missed) return false;
    try {
      await (await appointmentTexts()).answerNoShowReply(missed, isNotInterested ? "not_interested" : "reschedule");
    } catch (err) {
      console.error("[comm] no-show reply handling failed:", err);
    }
    return true;
  }

  if (command === "CANCEL" || isNotInterested) {
    try {
      await (await appointmentTexts()).cancelByCustomerText(appointment, isNotInterested ? "not_interested" : "cancel");
    } catch (err) {
      console.error("[comm] appointment cancel by text failed:", err);
    }
    return true;
  }

  const customerName =
    [appointment.customerBooking?.firstName, appointment.customerBooking?.lastName]
      .filter(Boolean)
      .join(" ")
      .trim() || "The customer";

  try {
    if (isConfirm) {
      if (appointment.status !== "confirmed") {
        await Appointment.updateOne(
          { _id: appointment._id, status: appointment.status },
          {
            $set: { status: "confirmed" },
            $push: {
              statusHistory: {
                from: appointment.status,
                to: "confirmed",
                changedAt: new Date(),
                changedBy: "customer",
                actorName: customerName,
              },
            },
          },
        );
      }
      emitToOrg(orgId, "appointment:status_updated", {
        _id: appointment._id.toString(),
        status: "confirmed",
        orgId: String(orgId),
      });

      const timeLabel = formatApptTimeForSms(new Date(appointment.startTime));
      const replied = await sendAutomatedReplySms({
        orgId,
        toPhone: from,
        body: buildConfirmReplyMessage(timeLabel, appointment.type, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0]),
        leadId: appointment.leadId,
      }).catch((err) => {
        console.warn("[comm] appointment reply text not sent:", err?.message);
        return false;
      });
      if (replied) await Appointment.updateOne({ _id: appointment._id }, { $set: { confirmedReplyAt: new Date() } });

      const { title, message } = notificationTemplates.appointment_confirmed_via_sms({
        customerName,
        appointmentTitle: appointment.title,
      });
      await notifyLeadPeople({
        organizationId: orgId,
        leadId: appointment.leadId,
        ownerIds: [appointment.salesperson?.userId],
        type: "appointment_confirmed_via_sms",
        title,
        message,
        metadata: appointmentTextNoticeMeta(appointment),
        topicText: "appointment",
      });
    } else {
      const pickReply = await appointmentTexts()
        .then((texts) => texts.pickNewTimeReply(appointment))
        .catch((err) => {
          console.warn("[comm] booking link for reschedule not made:", err?.message);
          return null;
        });
      if (!pickReply) {
        await Appointment.updateOne(
          { _id: appointment._id },
          { $set: { rescheduleAwaitingReplyAt: new Date() } },
        );
      }

      await sendAutomatedReplySms({
        orgId,
        toPhone: from,
        body: pickReply || RESCHEDULE_ASK_REPLY,
        leadId: appointment.leadId,
      }).catch((err) => {
        console.warn("[comm] appointment reply text not sent:", err?.message);
        return false;
      });

      const { title, message } = notificationTemplates.appointment_reschedule_requested({
        customerName,
        appointmentTitle: appointment.title,
      });
      await notifyLeadPeople({
        organizationId: orgId,
        leadId: appointment.leadId,
        ownerIds: [appointment.salesperson?.userId],
        type: "appointment_reschedule_requested",
        title,
        message,
        metadata: appointmentTextNoticeMeta(appointment),
        topicText: "appointment",
      });
    }
  } catch (err) {
    console.error("[comm] appointment SMS reply handling failed:", err);
  }

  return true;
}

const RESCHEDULE_REPLY_CAPTURE_WINDOW_HOURS = parseInt(
  process.env.RESCHEDULE_REPLY_CAPTURE_WINDOW_HOURS || "72",
  10,
);

/** Captures a customer's freeform reply to the "what day and time works
 *  best?" question sent after a RESCHEDULE keyword match. The raw text is
 *  stored as-is for a human to read and book — never auto-parsed into a real
 *  date/time, since a parsing error could create the wrong appointment slot.
 *  Bounded by a capture window so a much-later unrelated text is never
 *  misread as a stale reschedule answer. */
async function captureRescheduleReply(orgId: any, from: string, body: string, conversationId?: any): Promise<boolean> {
  const tail = last10(from);
  if (tail.length < 7) return false;

  const windowCutoff = new Date(Date.now() - RESCHEDULE_REPLY_CAPTURE_WINDOW_HOURS * 60 * 60 * 1000);
  const appointment = await Appointment.findOne({
    organizationId: orgId,
    entryType: "appointment",
    status: { $in: ["scheduled", "confirmed"] },
    "customerBooking.phone": { $regex: `${tail.split("").join("[^0-9]*")}$` },
    rescheduleAwaitingReplyAt: { $gte: windowCutoff },
  })
    .sort({ rescheduleAwaitingReplyAt: -1 })
    .catch(() => null);

  if (!appointment) return false;
  if (await textedSince(conversationId, new Date(appointment.rescheduleAwaitingReplyAt || 0).getTime())) return false;

  const trimmedBody = String(body || "").trim().slice(0, 300);
  if (!trimmedBody) return false;

  try {
    await Appointment.updateOne(
      { _id: appointment._id },
      {
        $set: { rescheduleStatedPreference: trimmedBody },
        $unset: { rescheduleAwaitingReplyAt: "" },
      },
    );
    await markLeadAwaitingReply(appointment.leadId, new Date(), orgId);

    await sendAutomatedReplySms({
      orgId,
      toPhone: from,
      body: "Thanks! We'll confirm your new time soon.",
      leadId: appointment.leadId,
    });

    const customerName =
      [appointment.customerBooking?.firstName, appointment.customerBooking?.lastName]
        .filter(Boolean)
        .join(" ")
        .trim() || "The customer";

    const { title, message } = notificationTemplates.appointment_reschedule_preference_received({
      customerName,
      appointmentTitle: appointment.title,
      preference: trimmedBody,
    });
    await notifyLeadPeople({
      organizationId: orgId,
      leadId: appointment.leadId,
      ownerIds: [appointment.salesperson?.userId],
      type: "appointment_reschedule_preference_received",
      title,
      message,
      metadata: appointmentTextNoticeMeta(appointment),
      topicText: "appointment",
    });
  } catch (err) {
    console.error("[comm] reschedule reply capture failed:", err);
  }

  return true;
}

async function handleSmsOptCommand(orgId: any, from: string, body: string): Promise<boolean> {
  const command = normalizeSmsCommand(body);
  const isOptOut = OPT_OUT_KEYWORDS.has(command);
  const isOptIn = OPT_IN_KEYWORDS.has(command);
  if (!isOptOut && !isOptIn) return false;

  await SmsOptOut.updateOne(
    { organizationId: String(orgId), phone: normalizePhone(from) },
    { $set: { optedOut: isOptOut, changedAt: new Date(), keyword: command } },
    { upsert: true }
  );

  if (isOptOut) {
    try {
      const { revokeSmsConsentOnStop } = await import("./smsConsent");
      await revokeSmsConsentOnStop(orgId, from, command);
    } catch (err) {
      console.error("[comm] SMS consent revoke failed:", err);
    }
  }

  if (!isOptOut) return true;

  const lead = await findLeadByPhone(orgId, from);
  const customerName =
    [lead?.firstName, lead?.lastName].filter(Boolean).join(" ").trim() || normalizePhone(from);
  const { title, message } = notificationTemplates.sms_opt_out({ customerName, keyword: command });
  await notifyLeadPeople({
    organizationId: orgId,
    leadId: lead?._id,
    type: "sms_opt_out",
    title,
    message,
    metadata: { leadId: lead?._id ? String(lead._id) : undefined },
  });

  return true;
}

export type AppointmentTextResult = false | { messageId: string; providerMessageId?: string };

const toAppointmentTextResult = (result: false | { message?: any }): AppointmentTextResult =>
  result && result.message
    ? { messageId: String(result.message._id), providerMessageId: result.message.providerMessageId || undefined }
    : false;

export async function sendSystemSms(opts: {
  orgId: any;
  toPhone: string;
  body: string;
  customerId?: any;
  customerName?: string;
  leadId?: any;
}): Promise<AppointmentTextResult> {
  return toAppointmentTextResult(await sendStaffAttributedSms({ ...opts, actor: await automatedActor(opts.orgId) }));
}

export async function notifyCustomerOfReschedule(appointment: any, options: { newPlace?: string } = {}): Promise<AppointmentTextResult> {
  if (appointment?._id && typeof Appointment.findById === 'function') {
    try {
      const latest: any = await Appointment.findById(appointment._id).select('customerMessagesOff customerBooking type salesperson startTime organizationId leadId').lean();
      if (latest) appointment = { ...appointment, ...latest };
    } catch {
      // Keep the appointment we were given if the re-read fails.
    }
  }
  if (appointment.customerMessagesOff) return false;
  const phone = appointment.customerBooking?.phone;
  if (!phone) return false;

  const firstName = appointment.customerBooking?.firstName?.trim() || "there";
  const [dealerName, { agentName, agentNameConfigured }, delivery] = await Promise.all([
    resolveDealerName(appointment.organizationId),
    resolveAiAgentSettings(String(appointment.organizationId)),
    decideAiDelivery({
      organizationId: appointment.organizationId,
      channel: "sms",
      workflow: "reschedule_notice",
      toPhone: phone,
      leadId: appointment.leadId,
    }),
  ]);
  const timeLabel = formatApptTimeForSms(new Date(appointment.startTime));
  const newPlace = options.newPlace || "";

  if (delivery.action === "send") {
    try {
      const result = await sendStaffAttributedSms({
        orgId: appointment.organizationId,
        toPhone: phone,
        body: buildRescheduleNoticeMessage(`${agentName} from ${dealerName}`, firstName, timeLabel, newPlace, appointment.type, String(appointment.salesperson?.name || '').trim().split(/\s+/)[0]),
        leadId: appointment.leadId,
        actor: { userId: AI_AGENT_ACTOR_ID, name: agentName },
        aiWorkflow: "reschedule_notice",
      });
      return toAppointmentTextResult(result);
    } catch (err) {
      if (!(err instanceof AiReplySuppressedError)) throw err;
    }
  }

  return sendSystemSms({
    orgId: appointment.organizationId,
    toPhone: phone,
    body: buildRescheduleNoticeMessage(
      senderIntro(dealerName, agentNameConfigured ? agentName : null),
      firstName,
      timeLabel,
      newPlace,
      appointment.type,
      String(appointment.salesperson?.name || '').trim().split(/\s+/)[0],
    ),
    leadId: appointment.leadId,
  });
}

export async function sendNoShowFollowUpText(appointment: any): Promise<boolean> {
  const phone = appointment.customerBooking?.phone;
  if (!phone) return false;

  const sender = await resolveSenderIntro(appointment.organizationId);
  const body = await (await appointmentTexts()).noShowTextFor(appointment, sender);

  return sendAutomatedSms({
    orgId: appointment.organizationId,
    toPhone: phone,
    body,
    leadId: appointment.leadId,
  });
}

export function pickVariant<T>(variants: T[], seed: string): T {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return variants[hash % variants.length];
}

export type NurtureMessageBuilder = (sender: string, firstName: string, subject: string) => string;

export const NURTURE_MESSAGES: NurtureMessageBuilder[][] = [
  [
    (sender, firstName, subject) =>
      `Hi ${firstName}, this is ${sender}. Just checking in on ${subject}. Do you have any questions I can help with? Reply anytime. Reply STOP to opt out.`,
    (sender, firstName, subject) =>
      `Hi ${firstName}, it's ${sender} — wanted to follow up on ${subject}. Anything I can answer for you? Reply STOP to opt out.`,
  ],
  [
    (sender, firstName, subject) =>
      `Hi ${firstName}, this is ${sender}. Would you like to set up a time to see ${subject} in person? Reply with a day that works for you and we'll get it scheduled. Reply STOP to opt out.`,
    (sender, firstName, subject) =>
      `Hi ${firstName}, it's ${sender} again. If you'd like to come take a look at ${subject}, just reply with a day that works and we'll get you set up. Reply STOP to opt out.`,
  ],
  [
    (sender, firstName, subject) =>
      `Hi ${firstName}, it's ${sender}. This is my last check-in on ${subject}. If you're still interested, just reply and we'll take it from there. No worries if not! Reply STOP to opt out.`,
    (sender, firstName, subject) =>
      `Hi ${firstName}, it's ${sender} one more time about ${subject}. Still interested? Just reply and we'll pick up from here — totally fine if not. Reply STOP to opt out.`,
  ],
];

export type ConversationPauseStatus = "unpaused" | "paused" | "unknown";

export interface ConversationPauseCheckResult {
  status: ConversationPauseStatus;
  reason?: string;
}

export async function checkConversationPauseForLead(opts: {
  organizationId: any;
  phone?: string | null;
  leadId?: any;
}): Promise<ConversationPauseCheckResult> {
  if (!opts.phone) return { status: "unpaused" };

  let conversation: any;
  try {
    conversation = await Conversation.findOne({
      orgId: { $in: attentionOrgIds(String(opts.organizationId)) },
      customerPhone: opts.phone,
    })
      .select("leadId aiPausedAt aiHumanAttention aiAutoPausedUntil")
      .lean();
  } catch (err) {
    console.error("[comm] checkConversationPauseForLead lookup failed:", err);
    return { status: "unknown", reason: "Could not confirm pause state (lookup failed)" };
  }

  if (!conversation) return { status: "unpaused" };

  if (conversation.leadId && opts.leadId && String(conversation.leadId) !== String(opts.leadId)) {
    return { status: "unknown", reason: "Could not confirm pause state (phone matched a different lead's conversation)" };
  }

  if (conversation.aiPausedAt || conversation.aiHumanAttention) {
    return { status: "paused", reason: "AI conversation is currently paused" };
  }
  if (conversation.aiAutoPausedUntil && new Date(conversation.aiAutoPausedUntil) > new Date()) {
    return { status: "paused", reason: "AI conversation is currently paused" };
  }

  return { status: "unpaused" };
}

export function shouldDeferAutomatedFollowUp(result: ConversationPauseCheckResult): boolean {
  return result.status !== "unpaused";
}

export async function sendLeadNurtureText(lead: any, step: number): Promise<boolean> {
  if (!lead.phone) return false;

  const firstName = lead.firstName?.trim() || "there";
  const sender = await resolveSenderIntro(lead.organizationId);
  const vehicleLabel = [lead.vehicle?.year, lead.vehicle?.make, lead.vehicle?.model]
    .filter(Boolean)
    .join(" ");
  const subject = vehicleLabel ? `the ${vehicleLabel}` : "the vehicle you asked about";
  const stepVariants = NURTURE_MESSAGES[Math.min(step, NURTURE_MESSAGES.length - 1)];
  const buildMessage = pickVariant(stepVariants, String(lead._id));

  return sendAutomatedSms({
    orgId: lead.organizationId,
    toPhone: lead.phone,
    body: buildMessage(sender, firstName, subject),
    leadId: lead._id,
  });
}

const REVIEW_REQUEST_WITH_LINK: Array<(dealerName: string, firstName: string, reviewLink: string) => string> = [
  (dealerName, firstName, reviewLink) =>
    `Hi ${firstName}, thanks for choosing ${dealerName}! If you have a minute, we'd really appreciate a quick review: ${reviewLink} Reply STOP to opt out.`,
  (dealerName, firstName, reviewLink) =>
    `Hi ${firstName}, it was great working with you at ${dealerName}! Mind leaving us a quick review? ${reviewLink} Reply STOP to opt out.`,
];

const REVIEW_REQUEST_WITHOUT_LINK: Array<(dealerName: string, firstName: string) => string> = [
  (dealerName, firstName) =>
    `Hi ${firstName}, thanks for choosing ${dealerName}! We'd love to hear how it went — reply and let us know. Reply STOP to opt out.`,
  (dealerName, firstName) =>
    `Hi ${firstName}, it was great working with you at ${dealerName}! How'd everything go? Reply and let us know. Reply STOP to opt out.`,
];

export function buildReviewRequestMessage(dealerName: string, firstName: string, reviewLink: string | null, seed: string): string {
  return reviewLink
    ? pickVariant(REVIEW_REQUEST_WITH_LINK, seed)(dealerName, firstName, reviewLink)
    : pickVariant(REVIEW_REQUEST_WITHOUT_LINK, seed)(dealerName, firstName);
}

export async function sendReviewRequestText(appointment: any): Promise<boolean> {
  const phone = appointment.customerBooking?.phone;
  if (!phone) return false;

  const firstName = appointment.customerBooking?.firstName?.trim() || "there";
  const dealerCity = appointment.vehicleId
    ? await Vehicle.findById(appointment.vehicleId).select("dealerCity").lean().then(
        (vehicle: any) => vehicle?.dealerCity || null,
        () => null,
      )
    : null;
  const [dealerName, reviewLink] = await Promise.all([
    resolveDealerName(appointment.organizationId),
    resolveReviewLink(appointment.organizationId, dealerCity),
  ]);
  const { createFeedbackRequest, discardFeedbackRequest } = await import("./customerFeedback.service");
  const feedback = await createFeedbackRequest({
    organizationId: String(appointment.organizationId),
    leadId: appointment.leadId,
    appointmentId: appointment._id,
    channel: "sms",
    source: "appointment",
    name: [appointment.customerBooking?.firstName, appointment.customerBooking?.lastName].filter(Boolean).join(" "),
    phone,
    email: appointment.customerBooking?.email || "",
    reviewLink,
  }).catch((err) => {
    console.warn("[comm] feedback link was not created for the review request", { appointmentId: String(appointment._id), err: err?.message });
    return null;
  });

  let sent = false;
  try {
    sent = await sendAutomatedSms({
      orgId: appointment.organizationId,
      toPhone: phone,
      body: buildReviewRequestMessage(dealerName, firstName, feedback?.url || reviewLink, String(appointment._id)),
      leadId: appointment.leadId,
    });
  } finally {
    if (!sent) await discardFeedbackRequest(feedback?.id);
  }
  return sent;
}

export function buildWebchatFallbackMessage(sender: string, firstName: string): string {
  return `Hi ${firstName}, this is ${sender}. We got your message on our website chat and a team member will reply there shortly. Feel free to reply to this text instead if that's easier. Reply STOP to opt out.`;
}

export async function sendWebchatFallbackSms(opts: {
  orgId: any;
  phone: string;
  firstName?: string;
  leadId?: any;
}): Promise<boolean> {
  const sender = await resolveSenderIntro(opts.orgId);
  return sendAutomatedSms({
    orgId: opts.orgId,
    toPhone: opts.phone,
    body: buildWebchatFallbackMessage(sender, opts.firstName?.trim() || "there"),
    leadId: opts.leadId,
  });
}

export function buildWebchatTextWelcome(sender: string, firstName: string): string {
  return `Hi ${firstName}, this is ${sender}. Thanks for your message on our website! We'll keep the conversation going here by text. Reply STOP to opt out.`;
}

export type WebchatTextResult =
  | { ok: true; phone: string }
  | { ok: false; reason: "not_textable" | "opted_out" | "restricted" | "already_started" | "send_failed" };

export async function continueWebchatByText(opts: {
  orgId: any;
  sessionId: any;
  lead: any;
  phone: string;
  firstName?: string;
  message: string;
}): Promise<WebchatTextResult> {
  const destination = resolveSmsDestination(opts.phone, "automated");
  if (!destination.ok) return { ok: false, reason: "not_textable" };
  const phone = destination.e164;
  if (await isSmsOptedOut(opts.orgId, phone)) return { ok: false, reason: "opted_out" };
  const restriction = await resolveContactRestriction({ organizationId: opts.orgId, phone, leadId: opts.lead._id });
  if (restriction.status !== "allowed") return { ok: false, reason: "restricted" };

  const startedAt = new Date();
  const claimed = await WebChatSession.findOneAndUpdate(
    { _id: opts.sessionId, organizationId: String(opts.orgId), continuedBySmsAt: null },
    { $set: { continuedBySmsAt: startedAt, smsFallbackSentAt: startedAt } },
    { new: true },
  );
  if (!claimed) return { ok: false, reason: "already_started" };

  const customerName = `${opts.lead.firstName || ""} ${opts.lead.lastName || ""}`.trim() || undefined;
  const conversation = await getOrCreateConversation({ orgId: opts.orgId, phone, leadId: opts.lead._id, customerName });
  const sender = await resolveOutboundNumber({ organizationId: opts.orgId, channel: "texts", leadId: opts.lead._id }).catch(() => null);
  const messageId = new mongoose.Types.ObjectId();
  const check = await beginAiAttentionCheck({
    organizationId: String(opts.orgId),
    channel: "sms",
    targetId: String(conversation._id),
    messageId: String(messageId),
  });
  const inquiry = await CommunicationMessage.create({
    _id: messageId,
    orgId: opts.orgId,
    conversationId: conversation._id,
    leadId: opts.lead._id,
    direction: "inbound",
    body: opts.message,
    from: phone,
    to: sender?.number || telnyx.COMPANY_NUMBER,
    status: "received",
    origin: "inquiry",
  });
  await bumpConversation(conversation._id, inquiry);
  await touchLeadOnInbound(opts.lead._id, opts.orgId);
  emitToOrg(opts.orgId, "comm:message:new", {
    message: inquiry.toObject(),
    conversation: {
      _id: conversation._id,
      customerPhone: conversation.customerPhone,
      customerName: conversation.customerName,
      customerId: conversation.customerId,
      leadId: conversation.leadId,
    },
  });

  try {
    const intro = await resolveSenderIntro(opts.orgId);
    const sent = await sendAutomatedSms({
      orgId: opts.orgId,
      toPhone: phone,
      body: buildWebchatTextWelcome(intro, opts.firstName?.trim() || "there"),
      leadId: opts.lead._id,
      customerName,
    });
    if (!sent) throw new Error("The customer opted out of texts");
  } catch (err: any) {
    await finishAiAttentionCheck(check).catch(() => undefined);
    await WebChatSession.updateOne(
      { _id: opts.sessionId, continuedBySmsAt: startedAt },
      { $set: { continuedBySmsAt: null, smsFallbackSentAt: null } },
    ).catch(() => undefined);
    console.warn("[comm] Website chat could not continue by text", { leadId: String(opts.lead._id), err: err?.message });
    return { ok: false, reason: "send_failed" };
  }

  const LeadModel = mongoose.model("Lead");
  await LeadModel.updateOne({ _id: opts.lead._id, organizationId: opts.lead.organizationId }, { $set: { channel: "sms" } });
  emitToOrg(opts.orgId, "lead:update", { leadId: String(opts.lead._id) });
  const aiClaim = await LeadModel.findOneAndUpdate(
    { _id: opts.lead._id, organizationId: opts.lead.organizationId, aiFirstReplyTriggeredAt: null },
    { $set: { aiFirstReplyTriggeredAt: new Date() } },
    { new: true },
  ).lean();
  if (aiClaim) {
    triggerSmsAiReply(opts.orgId, conversation, aiClaim, check, opts.message, false, { isNewInquiry: true }).catch((err) => {
      console.error("[comm] Website chat text reply failed:", err);
    });
  } else {
    await finishAiAttentionCheck(check).catch(() => undefined);
  }
  return { ok: true, phone };
}

/** Touch the lead so the unanswered-inquiry tracking and the leads list stay
 *  accurate when the customer texts in, and nudge the UI via lead:update. */
async function touchLeadOnInbound(leadId: any, orgId: any) {
  try {
    const LeadModel = mongoose.model("Lead");
    const now = new Date();
    await LeadModel.updateOne(
      { _id: leadId, organizationId: orgId },
      {
        $set: {
          "followUp.lastCustomerActivityAt": now,
          isRead: false,
        },
        $max: { "followUp.lastEngagementAt": now },
      }
    );
    emitToOrg(orgId, "lead:update", { leadId: String(leadId) });
  } catch {
    /* lead touch is best-effort */
  }
}

function customerDisplayName(c: any): string | undefined {
  if (!c) return undefined;
  return (
    c.name ||
    [c.firstName, c.lastName].filter(Boolean).join(" ") ||
    c.fullName ||
    undefined
  );
}

/* ------------------------------ conversations --------------------------- */

export async function getOrCreateConversation(opts: {
  orgId: any;
  phone: string;
  customerId?: any;
  customerName?: string;
  leadId?: any;
  inboundNumber?: string;
}) {
  const customerPhone = normalizePhone(opts.phone);
  const update: any = {
    $setOnInsert: { orgId: opts.orgId, customerPhone },
  };
  const set: any = {};
  if (opts.customerId) set.customerId = opts.customerId;
  if (opts.customerName) set.customerName = opts.customerName;
  if (opts.leadId) set.leadId = opts.leadId;
  if (opts.inboundNumber) set.lastInboundNumber = normalizePhone(opts.inboundNumber);
  if (Object.keys(set).length) update.$set = set;

  return Conversation.findOneAndUpdate(
    { orgId: opts.orgId, customerPhone },
    update,
    { new: true, upsert: true }
  );
}

/** Atomically create-or-match a Lead for an unrecognized SMS/call contact.
 *  Uses the Conversation this contact already converges on (both channels
 *  share the same {orgId, customerPhone} document via getOrCreateConversation)
 *  as the mutual-exclusion gate: claim its `leadId` first (pre-generated, so
 *  two simultaneous events for the same new number can never both win), then
 *  create the Lead, rolling the claim back if creation fails. */
async function firstContactForPhone(orgId: any, phone: string) {
  const conversation: any = await Conversation.findOne({ orgId, customerPhone: normalizePhone(phone) }).select("_id").lean();
  if (!conversation?._id) return { firstContactBy: "customer" as const, firstContactVia: null };
  return firstContactForConversation(conversation._id);
}

export async function findOrCreateLeadForContact(opts: {
  orgId: any;
  conversation: any;
  existingLead: any | null;
  phone: string;
  customer: any | null;
  channel: "sms" | "phone";
  line?: DealershipLine | null;
}): Promise<{ lead: any | null; created: boolean }> {
  if (opts.existingLead?._id) return { lead: opts.existingLead, created: false };

  let LeadModel: mongoose.Model<any> | null = null;
  try {
    LeadModel = mongoose.model("Lead");
  } catch {
    return { lead: null, created: false };
  }

  if (opts.conversation.leadId) {
    const alreadyLinked = await LeadModel.findOne({ _id: opts.conversation.leadId, organizationId: opts.orgId });
    if (!alreadyLinked || normalizeIdentityPhone(alreadyLinked.phone) !== normalizeIdentityPhone(opts.phone)) return { lead: null, created: false };
    return { lead: alreadyLinked, created: false };
  }

  const candidateId = new mongoose.Types.ObjectId();
  const claimed = await Conversation.findOneAndUpdate(
    { _id: opts.conversation._id, leadId: null },
    { $set: { leadId: candidateId } },
    { new: true }
  );

  if (!claimed) {
    const fresh: any = await Conversation.findById(opts.conversation._id).select("leadId").lean();
    if (!fresh?.leadId) return { lead: null, created: false };

    // The winner's Conversation claim can resolve microseconds before its
    // Lead.create() finishes writing — these are two separate operations,
    // not one atomic unit. Poll briefly rather than returning null on a
    // near-simultaneous loss (a real gap a mocked-concurrency test can't
    // surface; caught by a real-DB Promise.all race during Stage 36 review).
    for (let attempt = 0; attempt < 10; attempt++) {
      const winnerLead = await LeadModel.findOne({ _id: fresh.leadId, organizationId: opts.orgId });
      if (winnerLead) return { lead: winnerLead, created: false };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { lead: null, created: false };
  }

  try {
    const systemUserId = await resolveOrgSystemUserId(opts.orgId);
    if (!systemUserId) throw new Error("No org system user configured for this organization");

    const displayName = customerDisplayName(opts.customer);
    const [firstName, ...rest] = (displayName || "").trim().split(/\s+/).filter(Boolean);
    const firstContact = await firstContactForConversation(opts.conversation._id).catch(() => null);

    const lead = await LeadModel.create({
      _id: candidateId,
      organizationId: opts.orgId,
      createdBy: systemUserId,
      firstName: firstName || "Unknown",
      lastName: rest.join(" "),
      phone: opts.phone,
      channel: opts.channel,
      source: opts.channel === "sms" ? LEAD_SOURCE.INBOUND_SMS : LEAD_SOURCE.INBOUND_CALL,
      status: "New",
      ...(firstContact ? firstContact : {}),
      ...leadFieldsForLine(opts.line),
    });

    return { lead, created: true };
  } catch (err) {
    await Conversation.updateOne(
      { _id: opts.conversation._id, leadId: candidateId },
      { $set: { leadId: null } }
    ).catch(() => {});
    console.error("[comm] findOrCreateLeadForContact: Lead creation failed after claim", err);
    return { lead: null, created: false };
  }
}

/* --------------------------------- SMS ---------------------------------- */

async function lastInboundNumberFor(orgId: any, phone: string): Promise<string | undefined> {
  try {
    const id = String(orgId ?? "");
    const orgIds = mongoose.isValidObjectId(id) ? [id, new mongoose.Types.ObjectId(id)] : [orgId];
    const row: any = await Conversation.findOne({ orgId: { $in: orgIds }, customerPhone: phone, lastInboundNumber: { $nin: [null, ""] } })
      .sort({ updatedAt: -1 })
      .select("lastInboundNumber")
      .lean();
    return row?.lastInboundNumber || undefined;
  } catch {
    return undefined;
  }
}

export async function sendSmsFromUser(opts: {
  orgId: any;
  user: IActorRef;
  toPhone: string;
  body: string;
  customerId?: any;
  customerName?: string;
  leadId?: any;
  beforeSend?: () => Promise<void>;
  beforeDispatch?: () => Promise<void>;
  destinationPolicy?: SmsDestinationPolicy;
  uncertainOnTransportError?: boolean;
  origin?: "chrome_extension";
  answersCustomer?: boolean;
  files?: OutgoingTextFile[];
}) {
  const to = assertSmsDestination(opts.toPhone, opts.destinationPolicy ?? "automated");
  const typed = (opts.body || "").trim();
  const files = opts.files || [];
  if (!typed && !files.length) throw Object.assign(new Error("Message body is required"), { statusCode: 400 });
  if (!telnyx.COMPANY_NUMBER)
    throw Object.assign(new Error("TELNYX_PHONE_NUMBER is not configured"), { statusCode: 500 });

  // Resolve customer / lead if not provided
  let customerId = opts.customerId ?? null;
  let customerName = opts.customerName;
  let leadId = opts.leadId ?? null;
  if (!customerId) {
    const c = await findCustomerByPhone(opts.orgId, to);
    if (c) {
      customerId = c._id;
      customerName = customerName || customerDisplayName(c);
    }
  }
  if (!leadId) {
    const lifecycle = (await getLeadIntakeMode(String(opts.orgId)).catch(() => "paused")) !== "off";
    const lead = lifecycle
      ? await (await lifecycleIntake()).findOpenLeadForContact(String(opts.orgId), { phone: to }).catch(() => null)
      : await findLeadByPhone(opts.orgId, to);
    if (lead) leadId = lead._id;
  }

  const restrictionTarget = { organizationId: opts.orgId, phone: to, leadId, customerId };
  const restrictionContext = {
    channel: "sms" as const,
    purpose: opts.destinationPolicy === "manual" ? "manual_sms" : "automated_sms",
    actor: auditActorFromRef(opts.user),
  };
  await assertContactAllowed(restrictionTarget, restrictionContext);

  const conversation = await getOrCreateConversation({
    orgId: opts.orgId,
    phone: to,
    customerId,
    customerName,
    leadId,
  });

  const sender = await resolveOutboundNumber({
    organizationId: opts.orgId,
    channel: "texts",
    contactedNumber: conversation.lastInboundNumber || (await lastInboundNumberFor(opts.orgId, to)),
    leadId,
  }).catch(() => null);
  const fromNumber = sender?.number || telnyx.COMPANY_NUMBER;

  const prepared = files.length
    ? await prepareOutgoingTextFiles({ organizationId: String(opts.orgId), leadId, userId: opts.user?.userId ? String(opts.user.userId) : undefined, files })
    : null;
  const body = [typed, ...(prepared?.linkLines || [])].filter(Boolean).join("\n\n");
  const mediaUrls = prepared?.mediaUrls || [];

  await opts.beforeSend?.();
  let needsReplyBefore: Date | null = null;
  const needsReplyStartedAt = new Date();
  {
    const { senderClearsNeedsReply: senderIsHuman } = await import("../utils/leadActivity");
    if (leadId && !senderIsHuman(opts.user?.userId)) {
      const { captureNeedsReply } = await import("./repActiveHold.service");
      needsReplyBefore = await captureNeedsReply(leadId);
    }
  }

  const message = await CommunicationMessage.create({
    orgId: opts.orgId,
    conversationId: conversation._id,
    customerId,
    leadId,
    direction: "outbound",
    body: body || mediaLabel(prepared?.media || []),
    from: fromNumber,
    to,
    status: "queued",
    sentBy: opts.user,
    ...(prepared?.media.length ? { media: prepared.media } : {}),
    ...(opts.origin ? { origin: opts.origin } : {}),
  });

  let dispatched = false;
  try {
    await opts.beforeSend?.();
    await assertContactAllowed(restrictionTarget, restrictionContext);
    dispatched = true;
    await opts.beforeDispatch?.();
    const { suppressExternalSideEffects } = await import("./demoWorkspace.service");
    const sent = (await suppressExternalSideEffects(opts.orgId))
      ? { id: `demo-org-${Date.now()}`, to: [{ phone_number: to }] }
      : mediaUrls.length
        ? await telnyx.sendSms(to, body, fromNumber, mediaUrls)
        : await telnyx.sendSms(to, body, fromNumber);
    try {
      message.providerMessageId = sent.id;
      message.status = "sent";
      message.sentAt = new Date();
      await message.save();
    } catch (saveErr: any) {
      await retryDbWrite(() =>
        CommunicationMessage.updateOne(
          { _id: message._id },
          { $set: { providerMessageId: sent.id, status: "pending_reconciliation", sentAt: new Date() } },
        ),
      ).catch(() => undefined);
      throw new SmsDeliveryUncertainError(
        "SMS was accepted by the provider but the local send record could not be confirmed",
        { messageId: String(message._id), providerMessageId: sent.id },
      );
    }
  } catch (err: any) {
    if (err instanceof SmsDeliveryUncertainError) throw err;
    if (err instanceof AiReplySuppressedError || isContactRestrictedError(err)) {
      await CommunicationMessage.deleteOne({ _id: message._id, orgId: opts.orgId, status: 'queued' });
      throw err;
    }
    if (opts.uncertainOnTransportError && dispatched && !isDefiniteSmsRejection(err)) {
      message.status = "pending_reconciliation";
      message.errorDetail = String(err?.message || err).slice(0, 500);
      await retryDbWrite(() => message.save()).catch(() => undefined);
      await bumpConversationAfterSend(conversation._id, message);
      emitToOrg(opts.orgId, "comm:message:new", { message: message.toObject() });
      throw new SmsDeliveryUncertainError(
        "We couldn't confirm whether the SMS provider accepted the message",
        { messageId: String(message._id), providerMessageId: "" },
      );
    }
    message.status = "failed";
    message.errorDetail = (err instanceof TelnyxError && telnyxDeliveryErrorDetail({ errors: err.detail })) || String(err?.message || err).slice(0, 500);
    await message.save();
    await bumpConversation(conversation._id, message);
    emitToOrg(opts.orgId, "comm:message:new", { message: message.toObject() });
    const failure = describeSmsFailure(message.errorDetail);
    throw Object.assign(
      new ApiError(
        502,
        failure?.friendlyMessage || "The text couldn't be sent to this number. Check the number or contact the customer another way.",
      ),
      { detail: message.errorDetail },
    );
  }

  await bumpConversationAfterSend(conversation._id, message);
  if (needsReplyBefore && leadId) {
    const { restoreNeedsReplyAfterAutomation } = await import("./repActiveHold.service");
    await restoreNeedsReplyAfterAutomation(leadId, opts.orgId, needsReplyBefore, needsReplyStartedAt);
  }
  const { senderClearsNeedsReply } = await import("../utils/leadActivity");
  const humanReply = senderClearsNeedsReply(opts.user?.userId);
  if (humanReply && leadId && (opts.answersCustomer ?? opts.destinationPolicy === "manual")) {
    await recordLeadAnswered(leadId, opts.orgId, message.sentAt);
  }
  if (humanReply && opts.destinationPolicy === "manual" && opts.answersCustomer !== false) {
    await recordPhoneAnswered(to, opts.orgId, message.sentAt);
  }
  emitToOrg(opts.orgId, "comm:message:new", { message: message.toObject() });
  return { conversation, message };
}

async function bumpConversation(conversationId: any, message: any) {
  await Conversation.updateOne(
    { _id: conversationId },
    {
      $set: {
        lastMessageAt: message.createdAt || new Date(),
        lastMessagePreview: String(message.body).slice(0, 140),
        lastDirection: message.direction,
      },
      $inc: { messageCount: 1 },
    }
  );
  if (!message.leadId) return;
  const sent = message.direction === "outbound" && (message.status === "sent" || message.status === "delivered");
  await Promise.all([
    touchLeadActivity(message.leadId, message.orgId, message.createdAt),
    sent && touchLeadEngagement(message.leadId, message.sentAt || message.createdAt),
  ]);
}

async function bumpConversationAfterSend(conversationId: any, message: any) {
  await bumpConversation(conversationId, message).catch((err: any) => {
    console.warn("[comm] text went out but the conversation was not updated", { messageId: String(message._id), err: err?.message });
  });
}

/** Fire-and-forget: generates and sends Alex's next SMS reply for this
 *  conversation, if the org has Alex enabled, the number isn't paused, and
 *  the inbound message wasn't already handled by the STOP or appointment
 *  keyword handlers. Skipped entirely when the number doesn't match a Lead —
 *  Alex only operates within a lead conversation. */
function smsShadowSource(orgId: any, conversation: any, lead: any, check: AttentionCheck): ShadowDraftSource {
  return {
    organizationId: orgId,
    channel: "sms",
    sourceMessageId: check.messageId,
    sourceMessageModel: "CommunicationMessage",
    leadId: lead._id,
    conversationId: conversation._id,
    inquiryReceivedAt: new Date(),
  };
}

export async function triggerSmsAiReply(
  orgId: any,
  conversation: any,
  lead: any,
  check: AttentionCheck,
  body: string,
  screened = false,
  options: { isNewInquiry?: boolean; timing?: SalesRepTiming } = {},
): Promise<void> {
  if (!lead?._id) {
    await finishAiAttentionCheck(check).catch(() => undefined);
    return;
  }

  const timing = options.timing || startSalesRepTiming("sms", String(lead._id));
  try {
    const salesRep = await resolveSalesRepSettings(orgId);
    const [{ agentName }, { mode: smsMode }] = await Promise.all([
      resolveAiAgentSettings(String(orgId)),
      resolveAiChannelMode(orgId, "sms"),
    ]);
    const { holdAiForActiveRep, captureNeedsReply, restoreNeedsReplyAfterAutomation } = await import("./repActiveHold.service");
    const needsReplyBefore = await captureNeedsReply(lead._id);
    const needsReplyStartedAt = new Date();
    const heldForRep = await holdAiForActiveRep({
      organizationId: orgId,
      lead,
      channel: "sms",
      customerWaiting: true,
      sendOneLiner: async (text: string) => {
        // A rep who paused the AI (takeover) should not have the bot speak at all.
        const pausedNow: any = await Conversation.findById(conversation._id).select("aiPausedAt aiHumanAttention aiAutoPausedUntil").lean();
        if (pausedNow?.aiPausedAt || pausedNow?.aiHumanAttention) return false;
        if (pausedNow?.aiAutoPausedUntil && new Date(pausedNow.aiAutoPausedUntil) > new Date()) return false;
        // Only speak when the AI is actually live for this channel.
        const { decideAiDelivery: decideHoldDelivery } = await import("./aiOperatingMode.service");
        const holdDelivery = await decideHoldDelivery({ organizationId: orgId, channel: "sms", workflow: "sms_reply", toPhone: conversation.customerPhone, leadId: lead._id });
        if (holdDelivery.action !== "send") return false;
        const result = await sendStaffAttributedSms({
          orgId,
          toPhone: conversation.customerPhone,
          body: text,
          leadId: lead._id,
          customerId: conversation.customerId,
          actor: { userId: AI_AGENT_ACTOR_ID, name: (await resolveAiAgentSettings(String(orgId))).agentName },
          aiWorkflow: "sms_reply",
        });
        return Boolean(result);
      },
    }).catch(() => false);
    if (heldForRep) {
      await finishAiAttentionCheck(check).catch(() => undefined);
      await restoreNeedsReplyAfterAutomation(lead._id, orgId, needsReplyBefore, needsReplyStartedAt);
      return;
    }
    if (!isAttentionScreeningMode(smsMode)) { await finishAiAttentionCheck(check); return; }

    if (salesRep.active) {
      const gate = await canSendAutomatedText(lead, { proactive: Boolean(options.isNewInquiry), organizationId: orgId, phone: conversation.customerPhone });
      if (!gate.ok) {
        await finishAiAttentionCheck(check);
        if (gate.code === "open_deal") {
          await noteOpenDealInternalOnly({
            organizationId: orgId,
            lead,
            agentName: salesRep.displayName || agentName,
            reason: "Customer messaged while an open Deal Desk deal is in progress",
          });
        }
        return;
      }
    }

    const attentionPromise = !screened
      ? (salesRep.active
        ? screenAiHumanAttentionFast({ ...check, leadId: String(lead._id), body, agentName, phone: conversation.customerPhone })
        : screenAiHumanAttention({ ...check, leadId: String(lead._id), body, agentName, phone: conversation.customerPhone }))
      : Promise.resolve(true);
    const deliveryPromise = decideAiDelivery({
      organizationId: orgId,
      channel: "sms",
      workflow: "sms_reply",
      toPhone: conversation.customerPhone,
      leadId: lead._id,
    });
    const [attentionOk, delivery] = await Promise.all([attentionPromise, deliveryPromise]);
    if (!attentionOk) {
      if (smsMode === "training") queueShadowAttentionSkip(smsShadowSource(orgId, conversation, lead, check));
      return;
    }
    if (delivery.action !== "send") {
      await finishAiAttentionCheck(check);
      if (delivery.mode === "training") {
        queueShadowDraft({
          ...smsShadowSource(orgId, conversation, lead, check),
          lead,
          phone: conversation.customerPhone,
          isNewInquiry: options.isNewInquiry,
        });
      }
      return;
    }

    const destination = resolveSmsDestination(conversation.customerPhone, "automated");
    if (!destination.ok) {
      await finishAiAttentionCheck(check);
      console.warn("[comm] Alex SMS reply skipped:", { reason: destination.reason, leadId: String(lead._id) });
      await AiAgentLog.create({
        organizationId: String(orgId),
        channel: "sms",
        leadId: lead._id,
        conversationId: conversation._id,
        status: "skipped",
        failureReason: `${destination.message} (${destination.reason})`,
      }).catch(() => undefined);
      return;
    }

    const restriction = await checkContactForSend({
      organizationId: orgId,
      phone: conversation.customerPhone,
      leadId: lead._id,
      customerId: conversation.customerId,
    }, { channel: "sms", purpose: "alex_sms_reply", actor: { kind: "ai", userId: AI_AGENT_ACTOR_ID, name: agentName } });
    if (restriction.status !== "allowed") {
      await finishAiAttentionCheck(check);
      console.warn("[comm] Alex SMS reply skipped: customer is not contactable", { status: restriction.status, leadId: String(lead._id) });
      await AiAgentLog.create({
        organizationId: String(orgId),
        channel: "sms",
        leadId: lead._id,
        conversationId: conversation._id,
        status: "skipped",
        failureReason: contactRestrictionSkipReason(restriction),
      }).catch(() => undefined);
      return;
    }

    const claimed = salesRep.active
      ? await claimAiGeneration({ ...check, allowNewerInbound: true })
      : await claimAiGeneration(check);
    if (!claimed) return;

    try {
      if (salesRep.active) await claimAutomatedOutreachLock(lead._id, false).catch(() => false);
      const [transcript, repliesSentToday, priorAiReplyCount, dealerName, coaching] = await Promise.all([
        buildSmsTranscript(conversation._id),
        CommunicationMessage.countDocuments({
          conversationId: conversation._id,
          direction: "outbound",
          "sentBy.userId": AI_AGENT_ACTOR_ID,
          createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        }),
        CommunicationMessage.countDocuments({
          conversationId: conversation._id,
          direction: "outbound",
          "sentBy.userId": AI_AGENT_ACTOR_ID,
        }),
        resolveDealerName(orgId),
        getRelevantAiCoaching({ organizationId: String(orgId), channel: "sms" }),
      ]);

      const [vehicleContext, soldNote] = await Promise.all([
        resolveVehicleContextForReply({
          organizationId: orgId,
          phone: conversation.customerPhone,
          triggerLead: lead,
          isNewInquiry: options.isNewInquiry,
          transcript,
        }),
        salesRep.active ? buildSoldVehicleContextNote({ organizationId: orgId, lead }) : Promise.resolve(""),
      ]);
      const replyLead = vehicleContext.lead || lead;
      const [knowledgeCandidates, vehicleInterest] = await Promise.all([
        loadReplyKnowledge({
          organizationId: String(orgId),
          channel: "sms",
          location: replyLead.location,
          transcript,
        }),
        describeVehicleInterest(replyLead, orgId),
      ]);
      const carfaxVehicle = await resolveCurrentVehicleAndPrice(replyLead).catch(() => null);
      markSalesRepTiming(timing, "context_loaded");

      await processAlexTurn({
        organizationId: String(orgId),
        leadId: String(replyLead._id),
        channel: "sms",
        conversationId: String(conversation._id),
        agentName,
        dealerName,
        customerFirstName: replyLead.firstName || lead.firstName,
        leadVehicleInterest: vehicleInterest,
        phone: conversation.customerPhone,
        transcript,
        repliesSentToday,
        isFirstReply: priorAiReplyCount === 0,
        coachingNotes: coaching.notes,
        coachingRuleIds: coaching.ids,
        coachingRules: coaching.rules,
        knowledgeCandidates,
        carfaxLink: carfaxLinkFromVehicle(carfaxVehicle?.vehicle),
        vehicleResolution: vehicleContext.resolution,
        vehicleContextNote: [buildVehicleContextNote(vehicleContext), soldNote].filter(Boolean).join(" "),
        vehicleClarification: vehicleContext.resolution === "ambiguous" ? vehicleContext.ambiguousCandidates : undefined,
        fallbackVehicleLabel: vehicleContext.resolution === "ambiguous" ? undefined : formatVehicleLabel(replyLead.vehicle) || undefined,
        fastPath: salesRep.active,
        allowNewerInbound: salesRep.active,
        onModelDone: () => markSalesRepTiming(timing, "model_done"),
        onReplySent: () => {
          markSalesRepTiming(timing, "telnyx_send_accepted");
          markSalesRepTiming(timing, "reply_sent");
          logSalesRepTiming(timing, { mode: salesRep.mode, active: salesRep.active });
        },
        send: async (text: string) => {
          const result = await sendStaffAttributedSms({
            orgId,
            toPhone: conversation.customerPhone,
            body: text,
            leadId: replyLead._id,
            customerId: conversation.customerId,
            actor: { userId: AI_AGENT_ACTOR_ID, name: salesRep.active ? salesRep.displayName : agentName },
            aiWorkflow: "sms_reply",
            beforeSend: async () => {
              if (await isSmsOptedOut(orgId, conversation.customerPhone)) throw new AiReplySuppressedError();
              await assertAiReplyAllowed(salesRep.active ? { ...check, allowNewerInbound: true } : check);
            },
            beforeDispatch: () => (salesRep.active
              ? claimAiReplyDispatch({ ...check, allowNewerInbound: true })
              : claimAiReplyDispatch(check)),
          });
          if (!result) throw new AiReplySuppressedError();
          // An AI reply does not clear needs-reply. A human rep still has to answer.
          return { messageId: String(result.message._id) };
        },
        notifyHandoff: async (reason, topic) => {
          const customerName =
            [replyLead.firstName, replyLead.lastName].filter(Boolean).join(" ").trim() || "A customer";
          await writeAiHandoff({
            organizationId: String(orgId),
            leadId: String(replyLead._id),
            channel: "sms",
            reason,
            topic,
            agentName,
            customerName,
            assignedTo: replyLead.assignedTo,
          });
        },
        noteInternal: async (note) => {
          await addLeadNoteAndNotify({
            organizationId: String(orgId),
            leadId: String(replyLead._id),
            text: note,
            authorType: "ai",
            authorName: agentName,
          }).catch((err) => console.error("[comm] withheld history note failed:", err));
        },
        notifyMilestone: async (note) => {
          try {
            const { decideAiInternalNote } = await import("../utils/aiInternalNotePolicy");
            const decision = decideAiInternalNote(note, { agentName, kind: "milestone" });
            if (!decision.keep) return;
            await addLeadNoteAndNotify({
              organizationId: String(orgId),
              leadId: String(replyLead._id),
              text: decision.text,
              authorType: "ai",
              authorName: agentName,
              milestone: true,
            });
          } catch (err) {
            console.error("[comm] Alex milestone note failed:", err);
          }
        },
        onCapExceeded: async () => {
          await Conversation.updateOne(
            { _id: conversation._id, orgId },
            { $set: { aiPausedAt: new Date(), aiPausedBy: { userId: "system", name: "Suprah AI" } } },
          );
          emitToOrg(orgId, "comm:ai_paused", {
            conversationId: String(conversation._id),
            paused: true,
            pausedBy: "Suprah AI",
          });
        },
        isPausedNow: async () => {
          return !(await canSendAiReply(salesRep.active ? { ...check, allowNewerInbound: true } : check));
        },
      });
    } finally {
      await Conversation.updateOne({ _id: conversation._id, orgId, aiGeneratingAt: claimed.aiGeneratingAt }, { $unset: { aiGeneratingAt: "" } });
    }
    await restoreNeedsReplyAfterAutomation(lead._id, orgId, needsReplyBefore, needsReplyStartedAt);
  } catch (err) {
    console.error("[comm] Alex trigger failed:", err);
  }
}

export async function triggerAiReplyForNewInquiry(orgId: any, lead: any, phone: string, inquiryText: string): Promise<void> {
  const salesRep = await resolveSalesRepSettings(orgId).catch(() => null);
  const text = String(inquiryText || "").trim() || (salesRep?.active ? "New lead just came in." : "");
  const rawPhone = String(phone || "").trim();
  if (!rawPhone || !text || !lead?._id) return;
  const destination = resolveSmsDestination(rawPhone, "automated");
  if (!destination.ok) {
    console.warn("[comm] New inquiry text skipped: phone number cannot be texted", { leadId: String(lead._id), reason: destination.reason });
    return;
  }
  const normalizedPhone = normalizePhone(rawPhone);
  if (!normalizedPhone || normalizedPhone === "+" || normalizedPhone !== destination.e164) {
    console.warn("[comm] New inquiry text skipped: phone number did not normalize consistently", { leadId: String(lead._id) });
    return;
  }

  try {
    const LeadModel = mongoose.model("Lead");
    const claimed = await LeadModel.findOneAndUpdate(
      { _id: lead._id, organizationId: orgId, aiFirstReplyTriggeredAt: null },
      { $set: { aiFirstReplyTriggeredAt: new Date() } },
    );
    if (!claimed) return;

    const conversation = await getOrCreateConversation({
      orgId,
      phone: normalizedPhone,
      leadId: lead._id,
      customerName: `${lead.firstName || ""} ${lead.lastName || ""}`.trim() || undefined,
    });

    const messageId = new mongoose.Types.ObjectId();
    const check = await beginAiAttentionCheck({
      organizationId: String(orgId),
      channel: "sms",
      targetId: String(conversation._id),
      messageId: String(messageId),
    });
    const message = await CommunicationMessage.create({
      _id: messageId,
      orgId,
      conversationId: conversation._id,
      leadId: lead._id,
      direction: "inbound",
      body: text,
      from: normalizedPhone,
      to: telnyx.COMPANY_NUMBER,
      status: "received",
      origin: "inquiry",
    });

    await bumpConversation(conversation._id, message);
    await touchLeadOnInbound(lead._id, orgId);
    emitToOrg(orgId, "comm:message:new", {
      message: message.toObject(),
      conversation: {
        _id: conversation._id,
        customerPhone: conversation.customerPhone,
        customerName: conversation.customerName,
        customerId: conversation.customerId,
        leadId: conversation.leadId,
      },
    });

    await triggerSmsAiReply(orgId, conversation, lead, check, text, false, { isNewInquiry: true });
  } catch (err) {
    console.error("[comm] triggerAiReplyForNewInquiry failed:", err);
  }
}

/** Inbound SMS from Telnyx webhook (message.received). */
export interface InboundSmsRetention {
  orgId: any;
  mode: LeadIntakeMode;
  messageId: mongoose.Types.ObjectId;
  inquiryId: string | null;
  replay: boolean;
  line?: DealershipLine | null;
}

export async function retainInboundSms(payload: any, orgOverride?: any): Promise<InboundSmsRetention | null> {
  const from = normalizePhone(payload?.from?.phone_number || payload?.from || "");
  const toEntry = Array.isArray(payload?.to) ? payload.to[0] : payload?.to;
  const toRaw = toEntry?.phone_number || (typeof toEntry === "string" ? toEntry : "");
  const to = toRaw ? normalizePhone(String(toRaw)) : "";
  const body = inboundTextOf(payload);
  if (!from || !body) return null;
  const dialedLine = await findDealershipLine(to);
  const orgId = orgOverride ?? dialedLine?.organizationId ?? (await getConfiguredInboundOrganization(to)) ?? resolveCompanyNumberOrg(to);
  const line = dialedLine && dialedLine.organizationId === String(orgId) ? dialedLine : null;
  if (!orgId) {
    console.error("[comm] Incoming text not assigned to any dealership: the texted number has no call routing setting and is not the configured company number with COMM_ORG_ID", { textedNumber: to || "(missing)", providerMessageId: String(payload?.id || "") });
    return null;
  }
  const mode = await getLeadIntakeMode(String(orgId));
  const messageId = new mongoose.Types.ObjectId();
  if (mode === "off") {
    const providerId = String(payload?.id || "").trim();
    if (!providerId) return { orgId, mode, messageId, inquiryId: null, replay: false };
    const filter = { organizationId: String(orgId), kind: "sms_message" as const, claimKey: providerId };
    const claim = await IntakeClaim.findOneAndUpdate(
      filter,
      { $setOnInsert: { ...filter, messageId, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) } },
      { new: true, upsert: true, includeResultMetadata: true },
    ).catch(async (err: any) => {
      if (err?.code !== 11000) throw err;
      return { lastErrorObject: { updatedExisting: true }, value: await IntakeClaim.findOne(filter).lean() } as any;
    });
    const existing = Boolean(claim?.lastErrorObject?.updatedExisting);
    const claimedId = claim?.value?.messageId;
    return {
      orgId,
      mode,
      messageId: existing && claimedId ? new mongoose.Types.ObjectId(String(claimedId)) : messageId,
      inquiryId: null,
      replay: existing,
      line,
    };
  }
  const customer = await findCustomerByPhone(orgId, from);
  const [firstName, ...rest] = (customerDisplayName(customer) || "").trim().split(/\s+/).filter(Boolean);
  const firstContact = await firstContactForPhone(orgId, from).catch(() => null);
  const smsDraft = { ...(line ? leadFieldsForLine(line) : {}), ...(firstContact || {}) };
  const { event, created } = await (await inquiryRecords()).recordInquiryEvent({
    organizationId: String(orgId),
    kind: "sms",
    receivedAt: new Date(),
    channel: "sms",
    source: LEAD_SOURCE.INBOUND_SMS,
    contact: { phone: from, firstName, lastName: rest.join(" ") || undefined, assurance: "carrier_verified" },
    comments: String(body).slice(0, 10000),
    sourceIds: { smsProviderMessageId: payload?.id || undefined, communicationMessageId: messageId },
    ...(Object.keys(smsDraft).length ? { leadDraft: smsDraft } : {}),
  });
  const originalId = (event as any).sourceIds?.communicationMessageId;
  return {
    orgId,
    mode,
    messageId: created || !originalId ? messageId : new mongoose.Types.ObjectId(String(originalId)),
    inquiryId: String(event._id),
    replay: !created,
    line,
  };
}

async function settleConversationInquiry(opts: {
  orgId: any;
  inquiryId: string;
  earlyOwnerId: string | null;
  conversation: any;
  unlink: () => Promise<unknown>;
}): Promise<any | null> {
  if (opts.earlyOwnerId) await (await lifecycleIntake()).skipLeadInquiryNotification(opts.inquiryId).catch(() => undefined);
  const result = await (await lifecycleIntake()).processLeadInquiry(opts.inquiryId);
  const ownerId = result.status === "associated" || result.status === "duplicate" ? result.leadId : null;
  const owner: any = ownerId
    ? await mongoose.model("Lead").findOne({ _id: ownerId, organizationId: opts.orgId, status: { $nin: LIFECYCLE_TERMINAL_STATUSES } })
    : null;
  if (!owner) {
    if (opts.earlyOwnerId) await opts.unlink().catch(() => undefined);
    return null;
  }
  if (String(opts.conversation.leadId || "") !== String(owner._id)) {
    const moved = await moveConversationToLead({ organizationId: opts.orgId, conversationId: opts.conversation._id, leadId: owner._id })
      .catch(() => ({ switched: false, pauseCleared: false }));
    opts.conversation.leadId = owner._id;
    if (moved.pauseCleared) {
      opts.conversation.aiPausedAt = undefined;
      opts.conversation.aiPausedBy = undefined;
    }
  }
  return owner;
}

export async function restoreInboundSmsFromInquiry(event: any): Promise<boolean> {
  const messageId = event?.sourceIds?.communicationMessageId;
  const from = event?.contact?.phone ? normalizePhone(String(event.contact.phone)) : "";
  const body = String(event?.comments || "");
  if (!messageId || !from || !body) return false;
  const orgId = String(event.organizationId);
  const command = normalizeSmsCommand(body);
  if (OPT_OUT_KEYWORDS.has(command) || OPT_IN_KEYWORDS.has(command)) {
    const receivedAt = new Date(event.receivedAt || Date.now());
    await SmsOptOut.updateOne(
      { organizationId: orgId, phone: from, $or: [{ changedAt: { $lt: receivedAt } }, { changedAt: null }] },
      { $set: { optedOut: OPT_OUT_KEYWORDS.has(command), changedAt: receivedAt, keyword: command } },
      { upsert: true },
    ).catch((err: any) => {
      if (err?.code !== 11000) throw err;
    });
    if (OPT_OUT_KEYWORDS.has(command)) {
      try {
        const { revokeSmsConsentOnStop } = await import("./smsConsent");
        await revokeSmsConsentOnStop(orgId, from, command);
      } catch (err) {
        console.error("[comm] SMS consent revoke failed:", err);
      }
    }
  }
  if (await CommunicationMessage.exists({ _id: messageId })) return false;
  const existing = await Conversation.findOne({ orgId: { $in: attentionOrgIds(orgId) }, customerPhone: from });
  const conversation = existing || (await getOrCreateConversation({ orgId, phone: from }));
  const message = await CommunicationMessage.create({
    _id: messageId,
    orgId: conversation.orgId,
    conversationId: conversation._id,
    leadId: event.association?.leadId ?? null,
    direction: "inbound",
    body,
    from,
    to: telnyx.COMPANY_NUMBER,
    status: "received",
    providerMessageId: event.sourceIds?.smsProviderMessageId,
  }).catch((err: any) => {
    if (err?.code === 11000) return null;
    throw err;
  });
  if (!message) return false;
  await bumpConversation(conversation._id, message);
  emitToOrg(conversation.orgId, "comm:message:new", {
    message: message.toObject(),
    conversation: { _id: conversation._id, customerPhone: conversation.customerPhone, leadId: conversation.leadId },
  });
  return true;
}

export async function handleInboundSms(payload: any, orgOverride?: any, retained?: InboundSmsRetention | null) {
  const from = normalizePhone(payload?.from?.phone_number || payload?.from || "");
  const toEntry = Array.isArray(payload?.to) ? payload.to[0] : payload?.to;
  const to = normalizePhone(toEntry?.phone_number || toEntry || telnyx.COMPANY_NUMBER);
  const body = inboundTextOf(payload);
  const pictureOnly = isPictureOnly(payload);
  const providerMessageId = payload?.id;

  if (!from || !body) return null;

  // Which org owns this number? Single-number setup: resolve org from env or
  // the first conversation. For a single-org deployment set COMM_ORG_ID.
  const retention = retained === undefined ? await retainInboundSms(payload, orgOverride) : retained;
  const orgId = retention?.orgId ?? null;
  if (!retention || !orgId) {
    console.error("[comm] inbound SMS but COMM_ORG_ID is not configured");
    return null;
  }
  const lifecycleMode = retention.mode;
  const lifecycle = lifecycleMode !== "off";
  const ownNumber = await isDealershipNumber(orgId, from).catch(() => false);
  if (retention.replay) {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (await CommunicationMessage.exists({ _id: retention.messageId })) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  if (providerMessageId) {
    const dupe = await CommunicationMessage.findOne({ providerMessageId,
      orgId: { $in: attentionOrgIds(String(orgId)) } }).lean<ICommunicationMessage>();
    if (dupe) {
      const { agentName } = await resolveAiAgentSettings(String(orgId));
      const { mode: recoveryMode } = await resolveAiChannelMode(orgId, 'sms');
      if (isAttentionScreeningMode(recoveryMode)) await recoverAiHumanAttention({ organizationId: String(orgId), channel: 'sms',
        targetId: String(dupe.conversationId), messageId: String(dupe._id), body: dupe.body, createdAt: dupe.createdAt, agentName });
      return dupe;
    }
  }

  const customer = await findCustomerByPhone(orgId, from);
  let lead = lifecycle
    ? lifecycleMode === "active" ? await (await lifecycleIntake()).findOpenLeadForContact(String(orgId), { phone: from }, { phoneVerified: true }).catch(() => null) : null
    : await findLeadByPhone(orgId, from);
  const earlyOwnerId = lifecycle && lead?._id ? String(lead._id) : null;
  const conversation = await getOrCreateConversation({
    orgId,
    phone: from,
    customerId: customer?._id,
    customerName:
      customerDisplayName(customer) ||
      (lead ? `${lead.firstName || ""} ${lead.lastName || ""}`.trim() || undefined : undefined),
    leadId: lifecycle ? undefined : lead?._id,
    inboundNumber: to,
  });
  if (earlyOwnerId && String(conversation.leadId || "") !== earlyOwnerId) {
    const moved = await moveConversationToLead({ organizationId: orgId, conversationId: conversation._id, leadId: lead._id })
      .catch(() => ({ switched: false, pauseCleared: false }));
    if (moved.switched) conversation.leadId = lead._id;
    if (moved.pauseCleared) {
      conversation.aiPausedAt = undefined;
      conversation.aiPausedBy = undefined;
    }
  }

  const messageId = retention.messageId;
  const media = await storeIncomingTextMedia(String(orgId), payload).catch(() => []);
  const check = await beginAiAttentionCheck({ organizationId: String(orgId), channel: 'sms',
    targetId: String(conversation._id), messageId: String(messageId) });
  const message = await CommunicationMessage.create({
    _id: messageId,
    orgId,
    conversationId: conversation._id,
    customerId: customer?._id ?? null,
    leadId: lead?._id ?? null,
    direction: "inbound",
    body,
    from,
    to,
    status: "received",
    providerMessageId,
    ...(media.length ? { media } : {}),
  }).catch((err: any) => {
    if (err?.code === 11000 && (retention.replay || err?.keyPattern?._id)) return null;
    throw err;
  });
  if (!message) return CommunicationMessage.findById(messageId).lean();

  const settleLifecycleSms = async (): Promise<any | null> => {
    if (lifecycleMode !== "active" || !retention.inquiryId) return null;
    const owner = await settleConversationInquiry({
      orgId,
      inquiryId: retention.inquiryId,
      earlyOwnerId,
      conversation,
      unlink: () => CommunicationMessage.updateOne({ _id: message._id, leadId: earlyOwnerId }, { $set: { leadId: null } }),
    });
    if (!owner) return null;
    await CommunicationMessage.updateOne(
      { _id: message._id },
      { $set: { leadId: owner._id, ...(owner.customerLink?.status === "linked" ? { customerId: owner.customerId } : {}) } },
    ).catch(() => undefined);
    return owner;
  };

  await bumpConversation(conversation._id, message);
  const receivedAt = new Date(message.createdAt || Date.now());
  const reaction = isReactionText(body);
  if (lead?._id) {
    if (!lifecycle && !isSmsKeyword(body) && !reaction) await markLeadAwaitingReply(lead._id, receivedAt);
    await touchLeadOnInbound(lead._id, orgId);
  }
  emitToOrg(orgId, "comm:message:new", {
    message: message.toObject(),
    conversation: {
      _id: conversation._id,
      customerPhone: conversation.customerPhone,
      customerName: conversation.customerName,
      customerId: conversation.customerId,
      leadId: conversation.leadId,
    },
  });

  const optHandled = lifecycle && HELP_KEYWORDS.has(normalizeSmsCommand(body))
    ? true
    : await handleSmsOptCommand(orgId, from, body).catch((err) => {
        console.error("[comm] handleSmsOptCommand failed:", err);
        return false;
      });

  const appointmentHandled = await handleAppointmentSmsReply(orgId, from, body, conversation._id, lead?._id).catch((err) => {
    console.error("[comm] handleAppointmentSmsReply failed:", err);
    return false;
  });
  let screened = false;
  if (!optHandled && !appointmentHandled && lead?._id && !ownNumber && !pictureOnly) {
    const { agentName } = await resolveAiAgentSettings(String(orgId));
    const { mode: screeningMode } = await resolveAiChannelMode(orgId, "sms");
    if (isAttentionScreeningMode(screeningMode)) {
      if (!(await screenAiHumanAttention({ ...check, leadId: String(lead._id), body, agentName, phone: conversation.customerPhone }))) {
        if (screeningMode === "training") queueShadowAttentionSkip(smsShadowSource(orgId, conversation, lead, check));
        if (lifecycle) settleLifecycleSms().catch((err) => console.error("[comm] lead intake for inbound SMS failed:", err));
        else if (!reaction) await markLeadAwaitingReply(lead._id, receivedAt, orgId);
        void notifyLeadMessageUnlessHandoff(orgId, lead, "sms", body);
        if (!lifecycle) {
          notifyExternalRepSafe({
            organizationId: orgId,
            leadId: lead._id,
            inboundMessageId: message._id,
            event: "customer_reply",
            channel: "sms",
            message: body,
            direction: "inbound",
            authorType: "customer",
          });
        }
        return message;
      }
      screened = true;
    }
  }
  const rescheduleReplyHandled =
    !optHandled && !appointmentHandled
      ? await captureRescheduleReply(orgId, from, body, conversation._id).catch((err) => {
          console.error("[comm] captureRescheduleReply failed:", err);
          return false;
        })
      : false;

  if (!optHandled && !appointmentHandled && !rescheduleReplyHandled) {
    if (lifecycle) {
      lead = await settleLifecycleSms().catch((err) => {
        console.error("[comm] lead intake for inbound SMS failed:", err);
        return null;
      });
    } else if (!lead) {
      const command = normalizeSmsCommand(body);
      const shortReply = CONFIRM_KEYWORDS.has(command) || RESCHEDULE_KEYWORDS.has(command);
      const result = shortReply && !conversation.leadId
        ? { lead: null, created: false }
        : await findOrCreateLeadForContact({
            orgId,
            conversation,
            existingLead: null,
            phone: from,
            customer,
            channel: "sms",
            line: retention.line,
          }).catch((err) => {
            console.error("[comm] findOrCreateLeadForContact (sms) failed:", err);
            return { lead: null, created: false };
          });
      lead = result.lead;

      if (lead) {
        await CommunicationMessage.updateOne(
          { _id: message._id },
          { $set: { leadId: lead._id, ...(lead.customerLink?.status === 'linked' ? { customerId: lead.customerId } : {}) } }
        ).catch(() => {});
        if (!result.created) await touchLeadEngagement(lead._id, receivedAt);
        if (result.created) emitToOrg(orgId, "lead:new", lead.toObject ? lead.toObject() : lead);
        else emitToOrg(orgId, "lead:update", { leadId: String(lead._id) });
        notifyExternalRepSafe({
          organizationId: orgId,
          leadId: lead._id,
          inboundMessageId: message._id,
          event: result.created ? "new_lead" : "customer_reply",
          channel: "sms",
          message: body,
          direction: "inbound",
          authorType: "customer",
        });

        if (result.created) {
          const customerNameForNotice = leadDisplayName(lead);
          const { title, message: notificationMessage } = notificationTemplates.new_lead({
            customerName: customerNameForNotice,
            source: LEAD_SOURCE.INBOUND_SMS,
          });
          notifyLeadPeople({
            organizationId: orgId,
            leadId: lead._id,
            type: "new_lead",
            title,
            message: notificationMessage,
            metadata: {
              leadId: String(lead._id),
              customerName: customerNameForNotice,
              source: LEAD_SOURCE.INBOUND_SMS,
              channel: "sms",
            },
            topicText: body,
          }).catch(() => undefined);
        }
      }
    }

    if (ownNumber) {
      await finishAiAttentionCheck(check);
    } else {
      if (lead?._id && !reaction) await markLeadAwaitingReply(lead._id, receivedAt, orgId);
      if (lead) void notifyLeadMessage(orgId, lead, "sms", body);
      if (pictureOnly) {
        await finishAiAttentionCheck(check);
      } else {
        triggerSmsAiReply(orgId, conversation, lead, check, body, screened, {
          timing: startSalesRepTiming("sms", lead?._id ? String(lead._id) : undefined),
        }).catch((err) => {
          console.error("[comm] triggerSmsAiReply failed:", err);
        });
      }
    }

    if (lead?._id && !lifecycle) {
      notifyExternalRepSafe({
        organizationId: orgId,
        leadId: lead._id,
        inboundMessageId: message._id,
        event: "customer_reply",
        channel: "sms",
        message: body,
        direction: "inbound",
        authorType: "customer",
      });
    }
  } else {
    if (lifecycle && retention.inquiryId) {
      await (await lifecycleIntake()).dismissLeadInquiry(retention.inquiryId, "sms_keyword").catch(() => undefined);
    }
    await finishAiAttentionCheck(check);
  }

  return message;
}

/** Delivery receipts (message.sent / message.finalized). */
const SMS_STATUS_ALLOWED_FROM: Record<string, string[]> = {
  sent: ["queued", "pending_reconciliation"],
  delivered: ["queued", "sent", "pending_reconciliation"],
  failed: ["queued", "sent", "pending_reconciliation"],
};

export async function handleSmsStatus(payload: any) {
  const providerMessageId = payload?.id;
  if (!providerMessageId) return;

  const toEntry = Array.isArray(payload?.to) ? payload.to[0] : null;
  const carrierStatus = toEntry?.status || payload?.status; // delivered | sending_failed | delivery_failed | sent ...

  let status: string | null = null;
  if (carrierStatus === "delivered") status = "delivered";
  else if (String(carrierStatus || "").includes("failed")) status = "failed";
  else if (carrierStatus === "sent") status = "sent";
  if (!status) return;

  const update: any = { status };
  if (status === "delivered") update.deliveredAt = new Date();
  if (status === "failed") {
    const errorDetail = telnyxDeliveryErrorDetail(payload);
    if (errorDetail) update.errorDetail = errorDetail;
  }

  const wasUncertain = status !== "failed" && (await isUncertainLeadText(providerMessageId));
  const message = await CommunicationMessage.findOneAndUpdate(
    { providerMessageId, status: { $in: SMS_STATUS_ALLOWED_FROM[status] } },
    { $set: update },
    { new: true }
  );
  if (message) {
    emitToOrg(message.orgId, "comm:message:status", {
      messageId: message._id,
      conversationId: message.conversationId,
      status: message.status,
    });
    if (wasUncertain) {
      await recordLateTextAnswer(message);
      await touchLeadEngagement(message.leadId, message.sentAt || message.createdAt);
    }
  }

  if (status === "delivered" || status === "failed") {
    const deliveryStatus = status === "delivered" ? "delivered" : "delivery_failed";
    await SmsCampaignRecipient.updateOne(
      { providerMessageId },
      { $set: { deliveryStatus, deliveryStatusUpdatedAt: new Date() } },
    ).catch(() => undefined);
    if (message) {
      await recordAppointmentSmsDelivery(providerMessageId, status).catch(() => undefined);
    }
  }
}

async function isUncertainLeadText(providerMessageId: string): Promise<boolean> {
  try {
    return Boolean(await CommunicationMessage.exists({
      providerMessageId,
      status: "pending_reconciliation",
      direction: "outbound",
      leadId: { $ne: null },
    }));
  } catch {
    return false;
  }
}

async function recordLateTextAnswer(message: any): Promise<void> {
  const sender = String(message?.sentBy?.userId ?? "");
  if (message?.direction !== "outbound" || !message.leadId || !mongoose.isValidObjectId(sender)) return;
  const at = message.sentAt || message.createdAt;
  await recordLeadAnswered(message.leadId, message.orgId, at);
  await recordPhoneAnswered(message.to, message.orgId, at);
}

/* ------------------------------ voice: inbound --------------------------- */

const ringTimers = new Map<string, NodeJS.Timeout>();

async function finishIvrMissed(call: any): Promise<void> {
  const claimed = await CallLog.findOneAndUpdate({ _id: call._id, status: 'missed', textBackSentAt: null }, {
    $set: { textBackSentAt: new Date() },
  }, { new: true });
  if (!claimed) return;
  await startVoicemail(claimed);
  await sendMissedCallTextBack(claimed);
  await notifyMissedCall(claimed);
}

const ABANDONED_CALL_MIN_MS = 5000;

function callerAbandoned(call: any, callerLeg: boolean): boolean {
  if (!callerLeg || call.direction !== "inbound" || call.answeredAt) return false;
  const started = new Date(call.startedAt || call.createdAt || 0).getTime();
  return started > 0 && Date.now() - started >= ABANDONED_CALL_MIN_MS;
}

async function followUpAbandonedCall(call: any): Promise<void> {
  const claimed = await CallLog.findOneAndUpdate(
    { _id: call._id, status: "missed", textBackSentAt: null },
    { $set: { textBackSentAt: new Date() } },
    { new: true }
  );
  if (!claimed) return;
  await sendMissedCallTextBack(claimed);
  await notifyMissedCall(claimed);
}

function realName(name: unknown): string | undefined {
  const parts = String(name || "").trim().split(/\s+/).filter((part) => part && !/^unknown$/i.test(part));
  return parts.length ? parts.join(" ") : undefined;
}

async function callerNameByPhone(orgId: any, phone: string): Promise<string | undefined> {
  try {
    const normalizedPhone = normalizeIdentityPhone(phone);
    if (!orgId || !normalizedPhone) return undefined;
    const leads: any[] = await mongoose.model('Lead').find({ organizationId: orgId, normalizedPhone })
      .sort({ updatedAt: -1, _id: -1 }).limit(5).select("firstName lastName").maxTimeMS(1500).lean();
    const names = new Map<string, string>();
    for (const lead of leads) {
      const name = realName(`${lead.firstName || ""} ${lead.lastName || ""}`);
      if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    return names.size === 1 ? [...names.values()][0] : undefined;
  } catch {
    return undefined;
  }
}

async function endRetiredPhoneLeg(payload: any): Promise<void> {
  const leg = String(payload?.call_control_id || "");
  if (leg) await telnyx.hangupCall(leg).catch(() => {});
}

async function endRetiredPhoneBridge(payload: any, state: any): Promise<void> {
  const leg = String(payload?.call_control_id || "");
  if (!leg || !mongoose.isValidObjectId(String(state?.callLogId || ""))) return;
  const call: any = await CallLog.findOne({ _id: state.callLogId, answeredVia: "phone", agentLegCallControlId: leg, status: "in-progress" })
    .select("providerCallControlId").lean().catch(() => null);
  if (call?.providerCallControlId) await telnyx.hangupCall(call.providerCallControlId).catch(() => {});
}

async function endRetiredPhoneLegs(call: any): Promise<void> {
  const legs = ((call?.phoneLegs || []) as any[]).filter((leg) => leg?.state !== "ended" && leg?.callControlId);
  await Promise.all(legs.map((leg) => telnyx.hangupCall(String(leg.callControlId)).catch(() => {})));
}

async function pushIncomingCall(call: any): Promise<void> {
  try {
    const routed = call?.routing;
    let ids: string[] = (routed ? (routed.allOrg ? [] : routed.recipientIds) : call?.ringRecipientIds) || [];
    if (!ids.length && (!routed || routed.allOrg)) {
      const staff: any[] = await CrmUser.find({ organizationId: call.orgId, isActive: true, isSystem: { $ne: true }, isOffboarded: { $ne: true } }).select("_id").lean();
      ids = staff.map((user) => String(user._id));
    }
    const payload = incomingCallPushPayload(call);
    await Promise.allSettled([...new Set(ids.map(String))].map((id) => UnifiedPushService.sendToUser(id, payload)));
  } catch (error) {
    console.error("[comm] Incoming call push failed", error);
  }
}

export function incomingCallPushPayload(call: any) {
  const callId = String(call._id);
  const caller = call.customerName || prettyPhone(call.from);
  const line = calledLine(call);
  const query = new URLSearchParams({ ...(call.leadId ? { leadId: String(call.leadId) } : {}), incomingCall: callId });
  return {
    title: `Incoming call from ${caller}`,
    body: line ? `On ${line}` : "Customer call",
    tag: `incoming-call-${callId}`,
    topic: `incoming-call-${callId}`,
    ttlSeconds: INCOMING_CALL_PUSH_TTL_SECONDS,
    callActions: [{ action: "answer", title: "Answer" }, { action: "decline", title: "Decline" }],
    data: {
      url: `/crm/leads?${query.toString()}`,
      callId,
      ...(typeof call.routing?.revision === "number" ? { callRevision: call.routing.revision } : {}),
    },
  };
}

async function confirmAnsweredFromEvidence(call: any): Promise<boolean> {
  if (call?.status !== "answering" || !call.routing) return false;
  const proof: any = await CallLog.findOne({ _id: call._id, status: "answering", "routing.revision": call.routing.revision })
    .select("+recordingCorrelation agentLegCallControlId routing.history").lean();
  const leg = String(proof?.agentLegCallControlId || "");
  if (!leg || proof?.recordingCorrelation?.answerControlId !== leg) return false;
  const claimedAt = [...(proof.routing?.history || [])].reverse().find((entry: any) => entry?.reason === "agent-answering")?.at;
  const answeredAt = claimedAt && !Number.isNaN(new Date(claimedAt).getTime()) ? new Date(claimedAt) : new Date();
  const live = await CallLog.findOneAndUpdate(
    { _id: call._id, status: "answering", "routing.revision": call.routing.revision, agentLegCallControlId: leg },
    {
      $set: { status: "in-progress", answeredAt, "routing.deadline": null },
      $push: { "routing.history": { stage: call.routing.stage, reason: "answer-confirmed-late", at: new Date() } },
    },
    { new: true },
  );
  if (!live) return false;
  console.info(`[ivr-route] call=${String(live._id).slice(-6)} rev=${live.routing?.revision} status=answering>in-progress reason=answer-confirmed-late`);
  clearIvrTimer(String(live._id));
  await stopHoldAudio(live);
  emitCallUpdate(live);
  if (live.leadId) await recordLeadAnswered(live.leadId, live.orgId, live.answeredAt);
  return true;
}

async function endGoneCaller(call: any, reason: string): Promise<void> {
  const abandoned = callerAbandoned(call, true);
  const now = new Date();
  const ended = await CallLog.findOneAndUpdate(
    { _id: call._id, status: { $in: ["ivr", "ringing"] }, ...(call.routing ? { "routing.revision": call.routing.revision } : {}) },
    {
      $set: {
        status: abandoned ? "missed" : "canceled", endedAt: now, hangupCause: reason,
        ...(abandoned ? { abandonedAt: now } : {}),
        ...(call.routing ? { "routing.stage": "terminal", "routing.deadline": null } : {}),
      },
      ...(call.routing ? { $push: { "routing.history": { stage: "terminal", reason, at: now } } } : {}),
    },
    { new: true },
  );
  if (!ended) return;
  clearIvrTimer(String(ended._id));
  if (ended.routing) emitIvrCall(ended);
  else emitCallUpdate(ended);
  if (abandoned) await followUpAbandonedCall(ended);
}

async function claimMissError(callId: string, orgId: any): Promise<Error> {
  const current: any = mongoose.isValidObjectId(String(callId))
    ? await CallLog.findOne({ _id: callId, orgId }).select("status").lean().catch(() => null)
    : null;
  const miss = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
  if (["answering", "in-progress"].includes(current?.status)) return miss("Another teammate answered this call.");
  if (current?.status === "ivr") return miss("This call moved to another group.");
  if (current?.status === "ringing") return miss("This call just moved. Please try answering again.", 425);
  return miss("This call already ended.");
}

const ivrCallbacks = {
  missed: finishIvrMissed,
  ringing: (call: any) => pushIncomingCall(call),
  confirmAnswered: confirmAnsweredFromEvidence,
  callerGone: endGoneCaller,
};

function prettyPhone(value: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(value || ""));
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : String(value || "an unknown number");
}

function calledLine(call: any): string {
  const line = String(call?.lineLabel || "").trim();
  const picked = String(call?.routing?.selectedLabel || "").trim();
  if (!picked || line.toLowerCase().includes(picked.toLowerCase())) return line;
  return line ? `${line}, ${picked}` : picked;
}

async function notifyMissedCall(call: any): Promise<void> {
  try {
    const orgId = String(call.orgId);
    const caller = call.customerName || prettyPhone(call.from);
    const line = calledLine(call);
    const { title, message } = notificationTemplates.missed_call({ caller, line });
    const metadata = {
      callId: String(call._id),
      ...(call.leadId ? { leadId: String(call.leadId), route: `/crm/leads?leadId=${call.leadId}` } : { route: "/crm/leads" }),
    };
    const groupId = call.ringGroupId || call.routing?.targetGroupId || null;
    const storeTeamIds = groupId && mongoose.isValidObjectId(String(groupId))
      ? await routingGroupRecipients(orgId, String(groupId)).catch(() => [] as string[])
      : [];
    const extraTeamIds = storeTeamIds.length && call.extraRingGroupId && mongoose.isValidObjectId(String(call.extraRingGroupId))
      ? await routingGroupRecipients(orgId, String(call.extraRingGroupId)).catch(() => [] as string[])
      : [];
    const ringTeamIds = [...new Set([...storeTeamIds, ...extraTeamIds])];
    await notifyLeadPeople({
      organizationId: orgId,
      leadId: call.leadId,
      type: "missed_call",
      title,
      message,
      metadata,
      ringTeamIds,
      tagText: `Missed call from ${caller}${line ? ` to ${line}` : ""}`,
    });
  } catch (error) {
    console.error("[comm] missed call notification failed", error);
  }
}

function ringRooms(call: any): string[] {
  return [...new Set<string>((call.ringRecipientIds || []).flatMap((id: string) => [`user:${id}`, `crm-user:${id}`]))];
}

function emitRingingCall(call: any, event: "comm:call:incoming" | "comm:call:update" = "comm:call:incoming"): void {
  if (call.leadId) emitToOrg(call.orgId, "lead:update", { leadId: String(call.leadId) });
  const payload = { call: call.toObject ? call.toObject() : call };
  const rooms = ringRooms(call);
  if (!rooms.length) {
    emitToOrg(call.orgId, event, payload);
    return;
  }
  try {
    getSocketIO()?.to(rooms).emit(event, { ...payload, orgId: String(call.orgId) });
  } catch {
    return;
  }
}

async function releaseLegacyCaller(call: any): Promise<void> {
  if (!call?.providerCallControlId) return;
  await startVoicemail(call);
}

function armLegacyRingTimer(call: any, delayMs: number): void {
  const callId = String(call._id);
  const orgId = call.orgId;
  const existing = ringTimers.get(callId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(async () => {
    ringTimers.delete(callId);
    const still = await CallLog.findOneAndUpdate(
      { _id: call._id, status: "ringing" },
      { $set: { status: "missed", endedAt: new Date(), textBackSentAt: new Date() } },
      { new: true }
    );
    if (still) {
      emitToOrg(orgId, "comm:call:update", { call: still.toObject() });
      await startVoicemail(still);
      await sendMissedCallTextBack(still);
      await notifyMissedCall(still);
    }
  }, delayMs);
  ringTimers.set(callId, timer);
}

async function waitForUnconfirmedTransfer(call: any): Promise<any> {
  const still = await CallLog.findOne({ _id: call._id, status: "answering" });
  if (!still || ringTimers.has(String(call._id))) return still || call;
  armLegacyTransferWait(still);
  emitCallUpdate(still);
  return still;
}

function armLegacyTransferWait(call: any): void {
  const callId = String(call._id);
  const existing = ringTimers.get(callId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(async () => {
    ringTimers.delete(callId);
    const missed = await CallLog.findOneAndUpdate(
      { _id: call._id, status: "answering" },
      { $set: { status: "missed", endedAt: new Date(), answeredBy: null, hangupCause: "transfer-not-confirmed", textBackSentAt: new Date() } },
      { new: true }
    ).catch(() => null);
    if (!missed) return;
    emitCallUpdate(missed);
    await releaseLegacyCaller(missed);
    await sendMissedCallTextBack(missed);
    await notifyMissedCall(missed);
  }, LEGACY_TRANSFER_WAIT_MS);
  ringTimers.set(callId, timer);
}

async function returnLegacyCallToRinging(call: any, reason: string): Promise<boolean> {
  const startedAt = new Date(call.startedAt || call.createdAt || Date.now()).getTime();
  const remaining = startedAt + RING_TIMEOUT_MS - Date.now();
  if (!(remaining >= RING_RETRY_MIN_MS)) return false;
  const reopened = await CallLog.findOneAndUpdate(
    { _id: call._id, status: "answering" },
    { $set: { status: "ringing", answeredBy: null, hangupCause: String(reason || "agent-unavailable").slice(0, 200) } },
    { new: true }
  );
  if (!reopened) return false;
  armLegacyRingTimer(reopened, remaining);
  emitRingingCall(reopened);
  return true;
}

const refusedInboundCalls = new Map<string, number>();

async function refuseUnassignedInboundCall(callControlId: string, to: string): Promise<void> {
  const now = Date.now();
  for (const [id, at] of refusedInboundCalls) if (now - at > 10 * 60 * 1000) refusedInboundCalls.delete(id);
  if (refusedInboundCalls.has(callControlId)) return;
  refusedInboundCalls.set(callControlId, now);
  console.error("[comm] Incoming call not assigned to any dealership: the called number has no call routing setting and is not the configured company number with COMM_ORG_ID", { calledNumber: to || "(missing)", callControlId });
  await telnyx.playMissedAndHangup(callControlId, "Thank you for calling. We are unable to take your call right now. Please try again later.").catch(() => {});
}

function resolveCompanyNumberOrg(to: string): string | null {
  const configured = String(process.env.COMM_ORG_ID || "").trim();
  const companyNumber = telnyx.COMPANY_NUMBER ? normalizePhone(telnyx.COMPANY_NUMBER) : "";
  if (!configured || !to || !companyNumber || to !== companyNumber) return null;
  return configured;
}

export async function handleCallGatherEnded(payload: any): Promise<void> {
  const state = decodeClientState(payload?.client_state);
  if (String(state?.kind || '').startsWith('phone-')) {
    await endRetiredPhoneLeg(payload);
    return;
  }
  await handleIvrGather(payload, ivrCallbacks);
}

export async function recoverPendingIvrCalls(orgId?: string): Promise<void> {
  await recoverIvrCalls(ivrCallbacks, orgId);
}

function emitCallUpdate(call: any): void {
  if (call.routing) emitIvrCall(call);
  else if (call.status === 'ringing' && call.ringRecipientIds?.length) emitRingingCall(call, 'comm:call:update');
  else {
    emitToOrg(call.orgId, 'comm:call:update', { call: call.toObject() });
    if (call.leadId) emitToOrg(call.orgId, 'lead:update', { leadId: String(call.leadId) });
  }
}

/** call.initiated webhook. Fresh inbound calls create a ringing CallLog and
 *  broadcast to every online agent. Agent legs (tagged via client_state) and
 *  our own outbound Call Control legs are ignored here. */
export async function handleCallInitiated(payload: any) {
  const direction = payload?.direction; // "incoming" | "outgoing"
  const clientState = decodeClientState(payload?.client_state);
  if (clientState?.kind === 'recording-outbound') return;
  if (clientState?.kind === 'agent-leg') {
    if (clientState.revision !== undefined) {
      const active = await CallLog.findOneAndUpdate({ _id: clientState.callLogId, 'routing.revision': clientState.revision, $or: [
        { status: 'answering' }, { status: 'in-progress', agentLegCallControlId: { $in: [null, payload.call_control_id] } },
      ] }, {
        $set: { agentLegCallControlId: payload.call_control_id },
      }, { new: true });
      if (!active) await telnyx.hangupCall(payload.call_control_id).catch(() => {});
    }
    return;
  }
  if (direction !== 'incoming') return;

  const callControlId = payload?.call_control_id;
  const callSessionId = payload?.call_session_id;
  if (!callControlId || typeof callControlId !== "string") return;
  const from = normalizePhone(payload?.from || "");
  const to = payload?.to ? normalizePhone(String(payload.to)) : "";

  // Idempotency
  const existing = await CallLog.findOne({ providerCallControlId: callControlId }).lean();
  if (existing) return;

  let inboundRouting = await getInboundRoutingConfig(to);
  const dialedLine = await findDealershipLine(to);
  const orgId = inboundRouting?.orgId ?? dialedLine?.organizationId ?? await getConfiguredInboundOrganization(to) ?? resolveCompanyNumberOrg(to);
  const line = dialedLine && dialedLine.organizationId === String(orgId) ? dialedLine : null;
  if (!orgId) {
    await refuseUnassignedInboundCall(callControlId, to);
    return;
  }

  try { await IvrInboundClaim.create({ callControlId, organizationId: orgId }); }
  catch (error: any) {
    if (error?.code === 11000) return;
    if (inboundRouting) {
      console.error('[ivr] Could not reserve inbound call; using legacy inbound flow', error);
      inboundRouting = null;
    } else {
      console.error('[comm] Could not reserve inbound call; continuing without duplicate protection', error);
    }
  }

  const intakeMode: LeadIntakeMode = await getLeadIntakeMode(String(orgId)).catch(() => "paused" as LeadIntakeMode);
  const lifecycle = intakeMode !== "off";
  const customer = await findCustomerByPhone(orgId, from);
  let callInquiryId: string | null = null;
  if (lifecycle) {
    const [firstName, ...rest] = (customerDisplayName(customer) || "").trim().split(/\s+/).filter(Boolean);
    const firstContact = await firstContactForPhone(orgId, from).catch(() => null);
    const callDraft = { ...(line ? leadFieldsForLine(line) : {}), ...(firstContact || {}) };
    const recorded = await (await inquiryRecords()).recordInquiryEvent({
      organizationId: String(orgId),
      kind: "call",
      receivedAt: new Date(),
      channel: "phone",
      source: LEAD_SOURCE.INBOUND_CALL,
      contact: { phone: from, firstName, lastName: rest.join(" ") || undefined, assurance: "carrier_verified" },
      sourceIds: { callControlId },
      ...(Object.keys(callDraft).length ? { leadDraft: callDraft } : {}),
    }).catch((err) => {
      console.error("[comm] inbound call could not be recorded for lead intake", err);
      return null;
    });
    if (recorded && !recorded.created) return;
    callInquiryId = recorded ? String(recorded.event._id) : null;
  }
  let lead = lifecycle
    ? intakeMode === "active" ? await (await lifecycleIntake()).findOpenLeadForContact(String(orgId), { phone: from }, { phoneVerified: true }).catch(() => null) : null
    : await findLeadByPhone(orgId, from);
  const earlyCallOwnerId = lifecycle && lead?._id ? String(lead._id) : null;
  const displayName =
    customerDisplayName(customer) ||
    (lead ? `${lead.firstName || ""} ${lead.lastName || ""}`.trim() || undefined : undefined);
  const conversation = await getOrCreateConversation({
    orgId,
    phone: from,
    customerId: customer?._id,
    customerName: displayName,
    leadId: lifecycle ? undefined : lead?._id,
    inboundNumber: to,
  });

  if (!lifecycle && !lead) {
    const result = await findOrCreateLeadForContact({
      orgId,
      conversation,
      existingLead: null,
      phone: from,
      customer,
      channel: "phone",
      line,
    }).catch((err) => {
      console.error("[comm] findOrCreateLeadForContact (call) failed:", err);
      return { lead: null, created: false };
    });
    lead = result.lead;
    if (lead && result.created) {
      emitToOrg(orgId, "lead:new", lead.toObject ? lead.toObject() : lead);
      const customerNameForNotice = leadDisplayName({ ...(lead.toObject ? lead.toObject() : lead), phone: lead.phone || from });
      const { title, message: notificationMessage } = notificationTemplates.new_lead({ customerName: customerNameForNotice, source: LEAD_SOURCE.INBOUND_CALL });
      notifyLeadPeople({
        organizationId: orgId,
        leadId: lead._id,
        type: "new_lead",
        title,
        message: notificationMessage,
        metadata: { leadId: String(lead._id), customerName: customerNameForNotice, source: LEAD_SOURCE.INBOUND_CALL, channel: "phone", route: `/crm/leads?leadId=${lead._id}` },
      }).catch(() => undefined);
    }
  }

  const ringTeam = !inboundRouting && line?.ringGroupId
    ? await routingGroupRecipients(String(orgId), line.ringGroupId).catch(() => [] as string[])
    : [];
  const allLocations = ringTeam.length && line?.kind === 'location'
    ? await allLocationsRing(orgId).catch(() => null)
    : null;
  const ringRecipients = allLocations ? [...new Set([...ringTeam, ...allLocations.recipientIds])] : ringTeam;
  const lineLocationCode = line?.kind === "location" && line.location ? await resolveCallLocationCode(orgId, line.location) : null;
  const call = await CallLog.create({
    orgId,
    customerId: lead?.customerLink?.status === 'linked' ? lead.customerId : customer?._id ?? null,
    leadId: lead?._id ?? null,
    conversationId: conversation._id,
    direction: "inbound",
    from,
    to,
    status: inboundRouting ? 'ivr' : 'ringing',
    providerCallControlId: callControlId,
    providerCallSessionId: callSessionId,
    startedAt: new Date(),
    customerName: realName(displayName) || (await callerNameByPhone(orgId, from)),
    ...(line ? { lineLabel: line.label } : {}),
    ...(ringTeam.length ? { ringGroupId: line!.ringGroupId, ringRecipientIds: ringRecipients } : {}),
    ...(allLocations ? { extraRingGroupId: allLocations.groupId } : {}),
    ...(lineLocationCode ? { locationCode: lineLocationCode, locationSource: "line" } : {}),
  });
  if (call.leadId) void touchLeadOnInbound(call.leadId, orgId);
  if (call.leadId) {
    notifyExternalRepSafe({
      organizationId: orgId,
      leadId: call.leadId,
      inboundMessageId: call._id,
      event: "customer_reply",
      channel: "phone",
      message: "Inbound call",
      direction: "inbound",
      authorType: "customer",
    });
  }
  void grantCallbackPermission(call).catch((err) => console.error("[comm] Could not save the callback permission for a Do Not Contact caller", err));

  if (intakeMode === "active" && callInquiryId) {
    const inquiryId = callInquiryId;
    settleConversationInquiry({
      orgId,
      inquiryId,
      earlyOwnerId: earlyCallOwnerId,
      conversation,
      unlink: () => CallLog.updateOne({ _id: call._id, leadId: earlyCallOwnerId }, { $set: { leadId: null } }),
    }).then(async (owner) => {
      if (!owner || String(owner._id) === earlyCallOwnerId) return;
      const updated = await CallLog.findOneAndUpdate({ _id: call._id }, { $set: { leadId: owner._id } }, { new: true });
      if (updated) emitCallUpdate(updated);
      await touchLeadOnInbound(owner._id, orgId);
    }).catch((err) => console.error("[comm] lead intake for inbound call failed:", err));
  }

  if (inboundRouting && await initializeIvr(call, inboundRouting.config, ivrCallbacks)) return;
  const legacyCall = inboundRouting ? await CallLog.findById(call._id) : call;
  emitRingingCall(legacyCall);
  armLegacyRingTimer(call, RING_TIMEOUT_MS);
  void pushIncomingCall(legacyCall);
}

/** Atomic first-to-answer claim. Two agents clicking Answer at once: exactly
 *  one findOneAndUpdate wins; the loser gets null and a 409. */
export async function claimInboundCall(opts: { callId: string; orgId: any; user: IActorRef; tabKey?: unknown }, retried = false): Promise<any> {
  const startedAt = Date.now();
  const pending = await CallLog.findOne({ _id: opts.callId, orgId: opts.orgId, status: 'ringing' });
  if (!pending) throw await claimMissError(opts.callId, opts.orgId);
  if (pending?.routing && !await canReceiveIvrCall(pending, String(opts.user.userId))) {
    throw Object.assign(new Error('This call is routed to another group'), { statusCode: 403 });
  }
  if (!pending.routing && pending.ringRecipientIds?.length && !pending.ringRecipientIds.includes(String(opts.user.userId))) {
    throw Object.assign(new Error('This call is for another team'), { statusCode: 403 });
  }
  const cred: any = await browserCredentialFor(opts.user, opts.tabKey);
  if (!cred) {
    throw Object.assign(new Error("Your phone line isn't connected yet. Please try again."), { statusCode: 428 });
  }
  const call = await CallLog.findOneAndUpdate(
    { _id: opts.callId, orgId: opts.orgId, status: "ringing", ...(pending.routing ? { 'routing.revision': pending.routing.revision } : {}) },
    pending.routing
      ? {
        $set: { status: "answering", answeredBy: opts.user, answeredVia: "browser", 'routing.deadline': new Date(Date.now() + BROWSER_ANSWER_WINDOW_MS) },
        $inc: { 'routing.revision': 1 },
        $push: { 'routing.history': { stage: pending.routing.stage, reason: 'agent-answering', at: new Date() } },
      }
      : { $set: { status: "answering", answeredBy: opts.user, answeredVia: "browser" } },
    { new: true }
  );
  if (!call) {
    if (!retried && pending.routing && await CallLog.exists({ _id: opts.callId, orgId: opts.orgId, status: "ringing" })) {
      return claimInboundCall(opts, true);
    }
    throw await claimMissError(opts.callId, opts.orgId);
  }
  const lookupMs = Date.now() - startedAt;
  if (call.routing) armIvrTimer(call, ivrCallbacks);

  const timer = ringTimers.get(String(call._id));
  if (timer && !call.routing) {
    clearTimeout(timer);
    ringTimers.delete(String(call._id));
  }
  const holdStartedAt = Date.now();
  if (call.routing) await stopHoldAudio(call);
  const transferStartedAt = Date.now();
  const logClaim = (result: string) => console.info(
    `[call-claim] call=${String(call._id).slice(-6)} rev=${call.routing?.revision ?? "-"} line=${parseTabKey(opts.tabKey) ? "tab" : "shared"} lookup=${lookupMs}ms hold=${transferStartedAt - holdStartedAt}ms transfer=${Date.now() - transferStartedAt}ms total=${Date.now() - startedAt}ms result=${result}`
  );

  try {
    await telnyx.transferToAgent(call.providerCallControlId!, cred.sipUsername, {
      kind: "agent-leg",
      callLogId: String(call._id),
      userId: String(opts.user.userId),
      ...(call.routing ? { revision: call.routing.revision } : {}),
    });
  } catch (err: any) {
    if (call.routing ? !isTelnyxRejection(err) : isRequestTimeout(err)) {
      logClaim("unconfirmed");
      console.error("[comm] The transfer to the employee's browser was not confirmed; waiting for the answer", { callId: String(call._id), error: String(err?.message || err).slice(0, 200) });
      if (!call.routing) return waitForUnconfirmedTransfer(call);
      emitCallUpdate(call);
      return call;
    }
    logClaim("failed");
    if (call.routing) {
      await ivrAgentFailed(call, ivrCallbacks, 'transfer-failed');
      throw Object.assign(new Error('Could not bridge the call; trying the fallback route'), { statusCode: 502 });
    }
    console.error("[comm] Could not connect the call to the employee's browser", { callId: String(call._id), error: String(err?.message || err).slice(0, 200) });
    if (await returnLegacyCallToRinging(call, String(err?.message || "bridge-failed"))) {
      throw new ApiError(502, "The call couldn't connect to your browser, so it is ringing for your teammates again.");
    }
    const failed = await CallLog.findOneAndUpdate(
      { _id: call._id, status: "answering" },
      { $set: { status: "failed", hangupCause: String(err?.message).slice(0, 200), endedAt: new Date() } },
      { new: true }
    );
    if (failed) {
      emitToOrg(opts.orgId, "comm:call:update", { call: failed.toObject() });
      await releaseLegacyCaller(call);
    }
    throw Object.assign(new Error("Could not bridge the call"), { statusCode: 502 });
  }

  logClaim("ok");
  emitCallUpdate(call);
  return call;
}

/** call.answered — the agent leg picked up → call is live. */
export async function handleCallAnswered(payload: any) {
  const clientState = decodeClientState(payload?.client_state);
  if (String(clientState?.kind || '').startsWith('phone-')) {
    await endRetiredPhoneLeg(payload);
    return;
  }
  if (clientState?.kind === 'ivr-customer') {
    await handleIvrCustomerAnswered(payload, ivrCallbacks);
    return;
  }
  const sessionId = payload?.call_session_id;

  const query = clientState?.callLogId
    ? { _id: clientState.callLogId }
    : { providerCallSessionId: sessionId };

  const existingCall = await CallLog.findOne(query);
  const untaggedAgentLeg = !clientState && Boolean(payload?.call_control_id) && payload.call_control_id !== existingCall?.providerCallControlId;
  if (existingCall?.routing) {
    const taggedAgentLeg = clientState?.kind === 'agent-leg' && clientState.revision === existingCall.routing.revision;
    if (taggedAgentLeg && existingCall.status === 'in-progress' && !existingCall.agentLegCallControlId && payload?.call_control_id) {
      await CallLog.updateOne(
        { _id: existingCall._id, status: 'in-progress', 'routing.revision': existingCall.routing.revision, agentLegCallControlId: null },
        { $set: { agentLegCallControlId: payload.call_control_id } },
      );
      return;
    }
    if (!(taggedAgentLeg || untaggedAgentLeg) || existingCall.status !== 'answering') return;
  } else if (String(clientState?.kind || '').startsWith('ivr-')) return;

  const call = await CallLog.findOneAndUpdate(
    { ...query, status: { $in: ["ringing", "answering"] }, ...(existingCall?.routing ? { 'routing.revision': existingCall.routing.revision } : {}) },
    {
      $set: {
        status: "in-progress",
        answeredAt: new Date(),
        ...((clientState?.kind === "agent-leg" || (existingCall?.routing && untaggedAgentLeg)) && payload?.call_control_id
          ? { agentLegCallControlId: payload.call_control_id }
          : {}),
        ...(existingCall?.routing ? { "routing.deadline": null } : {}),
      },
    },
    { new: true }
  );
  if (call) {
    if (call.routing) {
      clearIvrTimer(String(call._id));
      await stopHoldAudio(call);
    }
    emitCallUpdate(call);
    if (call.leadId) await recordLeadAnswered(call.leadId, call.orgId, call.answeredAt);
  }
}

export async function confirmBrowserAnswered(opts: { callId: string; orgId: any; user: IActorRef; revision?: unknown }) {
  if (!mongoose.isValidObjectId(String(opts.callId))) return null;
  const userId = String(opts.user.userId || "");
  if (!userId) return null;
  const answeredBy: unknown[] = [userId, ...(mongoose.isValidObjectId(userId) ? [new mongoose.Types.ObjectId(userId)] : [])];
  const existing: any = await CallLog.findOne({ _id: opts.callId, orgId: opts.orgId, status: "answering", "answeredBy.userId": { $in: answeredBy } });
  if (!existing) return null;
  if (existing.routing && Number(opts.revision) !== existing.routing.revision) return null;
  const call = await CallLog.findOneAndUpdate(
    { _id: existing._id, status: "answering", ...(existing.routing ? { "routing.revision": existing.routing.revision } : {}) },
    { $set: { status: "in-progress", answeredAt: new Date(), ...(existing.routing ? { "routing.deadline": null } : {}) } },
    { new: true }
  );
  if (!call) return null;
  if (call.routing) {
    clearIvrTimer(String(call._id));
    await stopHoldAudio(call);
  }
  emitCallUpdate(call);
  if (call.leadId) await recordLeadAnswered(call.leadId, call.orgId, call.answeredAt);
  return call;
}

const HANGUP_WAITS_MS = [1500, 3000];

/** call.hangup — finalize whichever leg ends the session. */
export async function handleCallHangup(payload: any, attempt = 0, waited = 0): Promise<void> {
  const sessionId = payload?.call_session_id;
  const clientState = decodeClientState(payload?.client_state);
  const cause = payload?.hangup_cause;
  if (String(clientState?.kind || '').startsWith('phone-')) {
    await endRetiredPhoneBridge(payload, clientState);
    return;
  }

  const query: any = clientState?.callLogId
    ? { _id: clientState.callLogId }
    : { providerCallSessionId: sessionId };

  let call = await CallLog.findOne(query);
  if (!call) {
    if (!clientState && sessionId && payload?.call_control_id && waited < HANGUP_WAITS_MS.length) {
      await new Promise((resolve) => setTimeout(resolve, HANGUP_WAITS_MS[waited]));
      await handleCallHangup(payload, attempt, waited + 1);
    }
    return;
  }
  if (["completed", "missed", "failed", "canceled"].includes(call.status)) return;

  if (call.routing && payload.call_control_id !== call.providerCallControlId) {
    if (clientState?.kind !== 'agent-leg' || clientState.revision !== call.routing.revision) return;
    if (call.agentLegCallControlId && payload.call_control_id !== call.agentLegCallControlId) return;
    if (call.status !== 'in-progress') {
      await ivrAgentFailed(call, ivrCallbacks, cause);
      return;
    }
  }

  if (call.routing) {
    if (call.status === 'answering' && payload.call_control_id === call.providerCallControlId && await confirmAnsweredFromEvidence(call)) {
      call = (await CallLog.findById(call._id)) || call;
    }
    const abandoned = call.status !== 'in-progress' && callerAbandoned(call, payload.call_control_id === call.providerCallControlId);
    const final = await CallLog.findOneAndUpdate({ _id: call._id, status: call.status, 'routing.revision': call.routing.revision }, {
      $set: {
        status: call.status === 'in-progress' ? 'completed' : abandoned ? 'missed' : 'canceled', endedAt: new Date(), hangupCause: cause,
        ...(abandoned ? { abandonedAt: new Date() } : {}),
        'routing.stage': 'terminal', 'routing.deadline': null,
        ...(call.answeredAt ? { durationSec: Math.max(0, Math.round((Date.now() - call.answeredAt.getTime()) / 1000)) } : {}),
      },
    }, { new: true });
    clearIvrTimer(String(call._id));
    if (final) emitIvrCall(final);
    await endRetiredPhoneLegs(call);
    if (final && abandoned) await followUpAbandonedCall(final);
    return;
  }

  const ended = new Date();
  const callerLeg =
    !payload?.call_control_id || !call.providerCallControlId || payload.call_control_id === call.providerCallControlId;
  const abandoned = call.status !== "in-progress" && callerAbandoned(call, callerLeg);
  let status: string;
  if (call.status === "in-progress") status = "completed";
  else if (call.status === "ringing") {
    if (!callerLeg) return;
    status = abandoned ? "missed" : "canceled";
  } else if (callerLeg) status = abandoned ? "missed" : "canceled";
  else if (cause === "normal_clearing") status = "completed";
  else if (await returnLegacyCallToRinging(call, cause || "agent-unavailable")) return;
  else status = "missed";

  const update: Record<string, unknown> = { status, endedAt: ended };
  if (cause) update.hangupCause = cause;
  if (abandoned) update.abandonedAt = ended;
  if (call.answeredAt) {
    update.durationSec = Math.max(0, Math.round((ended.getTime() - call.answeredAt.getTime()) / 1000));
  }
  const saved = await CallLog.findOneAndUpdate(
    { _id: call._id, status: call.status },
    { $set: update },
    { new: true }
  );
  if (!saved) {
    if (attempt < 1) await handleCallHangup(payload, attempt + 1);
    return;
  }

  const timer = ringTimers.get(String(call._id));
  if (timer) {
    clearTimeout(timer);
    ringTimers.delete(String(call._id));
  }
  await endRetiredPhoneLegs(saved);

  emitToOrg(saved.orgId, "comm:call:update", { call: saved.toObject() });

  if (status === "missed" && abandoned) {
    await followUpAbandonedCall(saved);
  } else if (status === "missed") {
    await releaseLegacyCaller(saved);
    const claimed = await CallLog.findOneAndUpdate(
      { _id: call._id, textBackSentAt: null },
      { $set: { textBackSentAt: new Date() } },
      { new: true }
    );
    if (claimed) await sendMissedCallTextBack(claimed);
    await notifyMissedCall(saved);
  }
}

/** call.speak.ended — used by the missed-call announcement; hang up after. */
export async function handleSpeakEnded(payload: any) {
  const id = payload?.call_control_id;
  const tag = decodeClientState(payload?.client_state);
  if (String(tag?.kind || '').startsWith('phone-')) {
    if (tag.kind === 'phone-bye' && id) await telnyx.hangupCall(id).catch(() => {});
    return;
  }
  if (tag?.kind === 'voicemail-greeting') {
    if (payload?.status && payload.status !== 'completed') return;
    const missed = id && mongoose.isValidObjectId(String(tag.callLogId))
      ? await CallLog.findOne({ _id: tag.callLogId, providerCallControlId: id, status: { $in: ['missed', 'failed'] } }).select('+recordingCorrelation')
      : null;
    const started = missed ? await startVoicemailRecording(missed) : null;
    if (!started && id) await telnyx.hangupCall(id).catch(() => {});
    return;
  }
  const call = id ? await CallLog.findOne({ providerCallControlId: id }) : null;
  if (call?.routing || String(tag?.kind || '').startsWith('ivr-')) {
    if (call?.status === 'missed') await telnyx.hangupCall(id).catch(() => {});
    else if (call && tag?.kind === 'ivr-hold') await startHoldAudio(call);
    return;
  }
  if (!id) return;
  if (call) {
    if (LIVE_CALL_STATUSES.includes(String(call.status))) return;
    await telnyx.hangupCall(id).catch(() => {});
    return;
  }
  if (tag?.kind === 'agent-leg' || tag?.kind === 'recording-outbound') return;
  const sessionId = String(payload?.call_session_id || '');
  if (sessionId && await CallLog.exists({ providerCallSessionId: sessionId, status: { $in: LIVE_CALL_STATUSES } })) return;
  await telnyx.hangupCall(id).catch(() => {});
}

const BROWSER_CALL_CHECK_WINDOW_MS = 10 * 60 * 1000;

function orgIdValues(orgId: string): unknown[] {
  return mongoose.isValidObjectId(orgId) ? [orgId, new mongoose.Types.ObjectId(orgId)] : [orgId];
}

export async function stopRestrictedBrowserCall(payload: any): Promise<void> {
  const sipConnection = String(process.env.TELNYX_SIP_CONNECTION_ID || "");
  const callControlId = String(payload?.call_control_id || "");
  if (!sipConnection || !callControlId || String(payload?.connection_id || "") !== sipConnection) return;
  const rawTo = String(payload?.to || "").trim();
  if (!rawTo || /^sips?:/i.test(rawTo) || rawTo.includes("@")) return;
  const to = normalizePhone(rawTo);
  if (!normalizeIdentityPhone(to) || await findDealershipLine(to)) return;
  const from = normalizePhone(String(payload?.from || ""));
  const recent = new Date(Date.now() - BROWSER_CALL_CHECK_WINDOW_MS);
  const tag = decodeClientState(payload?.client_state);
  const live = {
    direction: "outbound",
    to,
    status: { $in: ["ringing", "in-progress"] },
    startedAt: { $gte: recent },
    providerCallControlId: { $in: [null, callControlId] },
  };
  let call: any = tag?.kind === "recording-outbound" && mongoose.isValidObjectId(String(tag.callLogId || ""))
    ? await CallLog.findOne({ _id: tag.callLogId, ...live })
    : null;
  let orgId = call?.orgId ? String(call.orgId) : "";
  if (!orgId) {
    const line = await findDealershipLine(from);
    const routing = line ? null : await getInboundRoutingConfig(from).catch(() => null);
    orgId = line?.organizationId || routing?.orgId || resolveCompanyNumberOrg(from) || "";
  }
  if (!orgId) {
    console.warn("[comm] A call from the browser could not be matched to a dealership, so Do Not Contact was not checked again", { callControlId });
    return;
  }
  if (!call) {
    call = await CallLog.findOne({ orgId: { $in: orgIdValues(orgId) }, ...live }).sort({ startedAt: -1 });
  }
  if (call?.callbackPermission) return;
  const decision = await authorizeOutboundCall({
    organizationId: orgId,
    phone: to,
    leadId: call?.leadId,
    customerId: call?.customerId,
    actor: call?.placedBy ? auditActorFromRef(call.placedBy) : { kind: "staff", userId: null, name: null },
    purpose: "call_check_after_dial",
    callLogId: call?._id,
    allowWhenUnconfirmed: true,
  });
  if (decision.allowed) {
    if (decision.callback && call) await CallLog.updateOne({ _id: call._id }, { $set: { callbackPermission: decision.callback } });
    return;
  }
  await telnyx.hangupCall(callControlId).catch((err) => console.error("[comm] Could not stop a call to a Do Not Contact customer", err));
  if (!call) return;
  const stopped = await CallLog.findOneAndUpdate(
    { _id: call._id, status: { $in: ["ringing", "in-progress"] } },
    { $set: { status: "failed", endedAt: new Date(), hangupCause: "do-not-contact" } },
    { new: true },
  );
  if (stopped) emitToOrg(stopped.orgId, "comm:call:update", { call: stopped.toObject() });
}

/* ------------------------------ voice: outbound -------------------------- */
/** Outbound calls originate in the BROWSER via TelnyxRTC (credential
 *  connection), so the frontend reports lifecycle events for logging.
 *  All updates are idempotent by clientCallId. */
export async function logClientCall(opts: {
  orgId: any;
  user: IActorRef;
  clientCallId: string;
  event: "start" | "answered" | "end" | "failed";
  toPhone?: string;
  customerId?: any;
  leadId?: any;
  hangupCause?: string;
  sipCode?: unknown;
  localHangup?: boolean;
  talkMs?: unknown;
}) {
  if (opts.event === "start") {
    const already = await CallLog.findOne({ clientCallId: opts.clientCallId, orgId: opts.orgId });
    if (already) return already;
    const to = normalizePhone(opts.toPhone || "");
    let customerId = opts.customerId ?? null;
    let customerName: string | undefined;
    let leadId = opts.leadId ?? null;
    if (!customerId) {
      const c = await findCustomerByPhone(opts.orgId, to);
      if (c) {
        customerId = c._id;
        customerName = customerDisplayName(c);
      }
    }
    if (!leadId) {
      const lifecycle = (await getLeadIntakeMode(String(opts.orgId)).catch(() => "paused")) !== "off";
      const lead = lifecycle
        ? await (await lifecycleIntake()).findOpenLeadForContact(String(opts.orgId), { phone: to }).catch(() => null)
        : await findLeadByPhone(opts.orgId, to);
      if (lead) leadId = lead._id;
    }
    const callLogId = new mongoose.Types.ObjectId();
    const decision = await authorizeOutboundCall({
      organizationId: opts.orgId,
      phone: to,
      leadId,
      customerId,
      actor: auditActorFromRef(opts.user),
      purpose: "manual_call",
      callLogId,
      newCall: true,
    });
    if (!decision.allowed) throw new ApiError(decision.status === "restricted" ? 403 : 503, decision.message);
    const conversation = await getOrCreateConversation({
      orgId: opts.orgId,
      phone: to,
      customerId,
      customerName,
      leadId,
    });
    const caller = await resolveOutboundNumber({
      organizationId: opts.orgId,
      channel: "calls",
      contactedNumber: conversation.lastInboundNumber || (await lastInboundNumberFor(opts.orgId, to)),
      leadId,
    }).catch(() => null);
    let locationCode = caller?.location ? await resolveCallLocationCode(opts.orgId, caller.location) : null;
    let locationSource: "line" | "lead" | undefined = locationCode ? "line" : undefined;
    if (!locationCode && leadId && mongoose.isValidObjectId(String(leadId))) {
      const leadStore: any = await mongoose.model("Lead").findOne({ _id: leadId, organizationId: opts.orgId }).select("location").lean().catch(() => null);
      locationCode = leadStore?.location ? await resolveCallLocationCode(opts.orgId, leadStore.location) : null;
      if (locationCode) locationSource = "lead";
    }
    const call = await CallLog.findOneAndUpdate(
      { clientCallId: opts.clientCallId },
      {
        $setOnInsert: {
          _id: callLogId,
          orgId: opts.orgId,
          customerId,
          leadId,
          conversationId: conversation._id,
          direction: "outbound",
          from: caller?.number || telnyx.COMPANY_NUMBER,
          to,
          status: "ringing",
          placedBy: opts.user,
          ...(caller?.label ? { lineLabel: caller.label } : {}),
          ...(locationCode ? { locationCode, locationSource } : {}),
          ...(decision.callback ? { callbackPermission: decision.callback } : {}),
          startedAt: new Date(),
          customerName,
          clientCallId: opts.clientCallId,
        },
      },
      { new: true, upsert: true }
    );
    emitToOrg(opts.orgId, "comm:call:update", { call: call.toObject() });
    if (call.leadId) await touchLeadActivity(call.leadId, opts.orgId, call.startedAt);
    return call;
  }

  const call = await CallLog.findOne({ clientCallId: opts.clientCallId, orgId: opts.orgId });
  if (!call) return null;

  if (opts.event === "answered") {
    const live = await markOutboundAnswered({ _id: call._id });
    if (!live) return call;
    emitToOrg(opts.orgId, "comm:call:update", { call: live.toObject() });
    return live;
  }
  if (opts.event === "end" || opts.event === "failed") {
    const closed = await closeOutboundCall(call._id, {
      source: "browser",
      cause: opts.hangupCause,
      sipCode: opts.sipCode,
      localHangup: opts.localHangup === true,
      talkMs: opts.event === "end" ? opts.talkMs : undefined,
      failed: opts.event === "failed",
    });
    return closed || (await CallLog.findById(call._id)) || call;
  }
  return call;
}

export async function listActiveCalls(orgId: unknown) {
  const calls: any[] = await CallLog.find({
    orgId: { $in: attentionOrgIds(String(orgId)) },
    leadId: { $ne: null },
    status: { $in: LIVE_CALL_STATUSES },
    createdAt: { $gte: liveCallCutoff() },
  })
    .select("leadId status direction from to lineLabel startedAt answeredAt createdAt")
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  return calls.map((call) => ({
    callId: String(call._id),
    leadId: String(call.leadId),
    status: call.status,
    direction: call.direction,
    number: dealershipNumberOf(call),
    customerNumber: customerNumberOf(call),
    lineLabel: call.lineLabel || null,
    since: call.answeredAt || call.startedAt || call.createdAt,
  }));
}

/* ----------------------------- WebRTC tokens ---------------------------- */

function parseTabKey(raw: unknown): { browserId: string; slot: number } | null {
  const match = /^([a-z0-9]{12,40}):(\d{1,2})$/.exec(typeof raw === "string" ? raw : "");
  if (!match) return null;
  const slot = Number(match[2]);
  return slot < TAB_SLOT_LIMIT ? { browserId: match[1], slot } : null;
}

export function normalizeTabKey(raw: unknown): string | null {
  const tab = parseTabKey(raw);
  return tab ? `${tab.browserId}:${tab.slot}` : null;
}

async function retireTabCredential(row: any, filter: Record<string, unknown> = {}): Promise<boolean> {
  const gone: any = await TelephonyTabCredential.findOneAndDelete({ _id: row._id, ...filter }).lean();
  if (!gone) return false;
  try {
    await telnyx.deleteTelephonyCredential(gone.credentialId);
    return true;
  } catch (error: any) {
    console.error("[comm] Could not remove an unused phone line", { id: String(gone._id), error: String(error?.message || error).slice(0, 200) });
    await TelephonyTabCredential.create(gone).catch(() => undefined);
    return false;
  }
}

async function browserCredentialFor(user: IActorRef, rawTabKey: unknown) {
  const tab = parseTabKey(rawTabKey);
  if (tab) return TelephonyTabCredential.findOne({ userId: String(user.userId), browserId: tab.browserId, slot: tab.slot }).lean();
  return TelephonyCredential.findOne({ userId: user.userId }).lean();
}

async function tabCredentialFor(user: IActorRef, tab: { browserId: string; slot: number }): Promise<{ line: any; created: boolean }> {
  const key = { userId: String(user.userId), browserId: tab.browserId, slot: tab.slot };
  const found = await TelephonyTabCredential.findOneAndUpdate(key, { $set: { lastTokenAt: new Date() } }, { new: true });
  if (found) return { line: found, created: false };
  const lines: any[] = await TelephonyTabCredential.find({ userId: key.userId }).sort({ lastTokenAt: -1 }).select("_id credentialId lastTokenAt").lean();
  for (const old of lines.slice(TAB_LINE_LIMIT - 1)) await retireTabCredential(old, { lastTokenAt: old.lastTokenAt });
  const credential = await telnyx.createTelephonyCredential(`suprah-tab-${key.userId.slice(-8)}-${tab.browserId.slice(0, 8)}-${tab.slot}`);
  try {
    return { line: await TelephonyTabCredential.create({ ...key, credentialId: credential.id, sipUsername: credential.sip_username, lastTokenAt: new Date() }), created: true };
  } catch (error: any) {
    await telnyx.deleteTelephonyCredential(credential.id).catch(() => undefined);
    if (error?.code !== 11000) throw error;
    const winner = await TelephonyTabCredential.findOneAndUpdate(key, { $set: { lastTokenAt: new Date() } }, { new: true });
    if (!winner) throw error;
    return { line: winner, created: false };
  }
}

export async function cleanupIdleTabCredentials(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TAB_CREDENTIAL_IDLE_MS);
  const skipped: unknown[] = [];
  let removed = 0;
  for (let batch = 0; batch < TAB_CLEANUP_BATCHES; batch += 1) {
    const idle: any[] = await TelephonyTabCredential.find({ lastTokenAt: { $lt: cutoff }, _id: { $nin: skipped } })
      .sort({ lastTokenAt: 1 }).limit(100).select("_id credentialId").lean();
    if (!idle.length) break;
    for (const row of idle) {
      if (await retireTabCredential(row, { lastTokenAt: { $lt: cutoff } })) removed += 1;
      else skipped.push(row._id);
    }
  }
  return removed;
}

let tabCredentialCleanupTimer: NodeJS.Timeout | undefined;

export function initTabCredentialCleanup(): void {
  if (tabCredentialCleanupTimer) return;
  const run = () => {
    void cleanupIdleTabCredentials().catch((error) => console.error("[comm] Phone line cleanup failed", error));
  };
  tabCredentialCleanupTimer = setInterval(run, TAB_CREDENTIAL_CLEANUP_MS);
  tabCredentialCleanupTimer.unref();
  setTimeout(run, 60_000).unref();
}

export async function getRtcToken(user: IActorRef, rawTabKey?: unknown) {
  const account = user.userId ? await User.findById(user.userId).select('organizationId').lean() : null;
  const { suppressExternalSideEffects, DEMO_SIDE_EFFECT_MESSAGE } = await import('./demoWorkspace.service');
  if (account && (await suppressExternalSideEffects((account as any).organizationId))) {
    throw new ApiError(403, DEMO_SIDE_EFFECT_MESSAGE);
  }
  const startedAt = Date.now();
  const logToken = (line: string, created: boolean) => console.info(
    `[rtc-token] user=${String(user.userId).slice(-6)} line=${line} created=${created ? "yes" : "no"} ms=${Date.now() - startedAt}`
  );
  const tab = parseTabKey(rawTabKey);
  if (tab) {
    try {
      const { line, created } = await tabCredentialFor(user, tab);
      try {
        const token = await telnyx.createRtcLoginToken(line.credentialId);
        logToken("tab", created);
        return { token, sipUsername: line.sipUsername, callerNumber: telnyx.COMPANY_NUMBER, tabKey: `${tab.browserId}:${tab.slot}` };
      } catch (error) {
        if (!isRequestTimeout(error)) await retireTabCredential(line).catch(() => false);
        throw error;
      }
    } catch (error: any) {
      console.error("[comm] Tab phone line unavailable; using the shared line", { error: String(error?.message || error).slice(0, 200) });
    }
  }
  let cred = await TelephonyCredential.findOne({ userId: user.userId });
  const createdShared = !cred;
  if (!cred) {
    const created = await telnyx.createTelephonyCredential(
      `suprah-${user.email || user.userId}`
    );
    cred = await TelephonyCredential.findOneAndUpdate(
      { userId: user.userId },
      { $set: { credentialId: created.id, sipUsername: created.sip_username } },
      { new: true, upsert: true }
    );
  }
  const token = await telnyx.createRtcLoginToken(cred!.credentialId);
  logToken("shared", createdShared);
  return { token, sipUsername: cred!.sipUsername, callerNumber: telnyx.COMPANY_NUMBER, tabKey: null };
}

/* ------------------------- thread lookup (leads UI) ---------------------- */

export async function getThreadByPhone(orgId: any, phone: string, leadId?: string) {
  const customerPhone = normalizePhone(phone);
  const query: any = { orgId };
  if (leadId) query.$or = [{ customerPhone }, { leadId }];
  else query.customerPhone = customerPhone;

  const conversation: any = await Conversation.findOne(query)
    .sort({ lastMessageAt: -1 })
    .lean();
  if (!conversation) return { conversation: null, messages: [] };

  const messages = await CommunicationMessage.find({ conversationId: conversation._id })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const withFailureInfo = messages.map((message: any) => {
    if (message.status !== "failed" || !message.errorDetail) return message;
    const failure = describeSmsFailure(message.errorDetail);
    if (!failure) return message;
    return {
      ...message,
      errorDetail: readableSmsErrorDetail(message.errorDetail),
      smsFailureMessage: failure.friendlyMessage,
      smsFailureCategory: failure.category,
    };
  });
  const annotated = leadId
    ? await annotateInquiryScope(orgId, phone, leadId, withFailureInfo)
    : withFailureInfo;
  return { conversation, messages: annotated.reverse() };
}

export async function annotateInquiryScope<T extends { leadId?: any; body?: string }>(
  orgId: any,
  phone: string,
  leadId: string,
  messages: T[],
): Promise<T[]> {
  if (!messages.length) return messages;
  try {
    const LeadModel = mongoose.model("Lead");
    const viewedLead: any = await LeadModel.findOne({ _id: leadId, organizationId: orgId })
      .select("_id phone vehicle createdAt updatedAt")
      .lean();
    if (!viewedLead) return messages;
    const siblings = (await loadPhoneLeads(orgId, viewedLead.phone || phone))
      .filter((sibling: any) => String(sibling._id) !== String(viewedLead._id));
    if (!siblings.length) return messages;
    return messages.map((message) => {
      const scope = classifyInquiryScope({ leadId: message.leadId, body: message.body }, viewedLead, siblings);
      return scope ? { ...message, ...scope } : message;
    });
  } catch (err) {
    console.error("[comm] annotateInquiryScope failed:", err);
    return messages;
  }
}

/** CustomerRecord-shaped lookup for the calls workspace info panel. */
export async function lookupCallerRecord(orgId: any, phone: string) {
  const normalized = normalizePhone(phone);
  const [customer, lead, previousCalls]: [any, any, any[]] = await Promise.all([
    findCustomerByPhone(orgId, normalized),
    findLeadByPhone(orgId, normalized),
    CallLog.find({
      orgId,
      $or: [{ from: normalized }, { to: normalized }],
      status: { $in: ["completed", "missed"] },
    })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
  ]);

  if (!customer && !lead) return null;
  const source: any = customer || lead;
  return {
    id: String(source._id),
    name:
      customerDisplayName(customer) ||
      `${source.firstName || ""} ${source.lastName || ""}`.trim() ||
      normalized,
    email: source.email || undefined,
    phone: normalized,
    accountStatus: customer ? "active" : "new",
    previousCalls: previousCalls.map((c: any) => ({
      date: c.createdAt,
      duration: c.durationSec || 0,
      notes: c.status === "missed" ? "Missed call" : undefined,
    })),
    leadId: lead ? String(lead._id) : undefined,
    isLead: !customer && !!lead,
  };
}

/* --------------------------------- utils -------------------------------- */

function decodeClientState(cs?: string): any {
  if (!cs) return null;
  try {
    return JSON.parse(Buffer.from(cs, "base64").toString("utf8"));
  } catch {
    return null;
  }
}
import { findUniqueCustomerByPhone } from './customerIdentity.service';
import { normalizeIdentityPhone } from '../utils/contactIdentity';
