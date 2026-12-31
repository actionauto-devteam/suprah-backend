import crypto from 'crypto';
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import Vehicle from '../models/Vehicle.model';
import Organization from '../models/Organization.model';
import WebChatSession from '../models/WebChatSession.model';
import WebChatMessage from '../models/WebChatMessage.model';
import IntakeClaim from '../models/IntakeClaim.model';
import CrmLocation from '../models/CrmLocation.model';
import { normalizeLocationKey } from '../utils/locationKey';
import { markLeadAwaitingReply, recordLeadAnswered, touchLeadActivity, touchLeadEngagement } from '../utils/leadActivity';
import { storeForInventoryCar } from '../utils/leadStore';
import { LEAD_SOURCE } from '../constants/leadSource';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { getLeadIntakeMode } from '../services/leadIntakeControl.service';
import { createLeadForInquiry, dismissLeadInquiry, submitLeadInquiry } from '../services/leadIntake.service';
import LeadInquiry from '../models/LeadInquiry.model';
import { resolveOrgSystemUserId } from '../utils/orgSystemUser';
import { assertLeadOpenForManualSend } from '../utils/closedLeadGuard';
import { sessionControlToCarry } from '../utils/conversationOwnership';
import { recordLeadHandling } from '../services/leadHandling.service';
import { emitToOrg } from '../utils/socketEmitter';
import { notifyLeadPeople } from '../services/leadNoticeRouting.service';
import { notificationTemplates } from '../utils/notificationTemplates';
import { addLeadNoteAndNotify } from '../utils/leadNote';
import { captureSmsConsentSafe, smsConsentPublicFields } from '../services/smsConsent';
import { writeAiHandoff } from '../services/aiHandoffRouting.service';
import { notifyExternalRepSafe } from '../services/externalRepNotify';
import { recordHumanTakeover } from '../utils/aiAutoPause';
import { isWithinSendingHours } from '../utils/sendingWindow';
import logger from '../utils/logger';
import { isMobileAppRequest } from '../utils/mobileClientContext';
import { webchatSessionHasConsent } from './appSafety.controller';
import {
  resolveAiAgentSettings,
  processAlexTurn,
} from '../services/aiAgent.service';
import { getRelevantAiCoaching } from '../services/aiAgentCoaching.service';
import { loadReplyKnowledge } from '../services/aiKnowledgeRuntime.service';
import { buildWebchatTranscript, resolveCurrentVehicleAndPrice } from '../services/aiReplyContext.service';
import { carfaxLinkFromVehicle } from '../utils/aiCustomerOutboundGuard';
import { describeVehicleInterest } from '../services/vehicleInterest.service';
import { queueShadowDraft, queueShadowAttentionSkip, ShadowDraftSource } from '../services/aiShadowDraft.service';
import { AttentionCheck, beginAiAttentionCheck, finishAiAttentionCheck, screenAiHumanAttention, screenAiHumanAttentionFast,
  canSendAiReply, assertAiReplyAllowed, claimAiGeneration, claimAiReplyDispatch } from '../services/aiHumanAttention.service';
import { resolveAiChannelMode, decideAiDelivery, assertAiDispatchAllowed, isAttentionScreeningMode } from '../services/aiOperatingMode.service';
import { resolveSalesRepSettings } from '../services/aiSalesRepSettings.service';
import { canSendAutomatedText, noteOpenDealInternalOnly } from '../services/aiSalesRepGate.service';
import { logSalesRepTiming, markSalesRepTiming, startSalesRepTiming } from '../utils/aiSalesRepTiming';
import { resolveDealerName as resolveTrustedDealerName, continueWebchatByText, WebchatTextResult } from '../services/communication.service';
import { WEBCHAT_ACK_ACTOR_ID, buildWebchatUnavailableAck } from '../utils/webchatAck';
import AiAgentLog from '../models/AiAgentLog.model';
import {
  assertWebchatReplyAllowed,
  authorizeWebchatReply,
  describeWebchatContactPolicy,
  isContactRestrictedError,
  recordContactRestrictionAudit,
  recordWebchatExceptionReply,
  webchatReplyError,
  WebchatReplyDecision,
} from '../services/contactRestriction.service';

const DNC_WEBCHAT_ALEX_NOTE =
  'This customer is marked Do Not Contact. You may only answer what they asked in this live chat. Do not offer, promise, or ask to call, text, or email them, and do not suggest any later follow-up outside this chat.';
const DNC_WEBCHAT_HANDOFF_SUFFIX =
  'Customer is marked Do Not Contact: reply only in this live chat, within 30 minutes of their latest message. Do not call, text, or email them.';

const AI_AGENT_ACTOR_ID = 'ai-agent';

const MAX_MESSAGE_LENGTH = 1000;
const MAX_VISITOR_MESSAGES_PER_HOUR = 80;
const SYNC_LIMIT = 100;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_EXPIRED_MESSAGE = 'This chat session has expired. Please start a new chat.';

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const tokensMatch = (expectedHash: string, token: string) => {
  const actual = Buffer.from(hashToken(token));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};

const firstNameOf = (name?: string) => (name || '').trim().split(/\s+/)[0] || '';

const serializeForStaff = (message: any) => ({
  _id: String(message._id),
  leadId: String(message.leadId),
  sessionId: String(message.sessionId),
  direction: message.direction,
  body: message.body,
  createdAt: message.createdAt,
  sentBy: message.sentBy ? { userId: message.sentBy.userId, name: message.sentBy.name } : undefined,
  channel: 'webchat',
});

const serializeForVisitor = (message: any) => ({
  _id: String(message._id),
  fromVisitor: message.direction === 'inbound',
  body: message.body,
  createdAt: message.createdAt,
  agentName:
    message.direction === 'outbound' && message.sentBy?.userId !== WEBCHAT_ACK_ACTOR_ID
      ? firstNameOf(message.sentBy?.name) || undefined
      : undefined,
});

function actor(req: Request) {
  const u: any = (req as any).user || (req as any).crmUser || {};
  return {
    userId: String(u._id || u.id || ''),
    name:
      u.name ||
      u.fullName ||
      [u.firstName, u.lastName].filter(Boolean).join(' ') ||
      u.email ||
      'Team member',
  };
}

async function loadSession(req: Request) {
  const { sessionId } = req.params;
  const token = String(req.body?.token || '');

  if (!mongoose.isValidObjectId(sessionId) || !token) {
    throw new ApiError(404, SESSION_EXPIRED_MESSAGE);
  }

  const session = await WebChatSession.findById(sessionId).select('+tokenHash');
  if (!session || !tokensMatch(session.tokenHash, token)) {
    throw new ApiError(404, SESSION_EXPIRED_MESSAGE);
  }

  return session;
}

function validateMessageBody(raw: unknown): string {
  const body = String(raw || '').trim();
  if (!body) throw new ApiError(400, 'Please type a message');
  if (body.length > MAX_MESSAGE_LENGTH) {
    throw new ApiError(400, `Messages are limited to ${MAX_MESSAGE_LENGTH} characters`);
  }
  return body;
}

