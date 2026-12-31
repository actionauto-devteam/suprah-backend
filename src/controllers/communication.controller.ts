import { Request, Response } from "express";
import { isValidObjectId } from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { ApiError } from "../utils/ApiError";
import {
  Conversation,
  CommunicationMessage,
  CallLog,
} from "../models/communication.model";
import * as comm from "../services/communication.service";
import { getLeadIntakeMode } from "../services/leadIntakeControl.service";
import { assertLeadOpenForManualSend } from "../utils/closedLeadGuard";
import * as telnyx from "../services/telnyx.service";
import Lead from "../models/lead.model";
import Appointment from "../models/Appointment.model";
import WebChatMessage from "../models/WebChatMessage.model";
import MailConversation from "../models/MailConversation.model";
import { describeSmsFailure } from "../utils/smsFailure";
import { readableSmsErrorDetail } from "../utils/telnyxDeliveryErrors";
import { recordHumanTakeover } from "../utils/aiAutoPause";
import { manualSmsPhoneProblem } from "../utils/manualSmsPhone";
import { resolveSmsDestination } from "../utils/smsDestination";
import {
  COMPOSER_MESSAGES,
  SEND_UNCERTAIN_CODE,
  beginComposerSend,
  composerRequestHash,
  finishComposerSend,
  normalizeClientRequestId,
  type ComposerSendStart,
} from "../services/leadComposer.service";
import MailMessage from "../models/MailMessage.model";
import EmailCampaignRecipient from "../models/EmailCampaignRecipient.model";
import EmailCampaign from "../models/EmailCampaign.model";
import PriceDropEmailLog from "../models/PriceDropEmailLog.model";
import { emitToOrg } from "../utils/socketEmitter";
import { canReceiveIvrCall } from '../services/ivr.service';
import { areBackgroundJobsDisabled } from '../config/backgroundJobs';
import * as recording from '../services/callRecording.service';
import { recordingPrincipal } from '../services/callRecordingAccess.service';
import { attentionOrgIds } from '../services/aiHumanAttention.service';
import { loadPhoneLeads, classifyInquiryScope } from '../services/vehicleInquiryContext.service';
import { leadHandlingTimeline, recordLeadHandling } from '../services/leadHandling.service';
import { openMessageMedia, type OutgoingTextFile } from '../services/textMedia.service';
import { claimUnassignedLeadSafely } from '../services/leadAutoAssign.service';
import { recordContactAttempt } from '../services/contactAttempt.service';

function assignmentOf(lead: any) {
  return lead
    ? {
        leadId: String(lead._id),
        assignedTo: lead.assignedTo ? String(lead.assignedTo) : null,
        assignedAt: lead.assignedAt || null,
        onlineRep: lead.onlineRep ? String(lead.onlineRep) : null,
      }
    : null;
}

const isBulkSend = (value: unknown) => value === true || value === "true";

/** crmAuth() attaches req.user or req.crmUser plus req.orgId (same pattern
 *  as lead.controller). */
export function actor(req: Request) {
  const u: any = (req as any).user || (req as any).crmUser || {};
  const fromParts = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
  const name =
    (typeof u.name === "string" && u.name.trim()) ||
    (typeof u.fullName === "string" && u.fullName.trim()) ||
    fromParts ||
    (typeof u.email === "string" && u.email.trim()) ||
    "Team member";
  return {
    userId: u._id || u.id || u.userId,
    name,
    email: u.email,
  };
}
const orgOf = (req: Request) => (req as any).orgId;
const LEGACY_RINGING_RECOVERY_MS = 2 * 60 * 1000;

export const SMS_OPTED_OUT_MESSAGE =
  "This customer replied STOP, so texting is turned off. Texting turns back on only after they reply START.";

async function assertManualSmsAllowed(orgId: any, phone: string, leadId?: unknown) {
  if (leadId) {
    const leadInOrg = isValidObjectId(leadId)
      ? await Lead.exists({ _id: leadId, organizationId: orgId })
      : null;
    if (!leadInOrg) throw new ApiError(404, "Lead not found");
  }
  if (await comm.isSmsOptedOut(orgId, phone)) {
    throw new ApiError(403, SMS_OPTED_OUT_MESSAGE, [{ code: "SMS_OPTED_OUT" }]);
  }
}

/* ------------------------------ conversations --------------------------- */

export const listConversations = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || "20"), 10)));

  const [items, total] = await Promise.all([
    Conversation.find({ orgId })
      .sort({ lastMessageAt: -1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Conversation.countDocuments({ orgId }),
  ]);

  res.json(new ApiResponse(200, { items, total, page, limit }, "Conversations"));
});

export const getConversationMessages = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { id } = req.params;
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "50"), 10)));
  const before = req.query.before ? new Date(String(req.query.before)) : null;

  const conversation = await Conversation.findOne({ _id: id, orgId }).lean();
  if (!conversation) throw new ApiError(404, "Conversation not found");

  const query: any = { conversationId: id, orgId };
  if (before && !isNaN(before.getTime())) query.createdAt = { $lt: before };

  const messages = await CommunicationMessage.find(query)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  res.json(
    new ApiResponse(
      200,
      { conversation, messages: messages.reverse(), hasMore: messages.length === limit },
      "Messages"
    )
  );
});

/** Reply inside an existing conversation. */
export const replyToConversation = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { id } = req.params;
  const { body } = req.body || {};

  const conversation = await Conversation.findOne({ _id: id, orgId });
  if (!conversation) throw new ApiError(404, "Conversation not found");
  await assertManualSmsAllowed(orgId, conversation.customerPhone);

  const result = await comm.sendSmsFromUser({
    orgId,
    user: actor(req),
    toPhone: conversation.customerPhone,
    body,
    customerId: conversation.customerId,
    customerName: conversation.customerName,
    leadId: (conversation as any).leadId,
    destinationPolicy: "manual",
  });

  await recordHumanTakeover({
    kind: "sms",
    organizationId: orgId,
    conversationId: conversation._id,
    leadId: (conversation as any).leadId,
  });

  const assignedLead = (conversation as any).leadId
    ? await claimUnassignedLeadSafely({ orgId, leadId: (conversation as any).leadId, sender: actor(req), channel: "sms", ipAddress: req.ip })
    : null;

  res.status(201).json(new ApiResponse(201, { message: result.message, assignment: assignmentOf(assignedLead) }, "Message sent"));
});