function isOrgWebchatEnabled(metadata: any): boolean {
  return process.env.WEBCHAT_ENABLED !== 'false' && metadata?.webchatEnabled !== false;
}

const MAX_NAME_PART_LENGTH = 40;
const MAX_VEHICLE_INTEREST_LENGTH = 80;
const TEXT_US_NO_MESSAGE = 'Sent the Text Us form without a message.';

async function activeChatLocations(orgId: any): Promise<{ name: string; keys: string[] }[]> {
  const rows = await CrmLocation.find({ organizationId: String(orgId), status: 'active' })
    .select('name aliasKeys')
    .sort({ name: 1, _id: 1 })
    .lean();
  return rows.map((row: any) => ({
    name: String(row.name || '').trim(),
    keys: [normalizeLocationKey(row.name), ...((row.aliasKeys || []) as string[])].filter(Boolean),
  })).filter((row) => row.name);
}

function matchChatLocation(locations: { name: string; keys: string[] }[], raw: unknown): string | null {
  const key = normalizeLocationKey(raw);
  if (!key) return null;
  return locations.find((row) => row.keys.includes(key))?.name || null;
}

async function resolveDealerName(organizationId: any): Promise<string> {
  try {
    const org = await Organization.findById(organizationId).select('name').lean();
    return org?.name || 'Your Dealership';
  } catch {
    return 'Your Dealership';
  }
}

/** Fire-and-forget: generates and sends Alex's next reply for this session,
 *  if the org has Alex enabled and this conversation isn't paused. Called
 *  after every inbound visitor message (first message and every follow-up),
 *  never awaited by the caller so LLM latency never blocks the visitor's
 *  own HTTP response. */
export async function sendWebchatUnavailableAck(session: any): Promise<boolean> {
  try {
    const hasOutbound = await WebChatMessage.exists({
      sessionId: session._id,
      organizationId: session.organizationId,
      direction: 'outbound',
    });
    if (hasOutbound) return false;
    let replyDecision: WebchatReplyDecision;
    try {
      replyDecision = await assertWebchatReplyAllowed(session, {
        purpose: 'webchat_ack',
        actor: { kind: 'system', userId: WEBCHAT_ACK_ACTOR_ID, name: null },
      });
    } catch (err) {
      if (!isContactRestrictedError(err)) throw err;
      logger.warn({ sessionId: session._id, reason: err.reasonCode }, '[Webchat] AI-unavailable acknowledgement skipped: customer is not contactable');
      return false;
    }
    const claimed = await WebChatSession.findOneAndUpdate(
      {
        _id: session._id,
        organizationId: session.organizationId,
        $or: [{ aiUnavailableAckSentAt: null }, { aiUnavailableAckSentAt: { $exists: false } }],
      },
      { $set: { aiUnavailableAckSentAt: new Date() } },
      { new: true },
    );
    if (!claimed) return false;
    const dealerName = await resolveTrustedDealerName(session.organizationId);
    const message = await WebChatMessage.create({
      organizationId: session.organizationId,
      sessionId: session._id,
      leadId: session.leadId,
      direction: 'outbound',
      body: buildWebchatUnavailableAck(dealerName),
      sentBy: { userId: WEBCHAT_ACK_ACTOR_ID, name: dealerName },
    });
    await recordWebchatExceptionReply(session, replyDecision, {
      actor: { kind: 'system', userId: WEBCHAT_ACK_ACTOR_ID, name: dealerName },
      purpose: 'webchat_ack',
      messageId: message._id,
    });
    await WebChatSession.updateOne(
      { _id: session._id, organizationId: session.organizationId },
      { $set: { lastMessageAt: new Date() } },
    );
    await Promise.all([
      touchLeadActivity(session.leadId, session.organizationId, message.createdAt),
      touchLeadEngagement(session.leadId, message.createdAt),
    ]);
    emitToOrg(String(session.organizationId), 'webchat:message', {
      leadId: String(session.leadId),
      message: serializeForStaff(message),
    });
    return true;
  } catch (err) {
    logger.error({ err, sessionId: session?._id }, '[Webchat] Could not send the AI-unavailable acknowledgement');
    return false;
  }
}

function webchatShadowSource(session: any, check: AttentionCheck): ShadowDraftSource {
  return {
    organizationId: session.organizationId,
    channel: 'webchat',
    sourceMessageId: check.messageId,
    sourceMessageModel: 'WebChatMessage',
    leadId: session.leadId,
    sessionId: session._id,
    inquiryReceivedAt: new Date(),
  };
}

async function triggerWebchatAiReply(session: any, check: AttentionCheck, body: string): Promise<void> {
  if (session?.skipAiForConsent) {
    await finishAiAttentionCheck(check).catch(() => undefined);
    return;
  }
  const timing = startSalesRepTiming('webchat', session.leadId ? String(session.leadId) : undefined);
  const repHold = await import('../services/repActiveHold.service');
  const needsReplyBefore = session.leadId ? await repHold.captureNeedsReply(session.leadId) : null;
  const needsReplyStartedAt = new Date();
  try {
    if (session.leadId) {
      const heldForRep = await repHold.holdAiForActiveRep({
        organizationId: session.organizationId,
        lead: { _id: session.leadId },
        channel: 'webchat',
        customerWaiting: true,
        sendOneLiner: async (text: string) => {
          const paused: any = await WebChatSession.findById(session._id).select('aiPausedAt aiHumanAttention').lean();
          if (paused?.aiPausedAt || paused?.aiHumanAttention) return false;
          // Only speak when the AI is actually live for webchat.
          const { decideAiDelivery: decideHoldDelivery } = await import('../services/aiOperatingMode.service');
          const holdDelivery = await decideHoldDelivery({ organizationId: session.organizationId, channel: 'webchat', workflow: 'webchat_reply', leadId: session.leadId });
          if (holdDelivery.action !== 'send') return false;
          const notice = await WebChatMessage.create({
            organizationId: session.organizationId,
            sessionId: session._id,
            leadId: session.leadId,
            direction: 'outbound',
            body: text,
            sentBy: { userId: AI_AGENT_ACTOR_ID, name: (await resolveAiAgentSettings(session.organizationId)).agentName },
          });
          const now = new Date();
          await WebChatSession.updateOne({ _id: session._id }, { $set: { lastMessageAt: now } });
          emitToOrg(String(session.organizationId), 'webchat:message', { leadId: String(session.leadId), message: serializeForStaff(notice) });
          return true;
        },
      }).catch(() => false);
      if (heldForRep) {
        await finishAiAttentionCheck(check).catch(() => undefined);
        await repHold.restoreNeedsReplyAfterAutomation(session.leadId, session.organizationId, needsReplyBefore, needsReplyStartedAt);
        return;
      }
    }
    const salesRep = await resolveSalesRepSettings(session.organizationId);
    const [{ agentName }, { mode: webchatMode, source: webchatSource }] = await Promise.all([
      resolveAiAgentSettings(session.organizationId),
      resolveAiChannelMode(session.organizationId, 'webchat'),
    ]);
    if (!isAttentionScreeningMode(webchatMode)) {
      await finishAiAttentionCheck(check);
      if (webchatSource === 'configured') await sendWebchatUnavailableAck(session);
      return;
    }
    if (salesRep.active && session.leadId) {
      const leadDoc = await Lead.findOne({ _id: session.leadId, organizationId: session.organizationId }).lean();
      if (leadDoc) {
        const gate = await canSendAutomatedText(leadDoc, {
          proactive: false,
          organizationId: session.organizationId,
          phone: session.visitorPhone || (leadDoc as any).phone,
          channel: 'webchat',
        });
        if (!gate.ok) {
          await finishAiAttentionCheck(check);
          if (gate.code === 'open_deal') {
            await noteOpenDealInternalOnly({
              organizationId: session.organizationId,
              lead: leadDoc,
              agentName: salesRep.displayName || agentName,
              reason: 'Customer messaged while an open Deal Desk deal is in progress',
            });
          }
          return;
        }
      }
    }
    const attentionPromise = salesRep.active
      ? screenAiHumanAttentionFast({ ...check, leadId: String(session.leadId), body, agentName, phone: session.visitorPhone })
      : screenAiHumanAttention({ ...check, leadId: String(session.leadId), body, agentName, phone: session.visitorPhone });
    const deliveryPromise = decideAiDelivery({
      organizationId: session.organizationId,
      channel: 'webchat',
      workflow: 'webchat_reply',
      leadId: session.leadId,
    });
    const [attentionOk, delivery] = await Promise.all([attentionPromise, deliveryPromise]);
    if (!attentionOk) {
      if (webchatMode === 'training') queueShadowAttentionSkip(webchatShadowSource(session, check));
      if (webchatMode !== 'live') await sendWebchatUnavailableAck(session);
      return;
    }
    if (delivery.action !== 'send') {
      await finishAiAttentionCheck(check);
      if (delivery.mode === 'training') {
        queueShadowDraft({ ...webchatShadowSource(session, check), phone: session.visitorPhone || undefined });
      }
      await sendWebchatUnavailableAck(session);
      return;
    }

    const replyDecision = await authorizeWebchatReply(session);
    if (!replyDecision.allowed) {
      await finishAiAttentionCheck(check);
      const blocked = webchatReplyError(replyDecision);
      logger.warn({ sessionId: session._id, reason: blocked.reasonCode }, '[Webchat] Alex reply skipped: customer is not contactable');
      await recordContactRestrictionAudit({
        organizationId: session.organizationId,
        leadId: session.leadId,
        event: 'outbound_blocked',
        actor: { kind: 'ai', userId: AI_AGENT_ACTOR_ID, name: agentName },
        channel: 'webchat',
        purpose: 'alex_webchat_reply',
        outcome: replyDecision.check.status,
        restrictingLeadIds: replyDecision.check.status === 'restricted' ? replyDecision.check.leadIds : [],
        sessionId: session._id,
      });
      await AiAgentLog.create({
        organizationId: String(session.organizationId),
        channel: 'webchat',
        leadId: session.leadId,
        sessionId: session._id,
        status: 'skipped',
        failureReason: blocked.skipReason,
      }).catch(() => undefined);
      return;
    }
    const restrictedSession = replyDecision.basis === 'dnc_live_session';

    const claimed = salesRep.active
      ? await claimAiGeneration({ ...check, allowNewerInbound: true })
      : await claimAiGeneration(check);
    if (!claimed) return;

    try {
      const lead = await Lead.findOne({ _id: session.leadId, organizationId: session.organizationId })
        .select('firstName vehicle vehicleId assignedTo phone location organizationId').lean();
      const [transcript, repliesSentToday, priorAiReplyCount, dealerName, coaching] = await Promise.all([
        buildWebchatTranscript(session._id),
        WebChatMessage.countDocuments({
          sessionId: session._id,
          'sentBy.userId': AI_AGENT_ACTOR_ID,
          aiDispatchPending: { $ne: true },
          createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        }),
        WebChatMessage.countDocuments({
          sessionId: session._id,
          'sentBy.userId': AI_AGENT_ACTOR_ID,
          aiDispatchPending: { $ne: true },
        }),
        resolveDealerName(session.organizationId),
        getRelevantAiCoaching({ organizationId: String(session.organizationId), channel: 'webchat' }),
      ]);

      const [knowledgeCandidates, vehicleInterest] = await Promise.all([
        loadReplyKnowledge({
          organizationId: String(session.organizationId),
          channel: 'webchat',
          location: (lead as any)?.location,
          transcript,
        }),
        describeVehicleInterest(lead as any, session.organizationId),
      ]);
      const carfaxVehicle = await resolveCurrentVehicleAndPrice(lead).catch(() => null);
      markSalesRepTiming(timing, 'context_loaded');

      await processAlexTurn({
        organizationId: String(session.organizationId),
        leadId: String(session.leadId),
        channel: 'webchat',
        sessionId: String(session._id),
        agentName,
        dealerName,
        customerFirstName: firstNameOf(session.visitorName) || (lead as any)?.firstName,
        leadVehicleInterest: vehicleInterest,
        phone: session.visitorPhone || (lead as any)?.phone,
        transcript,
        repliesSentToday,
        isFirstReply: priorAiReplyCount === 0,
        coachingNotes: coaching.notes,
        coachingRuleIds: coaching.ids,
        coachingRules: coaching.rules,
        knowledgeCandidates,
        carfaxLink: carfaxLinkFromVehicle(carfaxVehicle?.vehicle),
        contactRestrictionNote: restrictedSession ? DNC_WEBCHAT_ALEX_NOTE : undefined,
        fastPath: salesRep.active,
        allowNewerInbound: salesRep.active,
        onModelDone: () => markSalesRepTiming(timing, 'model_done'),
        onReplySent: () => {
          markSalesRepTiming(timing, 'reply_sent');
          logSalesRepTiming(timing, { mode: salesRep.mode, active: salesRep.active });
        },
        send: async (text: string) => {
          await assertAiReplyAllowed(salesRep.active ? { ...check, allowNewerInbound: true } : check);
          const message = await WebChatMessage.create({
            organizationId: session.organizationId,
            sessionId: session._id,
            leadId: session.leadId,
            direction: 'outbound',
            body: text,
            sentBy: { userId: AI_AGENT_ACTOR_ID, name: salesRep.active ? salesRep.displayName : agentName },
            aiDispatchPending: true,
          });
          let dispatchDecision: WebchatReplyDecision;
          try {
            dispatchDecision = await assertWebchatReplyAllowed(session, {
              purpose: 'alex_webchat_reply',
              actor: { kind: 'ai', userId: AI_AGENT_ACTOR_ID, name: agentName },
            });
            await assertAiDispatchAllowed({
              organizationId: session.organizationId,
              channel: 'webchat',
              workflow: 'webchat_reply',
              leadId: session.leadId,
            });
            await (salesRep.active
              ? claimAiReplyDispatch({ ...check, allowNewerInbound: true })
              : claimAiReplyDispatch(check));
          }
          catch (error) {
            await WebChatMessage.deleteOne({ _id: message._id, organizationId: session.organizationId });
            throw error;
          }
          await WebChatMessage.updateOne({ _id: message._id, organizationId: session.organizationId },
            { $set: { aiDispatchPending: false } });
          await recordWebchatExceptionReply(session, dispatchDecision, {
            actor: { kind: 'ai', userId: AI_AGENT_ACTOR_ID, name: agentName },
            purpose: 'alex_webchat_reply',
            messageId: message._id,
          });
          const now = new Date();
          await Promise.all([
            WebChatSession.updateOne({ _id: session._id, organizationId: session.organizationId }, { $set: { lastMessageAt: now } }),
            Lead.updateOne(
              { _id: session.leadId, organizationId: session.organizationId },
              { $max: { 'followUp.lastEngagementAt': now } },
            ),
          ]);
          await touchLeadActivity(session.leadId, session.organizationId, now);
          // AI webchat replies leave needs-reply set until a human answers.
          const payload = serializeForStaff(message);
          emitToOrg(String(session.organizationId), 'webchat:message', {
            leadId: String(session.leadId),
            message: payload,
          });
          return { messageId: String(message._id) };
        },
        notifyHandoff: async (reason, topic) => {
          await writeAiHandoff({
            organizationId: String(session.organizationId),
            leadId: String(session.leadId),
            channel: 'webchat',
            reason,
            topic,
            agentName,
            customerName: session.visitorName || 'A customer',
            assignedTo: (lead as any)?.assignedTo,
            noteSuffix: restrictedSession ? DNC_WEBCHAT_HANDOFF_SUFFIX : undefined,
          });
        },
        noteInternal: async (note) => {
          await addLeadNoteAndNotify({
            organizationId: String(session.organizationId),
            leadId: String(session.leadId),
            text: note,
            authorType: 'ai',
            authorName: agentName,
          }).catch((err) => logger.error({ err }, '[AiAgent] Failed to write withheld-history note'));
        },
        notifyMilestone: async (note) => {
          try {
            const { decideAiInternalNote } = await import('../utils/aiInternalNotePolicy');
            const decision = decideAiInternalNote(note, { agentName, kind: 'milestone' });
            if (!decision.keep) return;
            await addLeadNoteAndNotify({
              organizationId: String(session.organizationId),
              leadId: String(session.leadId),
              text: decision.text,
              authorType: 'ai',
              authorName: agentName,
              milestone: true,
            });
          } catch (err) {
            logger.error({ err }, '[AiAgent] Failed to write milestone note');
          }
        },
        onCapExceeded: async () => {
          await WebChatSession.updateOne(
            { _id: session._id, organizationId: session.organizationId },
            { $set: { aiPausedAt: new Date(), aiPausedBy: { userId: 'system', name: 'Suprah AI' } } },
          );
          emitToOrg(String(session.organizationId), 'webchat:ai_paused', {
            leadId: String(session.leadId),
            paused: true,
            pausedBy: 'Suprah AI',
          });
        },
        isPausedNow: async () => {
          return !(await canSendAiReply(salesRep.active ? { ...check, allowNewerInbound: true } : check));
        },
      });
    } finally {
      await WebChatSession.updateOne({ _id: session._id, organizationId: session.organizationId,
        aiGeneratingAt: claimed.aiGeneratingAt }, { $unset: { aiGeneratingAt: '' } });
    }
    if (session.leadId) await repHold.restoreNeedsReplyAfterAutomation(session.leadId, session.organizationId, needsReplyBefore, needsReplyStartedAt);
  } catch (err) {
    logger.error({ err }, '[Webchat] Alex trigger failed');
  }
}