export const pauseSmsAi = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { leadId } = req.params;
  const staff = actor(req);
  if (!staff.userId) throw new ApiError(401, 'Please authenticate');

  const conversation = await Conversation.findOneAndUpdate(
    { orgId: { $in: attentionOrgIds(String(orgId)) }, leadId },
    {
      $set: { aiPausedAt: new Date(), aiPausedBy: { userId: staff.userId, name: staff.name } },
      $unset: { aiAutoPausedUntil: "" },
      $inc: { aiResponseVersion: 1 },
    },
    { new: true },
  );
  if (!conversation) throw new ApiError(404, "No SMS conversation found for this lead");
  await recordLeadHandling({ organizationId: orgId, leadId, action: "took_over", channel: "sms", actor: staff });

  emitToOrg(String(orgId), "comm:ai_paused", {
    conversationId: String(conversation._id),
    leadId: String(leadId),
    paused: true,
    pausedBy: staff.name,
  });
  res.json(new ApiResponse(200, { paused: true }, "AI agent paused for this conversation"));
});

export const resumeSmsAi = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { leadId } = req.params;
  const staff = actor(req);
  if (!staff.userId) throw new ApiError(401, 'Please authenticate');

  const conversation = await Conversation.findOneAndUpdate(
    { orgId: { $in: attentionOrgIds(String(orgId)) }, leadId },
    { $unset: { aiPausedAt: "", aiPausedBy: "", aiAutoPausedUntil: "", aiHumanAttention: "", aiAttentionPendingIds: "" },
      $inc: { aiResponseVersion: 1 } },
    { new: true },
  );
  if (!conversation) throw new ApiError(404, "No SMS conversation found for this lead");
  await recordLeadHandling({ organizationId: orgId, leadId, action: "resumed", channel: "sms", actor: staff });

  emitToOrg(String(orgId), "comm:ai_paused", {
    conversationId: String(conversation._id),
    leadId: String(leadId),
    paused: false,
  });
  res.json(new ApiResponse(200, { paused: false }, "AI agent resumed for this conversation"));
});

async function leadUsesPhone(orgId: any, leadId: unknown, toPhone: unknown): Promise<boolean> {
  if (!leadId || !isValidObjectId(leadId)) return false;
  try {
    const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId }).select("phone").lean();
    const leadPhone = resolveSmsDestination(lead?.phone, "manual");
    const target = resolveSmsDestination(toPhone, "manual");
    return leadPhone.ok && target.ok && leadPhone.e164 === target.e164;
  } catch {
    return false;
  }
}

/** Start (or continue) a thread by phone/customer/lead — used by the leads
 *  page SMS Reply and the customer profile. */
async function startComposerSms(
  rawRequestId: unknown,
  userId: unknown,
  orgId: any,
  leadId: unknown,
  toPhone: unknown,
  body: unknown,
) {
  if (rawRequestId === undefined || rawRequestId === "") return null;
  const clientRequestId = normalizeClientRequestId(rawRequestId);
  if (!clientRequestId) throw new ApiError(400, "This send request is not valid. Refresh and try again.");
  if (!leadId) throw new ApiError(400, "Choose a lead before sending.");
  const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId }).select("phone").lean();
  const leadPhone = resolveSmsDestination(lead?.phone, "manual");
  const target = resolveSmsDestination(toPhone, "manual");
  if (!leadPhone.ok || !target.ok || leadPhone.e164 !== target.e164) {
    throw new ApiError(409, COMPOSER_MESSAGES.phoneChanged, [{ code: "RECIPIENT_CHANGED" }]);
  }
  return beginComposerSend({
    organizationId: orgId,
    leadId,
    channel: "sms",
    clientRequestId,
    requestHash: composerRequestHash(["sms", String(leadId), target.e164, String(body || "").trim()]),
    userId,
  });
}

async function sendComposerSms(
  claim: ComposerSendStart | null,
  send: () => ReturnType<typeof comm.sendSmsFromUser>,
) {
  if (claim?.kind !== "proceed") return send();
  try {
    const result = await send();
    await finishComposerSend(claim.claimId, {
      state: "sent",
      result: { messageId: String(result.message._id), conversationId: String(result.conversation._id) },
    });
    return result;
  } catch (err) {
    const uncertain = err instanceof comm.SmsDeliveryUncertainError;
    await finishComposerSend(claim.claimId, { state: uncertain ? "uncertain" : "failed", error: err });
    if (uncertain) {
      throw new ApiError(409, COMPOSER_MESSAGES.uncertain, [
        { code: SEND_UNCERTAIN_CODE, messageId: (err as comm.SmsDeliveryUncertainError).messageId },
      ]);
    }
    throw err;
  }
}

async function duplicateComposerSms(orgId: any, result: Record<string, unknown>) {
  const original: any = result.messageId ? await CommunicationMessage.findById(result.messageId).lean() : null;
  const message = original && String(original.orgId) === String(orgId) ? original : null;
  return new ApiResponse(200, { message, conversationId: result.conversationId || null, duplicate: true }, "Message already sent");
}

export type ManualLeadSmsOutcome =
  | { duplicate: true; response: Awaited<ReturnType<typeof duplicateComposerSms>> }
  | { duplicate: false; message: any; conversation: any; assignedLead: any | null };