export const getPublicConfig = asyncHandler(async (req: Request, res: Response) => {
  const { vehicleId, orgKey } = req.query;
  let orgId: any = null;

  if (vehicleId && mongoose.isValidObjectId(String(vehicleId))) {
    const vehicle = await Vehicle.findById(String(vehicleId)).select('organizationId').lean();
    orgId = vehicle?.organizationId;
  } else if (orgKey) {
    const organization = await Organization.findOne({ slug: String(orgKey), status: 'active' })
      .select('_id')
      .lean();
    orgId = organization?._id;
  }

  if (!orgId) {
    return res.json(
      new ApiResponse(200, { enabled: false, greeting: '', withinHours: true, textMode: false, locations: [] }, 'Chat is not available for this dealership'),
    );
  }

  const organization = await Organization.findById(orgId).select('name metadata').lean();
  const metadata = (organization?.metadata as any) || {};
  const locations = await activeChatLocations(orgId).catch(() => []);

  res.json(
    new ApiResponse(
      200,
      {
        enabled: isOrgWebchatEnabled(metadata),
        greeting: metadata.webchatGreeting || '',
        withinHours: isWithinSendingHours(),
        textMode: metadata.webchatTextMode === true,
        color: /^#[0-9a-f]{6}$/i.test(String(metadata.webchatColor || "")) ? String(metadata.webchatColor) : "",
        dealershipName: String((organization as any)?.name || '').trim(),
        locations: locations.map((row) => row.name),
        ...smsConsentPublicFields(),
      },
      'Chat configuration',
    ),
  );
});

function maskPhone(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  return digits.length === 10 ? `(***) ***-${digits.slice(-4)}` : 'your phone';
}

interface WebchatConversationInput {
  orgId: any;
  systemUserId: any;
  visitorName: string;
  visitorFirstName?: string;
  visitorLastName?: string;
  visitorEmail?: string;
  visitorPhone?: string;
  vehicle: any;
  location?: string;
  firstMessage: string;
  pageUrl?: string;
  sessionId?: mongoose.Types.ObjectId;
  carryPause?: { aiPausedAt?: Date | null; aiPausedBy?: any; aiAutoPausedUntil?: Date | null };
}

async function createWebchatLead(input: WebchatConversationInput, sessionId: mongoose.Types.ObjectId) {
  const [splitFirst, ...restOfName] = input.visitorName.split(/\s+/);
  const firstName = input.visitorFirstName || splitFirst;
  const lastName = input.visitorFirstName ? input.visitorLastName || '' : restOfName.join(' ');
  const vehicle = input.vehicle;
  const location = input.location || (await storeForInventoryCar(input.orgId, vehicle));
  const vehicleDetails = vehicle
    ? {
        year: vehicle.year ? String(vehicle.year) : undefined,
        make: vehicle.make,
        model: vehicle.model,
        stock: vehicle.stockNumber,
        trim: vehicle.trim,
      }
    : undefined;
  const mode = await getLeadIntakeMode(String(input.orgId));
  if (mode !== 'off') {
    const intake = await submitLeadInquiry({
      organizationId: String(input.orgId),
      kind: 'webchat_session',
      intakePolicy: 'isolate',
      receivedAt: new Date(),
      channel: 'webchat',
      source: LEAD_SOURCE.WEBSITE_CHAT,
      contact: {
        firstName: firstName || undefined,
        lastName: lastName || undefined,
        email: input.visitorEmail || undefined,
        phone: input.visitorPhone || undefined,
        assurance: 'self_reported',
      },
      vehicle: vehicleDetails
        ? { year: vehicleDetails.year, make: vehicleDetails.make, model: vehicle.modelName || vehicle.model, trim: vehicle.trim, stock: vehicle.stockNumber, vin: vehicle.vin }
        : undefined,
      comments: input.firstMessage,
      sourceIds: { webchatSessionId: sessionId },
      leadDraft: {
        createdBy: input.systemUserId,
        vehicle: vehicleDetails,
        vehicleId: vehicle?._id,
        location,
      },
    });
    const leadId = intake.status === 'associated' || intake.status === 'duplicate' ? intake.leadId : null;
    const lead = leadId ? await Lead.findOne({ _id: leadId, organizationId: input.orgId }) : null;
    if (lead) return { lead, viaIntake: true };
    if (intake.status === 'held') {
      try {
        const held = await LeadInquiry.findOneAndUpdate(
          { _id: intake.inquiryId, organizationId: input.orgId, kind: 'webchat_session', intakePolicy: 'isolate' },
          { $set: { 'leadDraft.announced': true } },
          { new: true },
        );
        if (held) return { lead: await createLeadForInquiry(String(input.orgId), held, { intakeSlots: undefined }), viaIntake: false };
      } catch (err) {
        logger.warn({ err, inquiryId: intake.inquiryId }, '[webchat] Could not open an isolated chat while intake is held');
      }
    }
    if (intake.status !== 'inactive' && 'inquiryId' in intake) {
      await dismissLeadInquiry(intake.inquiryId, 'webchat_start_failed').catch(() => undefined);
    }
    throw new ApiError(503, 'Chat is temporarily unavailable. Please try again in a moment or call us.');
  }
  const lead = await Lead.create({
    organizationId: input.orgId,
    createdBy: input.systemUserId,
    firstName: firstName || 'Unknown',
    lastName,
    email: input.visitorEmail || undefined,
    phone: input.visitorPhone || undefined,
    vehicle: vehicleDetails,
    vehicleId: vehicle?._id,
    location,
    comments: input.firstMessage,
    source: LEAD_SOURCE.WEBSITE_CHAT,
    channel: 'webchat',
    status: 'New',
  });
  return { lead, viaIntake: false };
}

const STALE_START_CLAIM_MS = 2 * 60 * 1000;

async function claimWebchatStart(orgId: unknown, clientRequestId: string): Promise<{ existing: any; ownedId: unknown }> {
  const key = { organizationId: orgId, kind: 'webchat_session', claimKey: clientRequestId };
  const insert = () => IntakeClaim.findOneAndUpdate(
    key,
    { $setOnInsert: { ...key, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) } },
    { new: true, upsert: true, includeResultMetadata: true },
  );
  const first = await insert();
  if (!first.lastErrorObject?.updatedExisting) return { existing: null, ownedId: first.value?._id || null };
  const claim: any = first.value;
  const createdAt = claim?.createdAt ? new Date(claim.createdAt).getTime() : NaN;
  if (claim?.leadId || !(Date.now() - createdAt > STALE_START_CLAIM_MS)) return { existing: claim, ownedId: null };
  const released = await IntakeClaim.deleteOne({ _id: claim._id, leadId: null });
  if (released.deletedCount !== 1) return { existing: claim, ownedId: null };
  const second = await insert();
  return second.lastErrorObject?.updatedExisting
    ? { existing: second.value, ownedId: null }
    : { existing: null, ownedId: second.value?._id || null };
}