export async function sendManualLeadSms(input: {
  orgId: any;
  user: ReturnType<typeof actor>;
  toPhone: any;
  body: any;
  customerId?: any;
  customerName?: any;
  leadId?: any;
  clientRequestId?: unknown;
  origin?: "chrome_extension";
  files?: OutgoingTextFile[];
  autoAssign?: boolean;
  ipAddress?: string;
}): Promise<ManualLeadSmsOutcome> {
  const { orgId, user, toPhone, body, customerId, customerName, leadId } = input;
  if (!toPhone) throw new ApiError(400, "toPhone is required");
  const phoneProblem = manualSmsPhoneProblem(toPhone);
  if (phoneProblem) throw new ApiError(400, phoneProblem);
  await assertLeadOpenForManualSend(orgId, leadId);
  await assertManualSmsAllowed(orgId, toPhone, leadId);
  const fileKey = (input.files || []).map((file) => `${file.originalname}:${file.size}`).join("|");
  const claim = await startComposerSms(input.clientRequestId, user.userId, orgId, leadId, toPhone, fileKey ? `${body || ""}|${fileKey}` : body);
  if (claim?.kind === "duplicate") {
    return { duplicate: true, response: await duplicateComposerSms(orgId, claim.result) };
  }

  const result = await sendComposerSms(claim, () => comm.sendSmsFromUser({
    orgId,
    user,
    toPhone,
    body,
    customerId,
    customerName,
    leadId,
    destinationPolicy: "manual",
    uncertainOnTransportError: Boolean(claim),
    ...(input.files?.length ? { files: input.files } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
  }));
  const textedLead = Boolean(leadId) && (claim?.kind === "proceed" || await leadUsesPhone(orgId, leadId, toPhone));
  if (textedLead) await recordContactAttempt({ orgId, leadId, userId: user.userId });
  const textedThatLead = textedLead && input.autoAssign !== false;
  const assignedLead = textedThatLead
    ? await claimUnassignedLeadSafely({ orgId, leadId, sender: user, channel: "sms", ipAddress: input.ipAddress })
    : null;
  return { duplicate: false, message: result.message, conversation: result.conversation, assignedLead };
}

export const sendMessage = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { toPhone, body, customerId, customerName, leadId } = req.body || {};
  const outcome = await sendManualLeadSms({
    orgId,
    user: actor(req),
    toPhone,
    body,
    customerId,
    customerName,
    leadId,
    clientRequestId: req.body?.clientRequestId,
    files: ((req as any).files || []) as OutgoingTextFile[],
    autoAssign: !isBulkSend(req.body?.bulk),
    ipAddress: req.ip,
  });
  if (outcome.duplicate) {
    res.status(200).json(outcome.response);
    return;
  }

  await recordHumanTakeover({
    kind: "sms",
    organizationId: orgId,
    conversationId: outcome.conversation._id,
    leadId: (outcome.conversation as any).leadId || leadId,
  });

  res
    .status(201)
    .json(
      new ApiResponse(
        201,
        { message: outcome.message, conversationId: outcome.conversation._id, assignment: assignmentOf(outcome.assignedLead) },
        "Message sent"
      )
    );
});

export const getMessageMedia = asyncHandler(async (req: Request, res: Response) => {
  const opened = await openMessageMedia(String(orgOf(req)), String(req.params.id), Number(req.params.index));
  if (!opened) throw new ApiError(404, "This file is no longer available");
  res.setHeader("Content-Type", opened.contentType);
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(opened.name)}"`);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  opened.stream.pipe(res);
});

/** Everything for one customer's profile widget: thread + calls, shared org-wide. */
export const getCustomerThread = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { customerId } = req.params;
  const phone = req.query.phone ? comm.normalizePhone(String(req.query.phone)) : null;
  const leadId = req.query.leadId ? String(req.query.leadId) : null;

  const convQuery: any = { orgId, $or: [{ customerId }] };
  if (phone) convQuery.$or.push({ customerPhone: phone });
  if (leadId) convQuery.$or.push({ leadId });

  const conversation = await Conversation.findOne(convQuery).sort({ lastMessageAt: -1 });

  const [messages, calls] = await Promise.all([
    conversation
      ? CommunicationMessage.find({ conversationId: conversation._id })
          .sort({ createdAt: -1 })
          .limit(50)
          .lean()
          .then((m) => m.reverse())
      : Promise.resolve([]),
    CallLog.find({
      orgId,
      $or: [
        { customerId },
        ...(phone ? [{ from: phone }, { to: phone }] : []),
        ...(leadId ? [{ leadId }] : []),
      ],
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
  ]);

  res.json(new ApiResponse(200, { conversation, messages, calls }, "Customer thread"));
});

type TimelineChannel = "sms" | "call" | "email" | "webchat" | "appointment" | "note" | "campaign_email" | "price_drop";

export interface TimelineItem {
  id: string;
  channel: TimelineChannel;
  direction?: "inbound" | "outbound" | "system";
  title: string;
  body?: string;
  status?: string;
  actor?: string;
  occurredAt: Date;
  metadata?: Record<string, unknown>;
}

export interface LeadTimelineResult {
  items: TimelineItem[];
  nextCursor: string | null;
  hasMore: boolean;
  unavailableSources: string[];
}

/** Aggregates SMS/calls/webchat/email/appointments/notes/status-history for a
 *  lead into one normalized, time-sorted, cursor-paginated timeline. Shared
 *  by the `getLeadTimeline` HTTP handler and the AI conversation-summary
 *  generator (leadAiSummary.service.ts) so both read the exact same source. */
export async function buildLeadTimeline(
  orgId: string,
  leadId: string,
  opts: { limit?: number; before?: string } = {},
): Promise<LeadTimelineResult> {
  const limit = Math.min(100, Math.max(1, opts.limit || 30));
  let cursor: { occurredAt: Date; id: string } | null = null;
  if (opts.before) {
    try {
      const parsed = JSON.parse(Buffer.from(String(opts.before), "base64url").toString("utf8"));
      const occurredAt = new Date(parsed.occurredAt);
      if (!isNaN(occurredAt.getTime()) && typeof parsed.id === "string") cursor = { occurredAt, id: parsed.id };
    } catch {
      const occurredAt = new Date(String(opts.before));
      if (!isNaN(occurredAt.getTime())) cursor = { occurredAt, id: "" };
    }
  }
  const beforeDate = cursor?.occurredAt || null;

  const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId })
    .select("firstName lastName email phone vehicle channel source subject body parsedContent comments notes statusHistory assignmentHistory splitHistory createdAt updatedAt")
    .lean();
  if (!lead) throw new ApiError(404, "Lead not found");
  const handling = await leadHandlingTimeline(orgId, lead).catch(() => null);

  const phone = lead.phone ? comm.normalizePhone(String(lead.phone)) : null;
  const conversationQuery: any = { orgId, $or: [{ leadId }] };
  if (phone) conversationQuery.$or.push({ customerPhone: phone });
  const conversations = await Conversation.find(conversationQuery).select("_id").lean();
  const conversationIds = conversations.map((item: any) => item._id);
  const timeFilter = beforeDate ? { $lte: beforeDate } : undefined;
  const sourceLimit = Math.min(250, limit * 3);
  const unavailableSources: string[] = [];

  const safe = async <T>(name: string, load: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load();
    } catch {
      unavailableSources.push(name);
      return fallback;
    }
  };

  const messageOr: any[] = [{ leadId }];
  if (conversationIds.length) messageOr.push({ conversationId: { $in: conversationIds } });
  const callOr: any[] = [{ leadId }];
  if (phone) callOr.push({ from: phone }, { to: phone });

  const [loadedMessages, loadedCalls, webchat, appointments, mailConversations, campaignRecipients, priceDropLogs] = await Promise.all([
    safe("sms", () => CommunicationMessage.find({
      orgId,
      $or: messageOr,
      ...(timeFilter ? { createdAt: timeFilter } : {}),
    }).sort({ createdAt: -1, _id: -1 }).limit(sourceLimit).lean(), []),
    safe("call", () => CallLog.find({
      orgId,
      $or: callOr,
      ...(timeFilter ? { createdAt: timeFilter } : {}),
    }).sort({ createdAt: -1, _id: -1 }).limit(sourceLimit).lean(), []),
    safe("webchat", () => WebChatMessage.find({
      organizationId: orgId,
      leadId,
      aiDispatchPending: { $ne: true },
      ...(timeFilter ? { createdAt: timeFilter } : {}),
    }).sort({ createdAt: -1, _id: -1 }).limit(sourceLimit).lean(), []),
    safe("appointment", () => Appointment.find({
      organizationId: orgId,
      leadId,
    }).sort({ updatedAt: -1, _id: -1 }).limit(sourceLimit).lean(), []),
    lead.email
      ? safe("email", () => MailConversation.find({
          organizationId: orgId,
          "participants.email": String(lead.email).toLowerCase(),
        }).select("_id").lean(), [])
      : Promise.resolve([]),
    safe("campaign_email", () => EmailCampaignRecipient.find({
      organizationId: orgId,
      leadId,
      status: { $in: ["sent", "failed", "uncertain"] },
      ...(timeFilter ? { updatedAt: timeFilter } : {}),
    }).sort({ updatedAt: -1, _id: -1 }).limit(sourceLimit).lean(), []),
    safe("price_drop", () => PriceDropEmailLog.find({
      organizationId: orgId,
      leadId,
      status: { $in: ["sent", "failed"] },
      ...(timeFilter ? { updatedAt: timeFilter } : {}),
    }).sort({ updatedAt: -1, _id: -1 }).limit(sourceLimit).lean(), []),
  ]);

  const ownedOnly = (await getLeadIntakeMode(orgId).catch(() => "off")) !== "off";
  const ownedBy = (entry: any) => !ownedOnly || String(entry?.leadId || "") === String(leadId);
  const messages = (loadedMessages as any[]).filter(ownedBy);
  const calls = (loadedCalls as any[]).filter(ownedBy);

  const campaignIds = Array.from(new Set((campaignRecipients as any[]).map((r) => String(r.campaignId))));
  const campaignsById = new Map<string, any>();
  if (campaignIds.length) {
    const campaigns = await safe("campaign_email", () => EmailCampaign.find({
      _id: { $in: campaignIds },
      organizationId: orgId,
    }).select("name subject createdByName").lean(), []);
    for (const campaign of campaigns as any[]) campaignsById.set(String(campaign._id), campaign);
  }

  const mailConversationIds = (mailConversations as any[]).map((item) => item._id);
  const emails: any[] = mailConversationIds.length
    ? await safe("email", () => MailMessage.find({
        organizationId: orgId,
        conversationId: { $in: mailConversationIds },
        ...(timeFilter ? { sentAt: timeFilter } : {}),
      }).sort({ sentAt: -1, _id: -1 }).limit(sourceLimit).lean(), [])
    : [];

  let siblingLeads: any[] = [];
  if (phone && ((messages as any[]).length || (calls as any[]).length)) {
    try {
      siblingLeads = (await loadPhoneLeads(orgId, lead.phone)).filter((sibling: any) => String(sibling._id) !== String(leadId));
    } catch {
      siblingLeads = [];
    }
  }
  const scopeOf = (entry: { leadId?: any; body?: string }) =>
    siblingLeads.length ? classifyInquiryScope(entry, { ...lead, _id: leadId }, siblingLeads) : null;

  const items: TimelineItem[] = [];

  for (const message of messages as any[]) {
    const failure = message.status === "failed" && message.errorDetail ? describeSmsFailure(message.errorDetail) : null;
    const scope = scopeOf({ leadId: message.leadId, body: message.body });
    const failureMetadata = message.errorDetail
      ? {
          error: readableSmsErrorDetail(message.errorDetail),
          smsFailureMessage: failure?.friendlyMessage,
          smsFailureCategory: failure?.category,
        }
      : undefined;
    items.push({
      id: `sms:${message._id}`,
      channel: "sms",
      direction: message.direction,
      title: message.direction === "inbound" ? "Text received" : "Text sent",
      body: message.body,
      status: message.status,
      actor: message.direction === "inbound" ? `${lead.firstName} ${lead.lastName || ""}`.trim() : message.sentBy?.name || "Team member",
      occurredAt: message.createdAt,
      metadata: failureMetadata || scope ? { ...(failureMetadata || {}), ...(scope || {}) } : undefined,
    });
  }

  for (const call of calls as any[]) {
    const actor = call.direction === "inbound" ? `${lead.firstName} ${lead.lastName || ""}`.trim() : call.placedBy?.name || "Team member";
    const scope = scopeOf({ leadId: call.leadId });
    const answeredBy = call.direction === "inbound" && call.answeredBy?.name ? String(call.answeredBy.name) : null;
    items.push({
      id: `call:${call._id}`,
      channel: "call",
      direction: call.direction,
      title: call.placedBy?.userId === "deal-desk-ai"
        ? "AI call"
        : call.direction === "inbound" ? "Inbound call" : "Outbound call",
      body: [
        call.durationSec ? `${Math.floor(call.durationSec / 60)}m ${call.durationSec % 60}s` : "",
        call.aiSalesOutcome ? `Outcome: ${call.aiSalesOutcome}` : "",
        call.aiNextStep ? `Next step: ${call.aiNextStep}` : "",
        call.aiTranscriptExcerpt ? `Transcript: ${call.aiTranscriptExcerpt}` : "",
      ].filter(Boolean).join(" · ") || undefined,
      status: call.status,
      actor,
      occurredAt: call.createdAt,
      metadata: call.hangupCause || scope || answeredBy
        ? { ...(call.hangupCause ? { hangupCause: call.hangupCause } : {}), ...(scope || {}), ...(answeredBy ? { answeredBy } : {}) }
        : undefined,
    });
  }

  for (const message of webchat as any[]) {
    items.push({
      id: `webchat:${message._id}`,
      channel: "webchat",
      direction: message.direction,
      title: message.direction === "inbound" ? "Web chat received" : "Web chat sent",
      body: message.body,
      status: "sent",
      actor: message.direction === "inbound" ? `${lead.firstName} ${lead.lastName || ""}`.trim() : message.sentBy?.name || "Team member",
      occurredAt: message.createdAt,
    });
  }

  for (const message of emails) {
    items.push({
      id: `email:${message._id}`,
      channel: "email",
      direction: message.direction,
      title: message.direction === "inbound" ? "Email received" : "Email sent",
      body: message.bodyText,
      status: message.status,
      actor: message.direction === "inbound" ? message.fromName || message.fromEmail : message.fromName || "Team member",
      occurredAt: message.sentAt || message.createdAt,
      metadata: message.errorMessage ? { error: message.errorMessage } : undefined,
    });
  }

  for (const recipient of campaignRecipients as any[]) {
    const campaign = campaignsById.get(String(recipient.campaignId));
    items.push({
      id: `campaign_email:${recipient._id}`,
      channel: "campaign_email",
      direction: "outbound",
      title: recipient.status === "sent" ? "Marketing email sent" : recipient.status === "uncertain" ? "Marketing email status uncertain" : "Marketing email failed",
      body: campaign?.subject,
      status: recipient.status,
      actor: campaign?.createdByName || "Marketing campaign",
      occurredAt: recipient.sentAt || recipient.updatedAt,
      metadata: {
        campaignId: String(recipient.campaignId),
        campaignName: campaign?.name,
        failureReason: recipient.failureReason,
      },
    });
  }

  for (const log of priceDropLogs as any[]) {
    items.push({
      id: `price_drop:${log._id}`,
      channel: "price_drop",
      direction: "outbound",
      title: log.status === "sent" ? "Price drop email sent" : "Price drop email failed",
      body: `${log.vehicleLabel}: $${log.previousPrice} -> $${log.newPrice}`,
      status: log.status,
      actor: "System",
      occurredAt: log.sentAt || log.updatedAt,
      metadata: {
        vehicleId: String(log.vehicleId),
        vehicleLabel: log.vehicleLabel,
        previousPrice: log.previousPrice,
        newPrice: log.newPrice,
        matchMethod: log.matchMethod,
        failureReason: log.failureReason,
      },
    });
  }

  for (const appointment of appointments as any[]) {
    items.push({
      id: `appointment:${appointment._id}:created`,
      channel: "appointment",
      direction: "system",
      title: "Appointment scheduled",
      body: appointment.notes || appointment.title,
      status: "scheduled",
      actor: "System",
      occurredAt: appointment.createdAt,
      metadata: { appointmentId: String(appointment._id), startTime: appointment.startTime },
    });
    if (appointment.statusHistory?.length) {
      for (const history of appointment.statusHistory) {
        items.push({
          id: `appointment:${appointment._id}:status:${history._id || new Date(history.changedAt).getTime()}`,
          channel: "appointment",
          direction: "system",
          title: `Appointment ${history.to}`,
          body: history.to === appointment.status ? appointment.outcomeNotes : undefined,
          status: history.to,
          actor: history.actorName || "Team member",
          occurredAt: history.changedAt,
          metadata: { appointmentId: String(appointment._id), from: history.from, to: history.to },
        });
      }
    } else if (appointment.status !== "scheduled") {
      items.push({
        id: `appointment:${appointment._id}:current`,
        channel: "appointment",
        direction: "system",
        title: `Appointment ${appointment.status}`,
        body: appointment.outcomeNotes,
        status: appointment.status,
        actor: "System",
        occurredAt: appointment.updatedAt,
        metadata: { appointmentId: String(appointment._id), startTime: appointment.startTime },
      });
    }
  }

  for (const note of lead.notes || []) {
    items.push({
      id: `note:${note._id || new Date(note.createdAt).getTime()}`,
      channel: "note",
      direction: "system",
      title: note.noteKind === "appointment" ? "Appointment" : note.milestone ? "Milestone note" : "Internal note",
      body: note.text,
      actor: note.authorName || "Team member",
      occurredAt: note.createdAt,
      metadata: {
        authorType: note.authorType || "user",
        mentionedUserIds: (note.mentionedUserIds || []).map((mid: any) => String(mid)),
        mentionedGroupIds: (note.mentionedGroupIds || []).map((gid: any) => String(gid)),
        milestone: !!note.milestone,
      },
    });
  }

  for (const history of lead.statusHistory || []) {
    items.push({
      id: `lead-status:${history._id || new Date(history.changedAt).getTime()}`,
      channel: "appointment",
      direction: "system",
      title: `Lead moved to ${history.to}`,
      body: history.reason,
      status: history.to,
      actor: handling ? handling.statusActorOf(history) : "Team member",
      occurredAt: history.changedAt,
    });
  }

  for (const entry of handling?.entries || []) {
    if (beforeDate && entry.occurredAt > beforeDate) continue;
    items.push({
      id: entry.id,
      channel: entry.channel,
      direction: entry.channel === "email" ? "outbound" : "system",
      title: entry.title,
      body: entry.body,
      actor: entry.actor,
      occurredAt: entry.occurredAt,
    });
  }

  const leadCreatedAt = new Date(lead.createdAt);
  if (!beforeDate || leadCreatedAt < beforeDate) {
    items.push({
      id: `lead:${leadId}:created`,
      channel: lead.channel === "webchat" ? "webchat" : lead.channel === "email" || lead.channel === "adf" ? "email" : "note",
      direction: "inbound",
      title: `Lead received from ${lead.source || lead.channel}`,
      body: lead.parsedContent || lead.comments || lead.body,
      actor: `${lead.firstName} ${lead.lastName || ""}`.trim(),
      occurredAt: leadCreatedAt,
      metadata: lead.subject ? { subject: lead.subject } : undefined,
    });
  }

  const sorted = items
    .filter((item) => item.occurredAt && !isNaN(new Date(item.occurredAt).getTime()))
    .filter((item) => {
      if (!cursor) return true;
      const time = new Date(item.occurredAt).getTime();
      const cursorTime = cursor.occurredAt.getTime();
      return time < cursorTime || (time === cursorTime && item.id.localeCompare(cursor.id) < 0);
    })
    .sort((a, b) => {
      const byTime = new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime();
      return byTime || b.id.localeCompare(a.id);
    });
  const pageItems = sorted.slice(0, limit);
  const hasMore = sorted.length > limit || [messages, calls, webchat, appointments, emails, campaignRecipients, priceDropLogs].some((source) => source.length === sourceLimit);
  const lastItem = pageItems[pageItems.length - 1];
  const nextCursor = hasMore && lastItem
    ? Buffer.from(JSON.stringify({ occurredAt: new Date(lastItem.occurredAt).toISOString(), id: lastItem.id })).toString("base64url")
    : null;

  return {
    items: pageItems,
    nextCursor,
    hasMore,
    unavailableSources: Array.from(new Set(unavailableSources)),
  };
}