async function createWebchatConversation(input: WebchatConversationInput) {
  const sessionId = input.sessionId || new mongoose.Types.ObjectId();
  const { lead, viaIntake } = await createWebchatLead(input, sessionId);
  const vehicle = input.vehicle;
  const token = crypto.randomBytes(24).toString('hex');
  const session = await WebChatSession.create({
    _id: sessionId,
    organizationId: String(input.orgId),
    leadId: lead._id,
    tokenHash: hashToken(token),
    visitorName: input.visitorName,
    visitorEmail: input.visitorEmail || undefined,
    visitorPhone: input.visitorPhone || undefined,
    vehicleId: vehicle?._id,
    location: input.location || undefined,
    pageUrl: input.pageUrl ? String(input.pageUrl).slice(0, 500) : undefined,
    ...(input.carryPause?.aiPausedAt ? { aiPausedAt: input.carryPause.aiPausedAt, aiPausedBy: input.carryPause.aiPausedBy } : {}),
    ...(input.carryPause?.aiAutoPausedUntil ? { aiAutoPausedUntil: input.carryPause.aiAutoPausedUntil } : {}),
  });

  const messageId = new mongoose.Types.ObjectId();
  const check = await beginAiAttentionCheck({ organizationId: String(input.orgId), channel: 'webchat',
    targetId: String(session._id), messageId: String(messageId) });
  const chatMessage = await WebChatMessage.create({
    _id: messageId,
    organizationId: String(input.orgId),
    sessionId: session._id,
    leadId: lead._id,
    direction: 'inbound',
    body: input.firstMessage,
  });
  await markLeadAwaitingReply(lead._id, chatMessage.createdAt, input.orgId);

  if (!viaIntake) emitToOrg(String(input.orgId), 'lead:new', lead.toObject());
  emitToOrg(String(input.orgId), 'webchat:message', {
    leadId: String(lead._id),
    message: serializeForStaff(chatMessage),
  });
  if (!viaIntake) {
    notifyExternalRepSafe({
      organizationId: input.orgId,
      leadId: lead._id,
      inboundMessageId: chatMessage._id,
      event: 'new_lead',
      channel: 'webchat',
      message: input.firstMessage,
      direction: 'inbound',
      authorType: 'customer',
    });
  }

  if (!viaIntake) {
    const vehicleInterest = vehicle
      ? [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(' ')
      : undefined;
    const { title, message: notificationMessage } = notificationTemplates.new_lead({
      customerName: input.visitorName,
      source: LEAD_SOURCE.WEBSITE_CHAT,
      vehicleInterest,
    });
    notifyLeadPeople({
      organizationId: input.orgId,
      leadId: lead._id,
      type: 'new_lead',
      title,
      message: notificationMessage,
      metadata: {
        leadId: String(lead._id),
        customerName: input.visitorName,
        source: LEAD_SOURCE.WEBSITE_CHAT,
        channel: 'webchat',
      },
      topicText: input.firstMessage,
    }).catch(() => undefined);
  }

  return { lead, session, token, chatMessage, check };
}

async function appendVisitorMessage(session: any, body: string) {
  const messageId = new mongoose.Types.ObjectId();
  const check = await beginAiAttentionCheck({ organizationId: String(session.organizationId), channel: 'webchat',
    targetId: String(session._id), messageId: String(messageId) });
  const message = await WebChatMessage.create({
    _id: messageId,
    organizationId: session.organizationId,
    sessionId: session._id,
    leadId: session.leadId,
    direction: 'inbound',
    body,
  });

  const now = new Date();
  await Promise.all([
    WebChatSession.updateOne({ _id: session._id }, { $set: { lastMessageAt: now } }),
    Lead.updateOne(
      { _id: session.leadId },
      { $set: { 'followUp.lastCustomerActivityAt': now, isRead: false }, $max: { 'followUp.lastEngagementAt': now } },
    ),
  ]);
  await markLeadAwaitingReply(session.leadId, now);

  emitToOrg(session.organizationId, 'webchat:message', {
    leadId: String(session.leadId),
    message: serializeForStaff(message),
  });
  emitToOrg(session.organizationId, 'lead:update', { leadId: String(session.leadId) });
  notifyExternalRepSafe({
    organizationId: session.organizationId,
    leadId: session.leadId,
    inboundMessageId: message._id,
    event: 'customer_reply',
    channel: 'webchat',
    message: body,
    direction: 'inbound',
    authorType: 'customer',
  });
  return { message, check };
}

async function openLeadSession(sessionId: unknown, organizationId: string) {
  const session = await WebChatSession.findOne({ _id: sessionId, organizationId });
  if (!session) return null;
  const lead: any = await Lead.findOne({ _id: session.leadId, organizationId }).select('status').lean();
  if (!lead || LIFECYCLE_TERMINAL_STATUSES.includes(lead.status)) return null;
  return session;
}

async function continueInFreshConversation(oldSession: any, body: string) {
  const organizationId = String(oldSession.organizationId);
  const rotate = async (session: any) => {
    const token = crypto.randomBytes(24).toString('hex');
    await WebChatSession.updateOne({ _id: session._id }, { $set: { tokenHash: hashToken(token) } });
    const { message, check } = await appendVisitorMessage(session, body);
    return { session, token, chatMessage: message, check };
  };

  if (oldSession.replacedBySessionId) {
    const replacement = await openLeadSession(oldSession.replacedBySessionId, organizationId);
    if (replacement) return rotate(replacement);
  }

  const nextSessionId = new mongoose.Types.ObjectId();
  const claimed = await WebChatSession.findOneAndUpdate(
    {
      _id: oldSession._id,
      $or: [
        { replacedBySessionId: null },
        { replacedBySessionId: { $exists: false } },
        ...(oldSession.replacedBySessionId ? [{ replacedBySessionId: oldSession.replacedBySessionId }] : []),
      ],
    },
    { $set: { replacedBySessionId: nextSessionId } },
    { new: true },
  );
  if (!claimed) {
    const fresh: any = await WebChatSession.findById(oldSession._id).select('replacedBySessionId').lean();
    for (let attempt = 0; attempt < 20 && fresh?.replacedBySessionId; attempt++) {
      const replacement = await openLeadSession(fresh.replacedBySessionId, organizationId);
      if (replacement) return rotate(replacement);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new ApiError(409, 'Your chat is reconnecting. Please send your message again.');
  }

  try {
    const systemUserId = await resolveOrgSystemUserId(organizationId);
    if (!systemUserId) throw new ApiError(400, 'This dealership is not yet set up to receive chats');
    const vehicle = oldSession.vehicleId ? await Vehicle.findById(oldSession.vehicleId).lean() : null;
    const created = await createWebchatConversation({
      orgId: organizationId,
      systemUserId,
      visitorName: oldSession.visitorName,
      visitorEmail: oldSession.visitorEmail,
      visitorPhone: oldSession.visitorPhone,
      vehicle,
      location: oldSession.location || undefined,
      firstMessage: body,
      pageUrl: oldSession.pageUrl,
      sessionId: nextSessionId,
      carryPause: sessionControlToCarry(oldSession),
    });
    return created;
  } catch (err) {
    await WebChatSession.updateOne(
      { _id: oldSession._id, replacedBySessionId: nextSessionId },
      { $set: { replacedBySessionId: oldSession.replacedBySessionId || null } },
    ).catch(() => undefined);
    throw err;
  }
}

export const startSession = asyncHandler(async (req: Request, res: Response) => {
  if (process.env.WEBCHAT_ENABLED === 'false') {
    throw new ApiError(503, 'Chat is currently unavailable. Please call us instead.');
  }

  const { vehicleId, orgKey, name, email, phone, message, pageUrl } = req.body || {};
  const clientRequestId = String(req.body?.clientRequestId || '').trim().slice(0, 80);
  const wantsText = req.body?.continueByText === true;

  const textUsForm = req.body?.firstName !== undefined || req.body?.lastName !== undefined;
  const cleanPart = (raw: unknown, max: number) => String(raw || '').trim().replace(/\s+/g, ' ').slice(0, max);
  const visitorFirstName = cleanPart(req.body?.firstName, MAX_NAME_PART_LENGTH);
  const visitorLastName = cleanPart(req.body?.lastName, MAX_NAME_PART_LENGTH);
  const vehicleInterest = textUsForm ? cleanPart(req.body?.vehicleInterest, MAX_VEHICLE_INTEREST_LENGTH) : '';

  const visitorName = textUsForm
    ? `${visitorFirstName} ${visitorLastName}`.trim()
    : String(name || '').trim().slice(0, 80);
  const visitorEmail = String(email || '').trim().toLowerCase().slice(0, 120);
  const visitorPhone = String(phone || '').trim().slice(0, 30);

  const textUsMessage = textUsForm ? String(message || '').trim() : '';
  if (textUsForm) {
    if (!visitorFirstName) throw new ApiError(400, 'Please add your name');
    if (visitorPhone && visitorPhone.replace(/\D/g, '').length < 10) {
      throw new ApiError(400, 'Please enter your mobile number with the area code');
    }
    if (!visitorPhone && !visitorEmail && !textUsMessage) {
      throw new ApiError(400, 'Please add your mobile number, your email, or a message');
    }
  }
  if (!visitorName) throw new ApiError(400, 'Please tell us your name');
  if (!textUsForm && !visitorEmail && !visitorPhone) {
    throw new ApiError(400, 'Please add a phone number or email so we can reach you');
  }
  if (visitorEmail && !EMAIL_PATTERN.test(visitorEmail)) {
    throw new ApiError(400, 'Please enter a valid email address');
  }
  if (visitorPhone && visitorPhone.replace(/\D/g, '').length < 7) {
    throw new ApiError(400, 'Please enter a valid phone number');
  }
  const typedMessage = textUsForm && !textUsMessage ? TEXT_US_NO_MESSAGE : validateMessageBody(message);
  const firstMessage = vehicleInterest ? `${typedMessage}\n\nVehicle interest: ${vehicleInterest}` : typedMessage;
  if (firstMessage.length > MAX_MESSAGE_LENGTH) {
    throw new ApiError(400, `Messages are limited to ${MAX_MESSAGE_LENGTH} characters`);
  }

  let vehicle: any = null;
  let orgId: any = null;

  if (vehicleId) {
    if (!mongoose.isValidObjectId(vehicleId)) throw new ApiError(404, 'Vehicle not found');
    vehicle = await Vehicle.findById(vehicleId).lean();
    if (!vehicle) throw new ApiError(404, 'Vehicle not found');
    orgId = vehicle.organizationId;
  } else if (orgKey) {
    const organization = await Organization.findOne({ slug: String(orgKey), status: 'active' })
      .select('_id')
      .lean();
    orgId = organization?._id;
  }

  if (!orgId) throw new ApiError(404, 'Chat is not available for this dealership');

  const organizationDoc = await Organization.findById(orgId).select('metadata').lean();
  if (!isOrgWebchatEnabled(organizationDoc?.metadata)) {
    throw new ApiError(503, 'Chat is currently unavailable. Please call us instead.');
  }

  let chosenLocation: string | undefined;
  if (textUsForm) {
    const locations = await activeChatLocations(orgId);
    if (locations.length) {
      const matched = matchChatLocation(locations, req.body?.location);
      if (!matched) throw new ApiError(400, 'Please choose a dealership');
      chosenLocation = matched;
    }
  }

  const systemUser = await User.findOne({
    organizationId: orgId,
    role: { $in: ['admin', 'employee'] },
  })
    .sort({ role: 1 })
    .select('_id')
    .lean();

  if (!systemUser) {
    throw new ApiError(400, 'This dealership is not yet set up to receive chats');
  }

  let ownedClaimId: unknown = null;
  if (clientRequestId) {
    const claim = await claimWebchatStart(orgId, clientRequestId);
    const existingClaim: any = claim.existing;
    ownedClaimId = claim.ownedId;

    if (existingClaim) {
      const existingLeadId = existingClaim.leadId;
      const existingSession = existingLeadId
        ? await WebChatSession.findOne({ leadId: existingLeadId }).sort({ createdAt: -1 })
        : null;

      if (existingSession) {
        const replayToken = crypto.randomBytes(24).toString('hex');
        existingSession.tokenHash = hashToken(replayToken);
        await existingSession.save();

        const priorMessages = await WebChatMessage.find({ sessionId: existingSession._id, aiDispatchPending: { $ne: true } }).sort({
          createdAt: 1,
        });

        return res.status(201).json(
          new ApiResponse(
            201,
            {
              sessionId: String(existingSession._id),
              token: replayToken,
              messages: priorMessages.map(serializeForVisitor),
              continuedByText: Boolean(existingSession.continuedBySmsAt),
              textedTo: existingSession.continuedBySmsAt ? maskPhone(existingSession.visitorPhone || '') : null,
              textNotice: null,
            },
            'Chat started',
          ),
        );
      }

      throw new ApiError(409, 'This request is already being processed.');
    }
  }
  const ownClaim = clientRequestId
    ? { organizationId: orgId, kind: 'webchat_session', claimKey: clientRequestId, ...(ownedClaimId ? { _id: ownedClaimId } : {}), leadId: null }
    : null;

  let created: Awaited<ReturnType<typeof createWebchatConversation>>;
  try {
    created = await createWebchatConversation({
      orgId,
      systemUserId: (systemUser as any)._id,
      visitorName,
      ...(textUsForm ? { visitorFirstName, visitorLastName } : {}),
      visitorEmail: visitorEmail || undefined,
      visitorPhone: visitorPhone || undefined,
      vehicle,
      location: chosenLocation,
      firstMessage,
      pageUrl: pageUrl ? String(pageUrl) : undefined,
    });
  } catch (err) {
    if (ownClaim) {
      await IntakeClaim.deleteOne(ownClaim).catch(() => undefined);
    }
    throw err;
  }
  const { lead, session, token, chatMessage, check } = created;
  if (visitorPhone) {
    await captureSmsConsentSafe(req, {
      organizationId: orgId,
      phone: visitorPhone,
      source: 'webchat',
      leadId: lead?._id,
    });
  }

  if (ownClaim) {
    const owned = await IntakeClaim.updateOne(ownClaim, { $set: { leadId: lead._id } });
    if (ownedClaimId && !owned?.matchedCount) {
      logger.warn({ leadId: lead._id, sessionId: session._id }, '[Webchat] The chat started after its request claim was released to a newer try');
    }
  }

  logger.info({ leadId: lead._id, sessionId: session._id }, 'Website chat started');

  const textMode = wantsText && Boolean(visitorPhone) && (organizationDoc?.metadata as any)?.webchatTextMode === true;
  const byText = textMode
    ? await continueWebchatByText({
        orgId,
        sessionId: session._id,
        lead,
        phone: visitorPhone,
        firstName: visitorFirstName || visitorName.split(/\s+/)[0],
        message: firstMessage,
      }).catch((err): WebchatTextResult => {
        logger.warn({ err, sessionId: session._id }, '[Webchat] Could not continue by text');
        return { ok: false, reason: 'send_failed' };
      })
    : null;

  if (byText?.ok) {
    await finishAiAttentionCheck(check).catch(() => undefined);
  } else {
    triggerWebchatAiReply(session, check, firstMessage).catch(() => undefined);
  }

  res.status(201).json(
    new ApiResponse(
      201,
      {
        sessionId: String(session._id),
        token,
        messages: [serializeForVisitor(chatMessage)],
        continuedByText: Boolean(byText?.ok),
        textedTo: byText?.ok ? maskPhone(byText.phone) : null,
        textNotice: textMode && !byText?.ok ? "We couldn't text that number, so let's keep chatting here." : null,
      },
      'Chat started',
    ),
  );
});

export const sendVisitorMessage = asyncHandler(async (req: Request, res: Response) => {
  const session = await loadSession(req);
  if (session.continuedBySmsAt) {
    throw new ApiError(409, `We're texting you at ${maskPhone(session.visitorPhone || '')}. Please reply to our text to keep chatting.`);
  }
  const body = validateMessageBody(req.body?.message);
  if (isMobileAppRequest(req) && !(await webchatSessionHasConsent(String(session.organizationId), String(session._id)))) {
    (session as any).skipAiForConsent = true;
  }

  const recentCount = await WebChatMessage.countDocuments({
    sessionId: session._id,
    direction: 'inbound',
    createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
  });
  if (recentCount >= MAX_VISITOR_MESSAGES_PER_HOUR) {
    throw new ApiError(429, 'You have reached the message limit for now. Please call us or try again later.');
  }

  if ((await getLeadIntakeMode(String(session.organizationId))) !== 'off'
    && !(await openLeadSession(session._id, String(session.organizationId)))) {
    const continued = await continueInFreshConversation(session, body);
    if ((session as any).skipAiForConsent) (continued.session as any).skipAiForConsent = true;
    triggerWebchatAiReply(continued.session, continued.check, body).catch(() => undefined);
    return res.status(201).json(new ApiResponse(201, {
      message: serializeForVisitor(continued.chatMessage),
      session: { sessionId: String(continued.session._id), token: continued.token },
    }, 'Message sent'));
  }

  const { message, check } = await appendVisitorMessage(session, body);

  triggerWebchatAiReply(session, check, body).catch(() => undefined);

  res.status(201).json(new ApiResponse(201, { message: serializeForVisitor(message) }, 'Message sent'));
});

export const syncVisitorMessages = asyncHandler(async (req: Request, res: Response) => {
  const session = await loadSession(req);

  const filter: Record<string, unknown> = { sessionId: session._id, aiDispatchPending: { $ne: true } };
  const after = req.body?.after ? new Date(String(req.body.after)) : null;
  if (after && !isNaN(after.getTime())) filter.createdAt = { $gt: after };

  const messages = await WebChatMessage.find(filter).sort({ createdAt: 1 }).limit(SYNC_LIMIT).lean();
  const TYPING_WINDOW_MS = 6000;
  const staffTyping = Boolean(
    session.staffTypingAt && Date.now() - new Date(session.staffTypingAt).getTime() < TYPING_WINDOW_MS,
  );

  res.json(
    new ApiResponse(200, {
      messages: messages.map(serializeForVisitor),
      staffTyping,
      continuedByText: Boolean(session.continuedBySmsAt),
      textedTo: session.continuedBySmsAt ? maskPhone(session.visitorPhone || '') : null,
    }, 'Messages synced'),
  );
});

export const pingTyping = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const { leadId } = req.params;

  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');

  await WebChatSession.updateOne(
    { leadId, organizationId: orgId },
    { $set: { staffTypingAt: new Date() } },
  );

  res.json(new ApiResponse(200, null, 'Typing signal sent'));
});

export const getLeadWebChat = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const { leadId } = req.params;

  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');

  const lead = await Lead.findOne({ _id: leadId, organizationId: orgId }).select('_id').lean();
  if (!lead) throw new ApiError(404, 'Lead not found');

  const [messages, session] = await Promise.all([
    WebChatMessage.find({ leadId, organizationId: orgId, aiDispatchPending: { $ne: true } }).sort({ createdAt: 1 }).limit(500).lean(),
    WebChatSession.findOne({ leadId, organizationId: orgId })
      .select('_id organizationId leadId visitorPhone visitorEmail aiPausedAt aiPausedBy aiAutoPausedUntil')
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const contactPolicy = session ? await describeWebchatContactPolicy(session as any) : null;

  res.json(
    new ApiResponse(
      200,
      {
        messages: messages.map(serializeForStaff),
        aiPausedAt: session?.aiPausedAt || null,
        aiPausedBy: session?.aiPausedBy || null,
        aiAutoPausedUntil: session?.aiAutoPausedUntil || null,
        contactPolicy,
      },
      'Web chat fetched',
    ),
  );
});

export const sendStaffMessage = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const { leadId } = req.params;
  const body = validateMessageBody(req.body?.body);

  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');

  const session = await WebChatSession.findOne({ leadId, organizationId: orgId }).sort({ createdAt: -1 });
  if (!session) throw new ApiError(404, 'No web chat found for this lead');
  await assertLeadOpenForManualSend(orgId, leadId);

  const staff = actor(req);
  if (!staff.userId) throw new ApiError(401, 'Please authenticate');
  const replyDecision = await assertWebchatReplyAllowed(session, {
    purpose: 'staff_webchat_reply',
    actor: { kind: 'staff', userId: staff.userId, name: staff.name },
  });
  const message = await WebChatMessage.create({
    organizationId: orgId,
    sessionId: session._id,
    leadId: session.leadId,
    direction: 'outbound',
    body,
    sentBy: { userId: staff.userId, name: staff.name },
  });

  const now = new Date();
  await Promise.all([
    WebChatSession.updateOne({ _id: session._id }, { $set: { lastMessageAt: now } }),
    Lead.updateOne({ _id: session.leadId }, { $set: { 'followUp.lastRepResponseAt': now }, $max: { 'followUp.lastEngagementAt': now } }),
  ]);
  await touchLeadActivity(session.leadId, session.organizationId, now);
  await recordLeadAnswered(session.leadId, session.organizationId, now);

  await recordWebchatExceptionReply(session, replyDecision, {
    actor: { kind: 'staff', userId: staff.userId, name: staff.name },
    purpose: 'staff_webchat_reply',
    messageId: message._id,
  });

  await recordHumanTakeover({
    kind: 'webchat',
    organizationId: orgId,
    sessionId: session._id,
    leadId: session.leadId,
    pausedBy: { userId: staff.userId, name: staff.name },
  });

  const payload = serializeForStaff(message);
  emitToOrg(orgId, 'webchat:message', { leadId: String(session.leadId), message: payload });

  res.status(201).json(new ApiResponse(201, { message: payload }, 'Message sent'));
});