export const getLeadTimeline = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String(orgOf(req));
  const { leadId } = req.params;
  const result = await buildLeadTimeline(orgId, leadId, {
    limit: parseInt(String(req.query.limit || "30"), 10),
    before: req.query.before ? String(req.query.before) : undefined,
  });

  res.json(new ApiResponse(200, result, "Lead timeline"));
});

/** Thread by phone (leads page SMS conversations). */
export const getThreadByPhone = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const phone = String(req.query.phone || "");
  const leadId = req.query.leadId ? String(req.query.leadId) : undefined;
  if (!phone) throw new ApiError(400, "phone is required");

  const [data, smsOptedOut, intakeMode] = await Promise.all([
    comm.getThreadByPhone(orgId, phone, leadId),
    comm.isSmsOptedOut(orgId, phone),
    leadId ? getLeadIntakeMode(orgId).catch(() => "paused") : Promise.resolve("off"),
  ]);
  const messages = leadId && intakeMode !== "off"
    ? (data.messages as any[]).filter((message) => String(message?.leadId || "") === leadId)
    : data.messages;
  res.json(new ApiResponse(200, { ...data, messages, smsOptedOut }, "Thread"));
});

/** Caller record for the calls workspace (customer or lead by phone). */
export const lookupCaller = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const phone = String(req.query.phone || "");
  if (!phone) throw new ApiError(400, "phone is required");

  const record = await comm.lookupCallerRecord(orgId, phone);
  res.json(new ApiResponse(200, { record }, "Caller lookup"));
});