export const pauseWebchatAi = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const { leadId } = req.params;
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');

  const staff = actor(req);
  if (!staff.userId) throw new ApiError(401, 'Please authenticate');
  const session = await WebChatSession.findOneAndUpdate(
    { leadId, organizationId: orgId },
    {
      $set: { aiPausedAt: new Date(), aiPausedBy: { userId: staff.userId, name: staff.name } },
      $unset: { aiAutoPausedUntil: '' },
      $inc: { aiResponseVersion: 1 },
    },
    { new: true },
  );
  if (!session) throw new ApiError(404, 'No web chat found for this lead');
  await recordLeadHandling({ organizationId: orgId, leadId, action: 'took_over', channel: 'webchat', actor: staff });

  emitToOrg(orgId, 'webchat:ai_paused', { leadId: String(leadId), paused: true, pausedBy: staff.name });
  res.json(new ApiResponse(200, { paused: true }, 'AI agent paused for this conversation'));
});

export const resumeWebchatAi = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId);
  const { leadId } = req.params;
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const staff = actor(req);
  if (!staff.userId) throw new ApiError(401, 'Please authenticate');

  const session = await WebChatSession.findOneAndUpdate(
    { leadId, organizationId: orgId },
    { $unset: { aiPausedAt: '', aiPausedBy: '', aiAutoPausedUntil: '', aiHumanAttention: '', aiAttentionPendingIds: '' },
      $inc: { aiResponseVersion: 1 } },
    { new: true },
  );
  if (!session) throw new ApiError(404, 'No web chat found for this lead');
  await recordLeadHandling({ organizationId: orgId, leadId, action: 'resumed', channel: 'webchat', actor: staff });

  emitToOrg(orgId, 'webchat:ai_paused', { leadId: String(leadId), paused: false });
  res.json(new ApiResponse(200, { paused: false }, 'AI agent resumed for this conversation'));
});