/* --------------------------------- calls -------------------------------- */

export const listCalls = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || "20"), 10)));
  const query: any = { orgId };
  if (req.query.customerId) query.customerId = req.query.customerId;

  const [items, total] = await Promise.all([
    CallLog.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CallLog.countDocuments(query),
  ]);

  res.json(new ApiResponse(200, { items, total, page, limit }, "Calls"));
});

export const listActiveCalls = asyncHandler(async (req: Request, res: Response) => {
  res.json(new ApiResponse(200, { items: await comm.listActiveCalls(orgOf(req)) }, "Active calls"));
});

/** Ringing inbound calls (page-load recovery if a socket event was missed). */
export const listRingingCalls = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  if (!areBackgroundJobsDisabled()) await comm.recoverPendingIvrCalls(String(orgId));
  const userId = String(actor(req).userId);
  const legacyRingingSince = new Date(Date.now() - LEGACY_RINGING_RECOVERY_MS);
  const candidates = await CallLog.find({ orgId, status: "ringing", direction: "inbound", $or: [
    { routing: { $exists: false }, createdAt: { $gte: legacyRingingSince }, $or: [
      { ringRecipientIds: { $exists: false } }, { ringRecipientIds: { $size: 0 } }, { ringRecipientIds: userId },
    ] }, { 'routing.allOrg': true }, { 'routing.recipientIds': userId },
  ] })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  const items = [];
  for (const call of candidates) {
    if (await canReceiveIvrCall(call, userId)) items.push(call);
    if (items.length === 5) break;
  }
  res.json(new ApiResponse(200, { items }, "Ringing calls"));
});

/** First-to-answer claim; 409 if someone beat you to it. */
export const claimCall = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { id } = req.params;
  const call = await comm.claimInboundCall({ callId: id, orgId, user: actor(req), tabKey: req.body?.tabKey });
  res.json(new ApiResponse(200, { call, tabKey: comm.normalizeTabKey(req.body?.tabKey) }, "Call claimed — bridging to your browser"));
});

export const confirmCallAnswered = asyncHandler(async (req: Request, res: Response) => {
  const call = await comm.confirmBrowserAnswered({ callId: req.params.id, orgId: orgOf(req), user: actor(req), revision: req.body?.revision });
  const id = String(req.params.id || "");
  if (req.body?.timings && isValidObjectId(id) && await CallLog.exists({ _id: id, orgId: orgOf(req) })) logAnswerTimings(id, req.body);
  res.json(new ApiResponse(200, { updated: Boolean(call) }, "Call answer noted"));
});

export const reportCallQuality = asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id || "");
  if (isValidObjectId(id) && await CallLog.exists({ _id: id, orgId: orgOf(req) })) logCallQuality(id, req.body);
  res.json(new ApiResponse(200, { received: true }, "Call quality noted"));
});

const ANSWER_TIMING_KEYS = ["tapToMic", "micToLine", "lineToClaim", "claimToLeg", "legToActive"] as const;
const QUALITY_PATHS = new Set(["host", "srflx", "prflx", "relay"]);
const QUALITY_PROTOCOLS = new Set(["udp", "tcp", "tls"]);

function reportedMs(value: unknown): number | null {
  const number = Number(value);
  return value !== null && value !== "" && Number.isFinite(number) && number >= 0 ? Math.min(Math.round(number), 600_000) : null;
}

function reportedToken(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9:._-]{1,64}$/.test(value) ? value : null;
}

function logAnswerTimings(callId: unknown, body: any): void {
  const timings = body?.timings;
  if (!timings || typeof timings !== "object") return;
  const parts = ANSWER_TIMING_KEYS.map((key) => {
    const ms = reportedMs(timings[key]);
    return ms === null ? "" : `${key}=${ms}ms`;
  }).filter(Boolean);
  if (!parts.length) return;
  console.info([
    `[call-answer] call=${tailOf(callId)}`,
    ...parts,
    `line=${body?.lineReused === true ? "reused" : body?.lineReused === false ? "new" : "-"}`,
    `resumed=${body?.resumed === true ? "yes" : "no"}`,
    `net=${reportedToken(body?.network) ?? "-"}`,
    `leg=${tailOf(reportedToken(body?.legId))}`,
  ].join(" "));
}

function logCallQuality(callId: string, body: any): void {
  const pick = (value: unknown, allowed: Set<string>) => (typeof value === "string" && allowed.has(value) ? value : "-");
  const seconds = reportedMs(body?.at);
  const metrics = ([["rtt", body?.rttMs], ["jitter", body?.jitterMs], ["buffer", body?.jitterBufferMs], ["lost", body?.packetsLost], ["received", body?.packetsReceived]] as const)
    .map(([name, value]) => {
      const number = reportedMs(value);
      return number === null ? "" : `${name}=${number}`;
    })
    .filter(Boolean);
  console.info([
    `[call-quality] call=${tailOf(callId)}`,
    `at=${seconds === null ? "-" : Math.min(seconds, 7200)}s`,
    `dir=${body?.direction === "outbound" ? "out" : body?.direction === "inbound" ? "in" : "-"}`,
    `path=${pick(body?.candidateType, QUALITY_PATHS)}/${pick(body?.protocol, QUALITY_PROTOCOLS)}`,
    ...metrics,
    `net=${reportedToken(body?.network) ?? "-"}`,
  ].join(" "));
}

/** Browser-originated outbound call lifecycle logging. */
export const logClientCall = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const { clientCallId, event, toPhone, customerId, leadId, hangupCause, sipCode, localHangup, talkMs } = req.body || {};
  if (!clientCallId || !event) throw new ApiError(400, "clientCallId and event are required");

  const call = await comm.logClientCall({
    orgId,
    user: actor(req),
    clientCallId,
    event,
    toPhone,
    customerId,
    leadId,
    hangupCause: typeof hangupCause === "string" ? hangupCause : undefined,
    sipCode: Number.isFinite(Number(sipCode)) ? Number(sipCode) : undefined,
    localHangup: localHangup === true,
    talkMs: Number.isFinite(Number(talkMs)) ? Number(talkMs) : undefined,
  });
  let correlation;
  if (event === 'start' && call) {
    try { correlation = await recording.createOutboundCorrelation(call, await recordingPrincipal(String(actor(req).userId), String(orgId))); }
    catch { correlation = undefined; }
  }
  res.json(new ApiResponse(200, { call, correlation }, "Call logged"));
});

/* ------------------------------ WebRTC token ---------------------------- */

export const getRtcToken = asyncHandler(async (req: Request, res: Response) => {
  const data = await comm.getRtcToken(actor(req), req.body?.tabKey);
  res.json(new ApiResponse(200, data, "RTC token"));
});

function isUntaggedBrowserLineEvent(payload: any): boolean {
  const connectionId = process.env.TELNYX_SIP_CONNECTION_ID || "";
  return Boolean(connectionId) && String(payload?.connection_id || "") === connectionId && !payload?.client_state;
}

const CALL_EVENT_TYPES = new Set(["call.initiated", "call.answered", "call.bridged", "call.hangup", "call.speak.ended", "call.gather.ended"]);
const tailOf = (value: unknown) => String(value ?? "").slice(-6) || "-";

function eventLeg(payload: any, tag: any, call: any): string {
  if (call?.providerCallControlId && payload?.call_control_id === call.providerCallControlId) return "customer";
  const kind = String(tag?.kind || "");
  if (kind === "agent-leg") return "rep";
  if (kind.startsWith("phone-")) return "phone";
  if (kind === "recording-outbound") return "out";
  if (kind.startsWith("ivr-") || kind === "voicemail-greeting") return "customer";
  if (isUntaggedBrowserLineEvent(payload)) return "browser";
  return "other";
}

async function callSnapshot(payload: any, tag: any): Promise<any> {
  const id = String(tag?.callLogId || "");
  const query = isValidObjectId(id) ? { _id: id } : payload?.call_session_id ? { providerCallSessionId: String(payload.call_session_id) } : null;
  if (!query) return null;
  return CallLog.findOne(query).select("status routing.revision routing.stage providerCallControlId").lean().catch(() => null);
}

function logCallEvent(type: string, payload: any, tag: any, before: any, after: any, ms: number, ok: boolean, delayMs: number | null = null): void {
  const call = after || before;
  const parts = [
    `[call-event] ${type}`,
    `leg=${eventLeg(payload, tag, call)}`,
    `cc=${tailOf(payload?.call_control_id)}`,
    `call=${tailOf(call?._id)}`,
    `rev=${before?.routing?.revision ?? "-"}>${after?.routing?.revision ?? "-"}`,
    `stage=${before?.routing?.stage ?? "-"}>${after?.routing?.stage ?? "-"}`,
    `status=${before?.status ?? "none"}>${after?.status ?? "none"}`,
    ...(payload?.hangup_cause ? [`cause=${String(payload.hangup_cause).slice(0, 40)}`] : []),
    ...(tag?.kind === "ivr-menu" && payload?.digits ? [`digit=${String(payload.digits).slice(0, 2)}`] : []),
    `ms=${ms}`,
    ...(delayMs === null ? [] : [`delay=${delayMs}`]),
    ok ? "ok" : "error",
  ];
  console.info(parts.join(" "));
}

/* ------------------------------ Telnyx webhook --------------------------- */
/** PUBLIC endpoint (no crmAuth) — authenticity comes from the Ed25519
 *  signature. Requires raw body capture in app.ts (see setup guide). */
export const telnyxWebhook = asyncHandler(async (req: Request, res: Response) => {
  const signature = req.header("telnyx-signature-ed25519") || "";
  const timestamp = req.header("telnyx-timestamp") || "";
  const rawBody: Buffer | string =
    (req as any).rawBody ?? JSON.stringify(req.body ?? {});

  if (!telnyx.verifyWebhookSignature(rawBody, signature, timestamp)) {
    // Always tell Telnyx 2xx? No — invalid signature must be rejected.
    throw new ApiError(401, "Invalid webhook signature");
  }

  const webhookReceivedAt = Date.now();
  const event = req.body?.data;
  const type: string = event?.event_type || "";
  const payload = event?.payload || {};
  const occurredAt = Date.parse(String(event?.occurred_at || ""));
  const deliveryDelayMs = Number.isFinite(occurredAt) ? Math.max(0, Date.now() - occurredAt) : null;
  if (type === "message.received") {
    console.info(`[AiSalesRep] webhook_received ms=0 delay=${deliveryDelayMs ?? "na"}`);
  }

  if (type.startsWith('call.recording.')) {
    await recording.enqueueRecordingEvent(event.id, type, payload);
    res.status(200).json({ received: true });
    return;
  }
  const disclosure = type === 'call.speak.ended' && recording.decodeRecordingState(payload.client_state)?.recordingDisclosureId;
  if (disclosure) {
    await recording.enqueueRecordingEvent(event.id, type, payload);
    res.status(200).json({ received: true });
    try { await recording.finishRecordingDisclosure(payload); }
    catch (err) { console.error('[recording] Disclosure recovery pending', err); }
    return;
  }
  if (['call.initiated', 'call.answered', 'call.bridged', 'call.hangup'].includes(type)) {
    try { await recording.enqueueRecordingEvent(event.id, type, payload); }
    catch (err) { console.error('[recording] Unable to persist call evidence', err); }
  }

  let retainedSms: comm.InboundSmsRetention | null = null;
  if (type === "message.received") {
    try {
      retainedSms = await comm.retainInboundSms(payload);
    } catch (err) {
      console.error("[comm] inbound SMS could not be stored; Telnyx will retry", err);
      throw new ApiError(503, "Inbound message could not be stored");
    }
  }

  // Respond fast; process async. Telnyx retries on non-2xx/timeouts.
  res.status(200).json({ received: true });
  if (type === "message.received") {
    console.info(`[AiSalesRep] webhook_acked ms=${Date.now() - webhookReceivedAt}`);
  }

  if (type === "call.initiated") {
    try { await comm.stopRestrictedBrowserCall(payload); }
    catch (err) { console.error("[comm] Do Not Contact check after dialing failed", err); }
  }

  const aiStoreCall = recording.decodeRecordingState(payload.client_state)?.kind;
  const maybeAiStoreCall = (typeof aiStoreCall === 'string' && aiStoreCall.startsWith('ai-store'))
    || (!payload.client_state && ['call.answered', 'call.hangup', 'call.speak.ended', 'call.conversation.ended'].includes(type));
  if (maybeAiStoreCall) {
    try {
      const { handleAiStoreCallEvent } = await import('../services/aiStoreCall.service');
      if (await handleAiStoreCallEvent(type, payload)) return;
    } catch (err) {
      console.error('[AiStoreCall] webhook handler error:', err);
    }
  }

  const callEvent = CALL_EVENT_TYPES.has(type);
  const eventTag = callEvent ? recording.decodeRecordingState(payload.client_state) : null;
  const before = callEvent ? await callSnapshot(payload, eventTag) : null;
  const handledAt = Date.now();
  let handled = true;
  try {
    const browserLine = isUntaggedBrowserLineEvent(payload);
    switch (type) {
      case "message.received":
        await comm.handleInboundSms(payload, undefined, retainedSms);
        break;
      case "message.sent":
      case "message.finalized":
        await comm.handleSmsStatus(payload);
        break;
      case "call.initiated":
        if (!browserLine) await comm.handleCallInitiated(payload);
        break;
      case "call.answered":
        if (!browserLine && recording.decodeRecordingState(payload.client_state)?.kind !== 'recording-outbound') await comm.handleCallAnswered(payload);
        break;
      case "call.hangup":
        if (!browserLine && recording.decodeRecordingState(payload.client_state)?.kind !== 'recording-outbound') await comm.handleCallHangup(payload);
        break;
      case "call.speak.ended":
        if (!browserLine && !await recording.finishRecordingDisclosure(payload)) await comm.handleSpeakEnded(payload);
        break;
      case 'call.gather.ended':
        await comm.handleCallGatherEnded(payload);
        break;
      default:
        break; // ignore everything else
    }
  } catch (err) {
    handled = false;
    console.error(`[comm] webhook handler error for ${type}:`, err);
  }
  if (callEvent) logCallEvent(type, payload, eventTag, before, await callSnapshot(payload, eventTag), Date.now() - handledAt, handled, deliveryDelayMs);
  if (['call.initiated', 'call.answered', 'call.bridged', 'call.hangup'].includes(type)) {
    try { await recording.observeRecordingCall(type, payload); }
    catch (err) { console.error('[recording] Call evidence will be retried from the queue', err); }
  }
});
