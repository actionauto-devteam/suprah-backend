import mongoose from 'mongoose';
import OrgLeadConfig from '../models/OrgLeadConfig.model';
import Organization from '../models/Organization.model';
import {
  resolveAiAgentSettings,
  generateAlexEmailReply,
  classifyAlexEmailReplySafety,
  selectRelevantKnowledge,
  AiAgentTranscriptEntry,
} from './aiAgent.service';
import { loadReplyKnowledge } from './aiKnowledgeRuntime.service';
import { resolvePinnedVehicleContext, buildVehicleContextNote, formatVehicleLabel } from './vehicleInquiryContext.service';
import { buildContextualFallback } from '../utils/aiFallbackMessage';
import {
  beginAiAttentionCheck,
  finishAiAttentionCheck,
  screenAiHumanAttention,
  claimAiGeneration,
} from './aiHumanAttention.service';
import { addLeadNoteAndNotify } from '../utils/leadNote';
import { writeAiHandoff } from './aiHandoffRouting.service';
import { guessAiHandoffTopic } from '../constants/aiHandoffTopics';
import { sendLeadReplyEmail, fetchGmailThreadMessages } from '../controllers/lead.controller';
import { readLeadEmailThreads } from '../utils/gmailThread';
import { resolveCurrentVehicleAndPrice } from './aiReplyContext.service';
import { describeVehicleInterest } from './vehicleInterest.service';
import { queueShadowDraft, queueShadowAttentionSkip, ShadowDraftSource } from './aiShadowDraft.service';
import { resolveAiChannelMode, decideAiDelivery, assertAiDispatchAllowed, isAttentionScreeningMode } from './aiOperatingMode.service';
import { AiReplySuppressedError } from '../utils/aiReplySuppressed';
import { buildReplyAllowance, validateOutboundEmailMessage } from '../utils/aiOutboundSafety';
export { validateOutboundEmailMessage } from '../utils/aiOutboundSafety';
import logger from '../utils/logger';
import AiAgentLog from '../models/AiAgentLog.model';
import { checkContactForSend, contactRestrictionSkipReason, isContactRestrictedError } from './contactRestriction.service';
import { resolveLeadReplyRecipient } from '../utils/leadReplyRecipient';

const AI_AGENT_ACTOR_ID = 'ai-agent';


async function buildEmailTranscript(lead: any): Promise<AiAgentTranscriptEntry[]> {
  const messages = await readLeadEmailThreads(lead, (threadId) => fetchGmailThreadMessages(String(lead.organizationId), threadId, lead.messageId));
  return messages.slice(-12).map((m: any) => ({
    from: m.direction === 'inbound' ? 'customer' : 'ai',
    body: m.body,
  })) as AiAgentTranscriptEntry[];
}

export async function triggerAiEmailReplyForNewInquiry(orgId: any, lead: any, inquiryText: string): Promise<void> {
  const { resolveSalesRepSettings } = await import('./aiSalesRepSettings.service');
  const salesRep = await resolveSalesRepSettings(orgId).catch(() => null);
  const text = String(inquiryText || '').trim() || (salesRep?.active ? 'New lead just came in.' : '');
  const hasUsablePhone = Boolean(String(lead?.phone || '').replace(/\D/g, '').length >= 7);
  if (!text || !lead?._id || !lead?.email || hasUsablePhone) return;

  let check: any = null;
  let claimedForGen: any = null;

  try {
    const LeadModel = mongoose.model('Lead');
    const claimed = await LeadModel.findOneAndUpdate(
      { _id: lead._id, organizationId: orgId, aiFirstReplyTriggeredAt: null },
      { $set: { aiFirstReplyTriggeredAt: new Date() } },
    );
    if (!claimed) return;

    const { holdAiForActiveRep } = await import('./repActiveHold.service');
    const emailHoldStartedAt = new Date();
    const { captureNeedsReply, restoreNeedsReplyAfterAutomation } = await import('./repActiveHold.service');
    const emailNeedsReplyBefore = await captureNeedsReply(lead._id);
    if (await holdAiForActiveRep({
      organizationId: orgId,
      lead,
      channel: 'email',
      customerWaiting: true,
      sendOneLiner: async (text: string) => {
        const { decideAiDelivery: decideHoldDelivery } = await import('./aiOperatingMode.service');
        const holdDelivery = await decideHoldDelivery({ organizationId: orgId, channel: 'email', workflow: 'email_reply', leadId: lead._id });
        if (holdDelivery.action !== 'send') return false;
        const config = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true }).select('gmailAddress').lean();
        await sendLeadReplyEmail(lead, text, AI_AGENT_ACTOR_ID, String(orgId), [], (config as any)?.gmailAddress, {
          beforeDispatch: emailDispatchGuard(orgId, lead._id),
          requireVerifiedRecipient: true,
        });
        return true;
      },
    }).catch(() => false)) {
      await restoreNeedsReplyAfterAutomation(lead._id, orgId, emailNeedsReplyBefore, emailHoldStartedAt);
      return;
    }

    const { agentName } = await resolveAiAgentSettings(String(orgId));
    const { mode: emailMode } = await resolveAiChannelMode(orgId, 'email');
    if (!isAttentionScreeningMode(emailMode)) return;

    const messageId = new mongoose.Types.ObjectId();
    check = await beginAiAttentionCheck({
      organizationId: String(orgId),
      channel: 'email',
      targetId: String(lead._id),
      messageId: String(messageId),
    });

    const shadowSource: ShadowDraftSource = {
      organizationId: orgId,
      channel: 'email',
      sourceMessageId: String(lead._id),
      sourceMessageModel: 'Lead',
      leadId: lead._id,
      inquiryReceivedAt: lead.createdAt ? new Date(lead.createdAt) : new Date(),
    };

    if (!(await screenAiHumanAttention({ ...check, leadId: String(lead._id), body: text, agentName }))) {
      if (emailMode === 'training') queueShadowAttentionSkip(shadowSource);
      return;
    }

    const delivery = await decideAiDelivery({ organizationId: orgId, channel: 'email', workflow: 'email_reply', leadId: lead._id });
    if (delivery.action !== 'send') {
      await finishAiAttentionCheck(check);
      if (delivery.mode === 'training') queueShadowDraft({ ...shadowSource, lead, inquiryText: text });
      return;
    }

    const restriction = await checkContactForSend({
      organizationId: orgId,
      leadId: lead._id,
      email: lead.email,
      phone: lead.phone,
      customerId: lead.customerId,
    }, { channel: 'email', purpose: 'alex_email_reply', actor: { kind: 'ai', userId: AI_AGENT_ACTOR_ID, name: agentName } });
    if (restriction.status !== 'allowed') {
      await finishAiAttentionCheck(check);
      logger.warn({ leadId: lead._id, status: restriction.status }, '[AiEmailReply] Alex email skipped: customer is not contactable');
      await AiAgentLog.create({
        organizationId: String(orgId),
        channel: 'email',
        leadId: lead._id,
        status: 'skipped',
        failureReason: contactRestrictionSkipReason(restriction),
      }).catch(() => undefined);
      return;
    }

    const recipientConfig = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true }).select('gmailAddress leadSourceEmail').lean();
    if (!resolveLeadReplyRecipient(lead, [(recipientConfig as any)?.gmailAddress, (recipientConfig as any)?.leadSourceEmail])) {
      await finishAiAttentionCheck(check);
      logger.warn({ leadId: lead._id }, '[AiEmailReply] Alex email skipped: no verified customer email');
      await AiAgentLog.create({
        organizationId: String(orgId),
        channel: 'email',
        leadId: lead._id,
        status: 'skipped',
        failureReason: 'no_verified_customer_email',
      }).catch(() => undefined);
      return;
    }

    claimedForGen = await claimAiGeneration(check);
    if (!claimedForGen) return;

    try {
      const [org, priceContext, transcript, vehicleContext] = await Promise.all([
        Organization.findById(orgId).select('name').lean(),
        resolveCurrentVehicleAndPrice(lead),
        buildEmailTranscript(lead),
        resolvePinnedVehicleContext({ organizationId: orgId, lead, email: lead.email }),
      ]);
      const dealerName = (org as any)?.name || 'Your Dealership';
      const vehicleInterest = await describeVehicleInterest(lead, orgId);
      const replyTranscript: AiAgentTranscriptEntry[] = transcript.length ? transcript : [{ from: 'customer', body: text }];
      const knowledgeCandidates = await loadReplyKnowledge({ organizationId: String(orgId), channel: 'email', location: lead.location, transcript: replyTranscript });
      const knowledge = knowledgeCandidates.length
        ? await selectRelevantKnowledge({ candidates: knowledgeCandidates, agentName, dealerName, transcript: replyTranscript, channel: 'email', phone: lead.phone })
        : [];
      const allowance = buildReplyAllowance({ moneyNotes: [], approvedAnswers: knowledge.map((entry) => entry.answer) });

      const generation = await generateAlexEmailReply({
        agentName,
        dealerName,
        customerFirstName: lead.firstName,
        leadVehicleInterest: vehicleInterest,
        transcript: replyTranscript,
        isFirstReply: true,
        confirmedPrice: priceContext?.price,
        confirmedPreviousPrice: priceContext?.previousPrice,
        approvedAmounts: allowance?.amounts,
        knowledge,
        vehicleContextNote: buildVehicleContextNote(vehicleContext),
      });

      const customerName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || 'A customer';

      const sendFallback = async (reason: string) => {
        const fallbackConfig = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true }).select('gmailAddress').lean();
        const fallback = buildContextualFallback({
          transcript: transcript.length ? transcript : [{ from: 'customer', body: text }],
          vehicleLabel: formatVehicleLabel(lead.vehicle) || undefined,
        });
        await sendLeadReplyEmail(lead, fallback.text, AI_AGENT_ACTOR_ID, String(orgId), [], (fallbackConfig as any)?.gmailAddress, {
          beforeDispatch: emailDispatchGuard(orgId, lead._id),
          requireVerifiedRecipient: true,
        });
        await writeAiHandoff({
          organizationId: String(orgId),
          leadId: String(lead._id),
          channel: 'email',
          reason,
          topic: guessAiHandoffTopic(text),
          agentName,
          customerName,
          assignedTo: lead.assignedTo,
        }).catch((err) => logger.error({ err, leadId: lead._id }, '[AiEmailReply] fallback handoff failed'));
      };

      if (!generation.text) {
        logger.warn({ leadId: lead._id, error: generation.error }, '[AiEmailReply] Generation returned no usable text, sending fallback');
        await sendFallback(generation.error || `${agentName} could not generate a reply`);
        await finishAiAttentionCheck(check);
        return;
      }

      const latestCustomerText = [...replyTranscript].reverse().find((entry) => entry.from === 'customer')?.body || text;
      const { guardCustomerOutboundText, withheldHistoryNote, customerAskedForCarfax, carfaxLinkFromVehicle } = await import('../utils/aiCustomerOutboundGuard');
      const guarded = guardCustomerOutboundText(generation.text || '', {
        customerText: latestCustomerText,
        carfaxLink: carfaxLinkFromVehicle(priceContext?.vehicle),
      });
      if (guarded.withheldDetails.length) {
        await addLeadNoteAndNotify({
          organizationId: String(orgId),
          leadId: String(lead._id),
          text: withheldHistoryNote(guarded.withheldDetails),
          authorType: 'ai',
          authorName: agentName,
        }).catch((err) => logger.error({ err, leadId: lead._id }, '[AiEmailReply] withheld-history note failed'));
      }
      if (guarded.action === 'hold') {
        await sendFallback('Held internal or unprompted history content for a rep');
        await finishAiAttentionCheck(check);
        return;
      }
      if (guarded.action === 'strip') generation.text = guarded.text;

      const allowedPrices = [priceContext?.price, priceContext?.previousPrice].filter((v): v is number => typeof v === 'number');
      const emailAllowance = customerAskedForCarfax(latestCustomerText)
        ? { ...(allowance || { notes: [], amounts: [], keys: [], reasons: [] }), domains: Array.from(new Set([...(allowance?.domains || []), 'carfax.com'])) }
        : allowance;
      const deterministic = validateOutboundEmailMessage(generation.text, allowedPrices, emailAllowance);
      const classifierVerdict = deterministic.ok ? await classifyAlexEmailReplySafety(generation.text, undefined, emailAllowance) : 'UNSAFE';

      if (!deterministic.ok || classifierVerdict !== 'SAFE') {
        logger.warn({ leadId: lead._id, reasons: deterministic.reasons, classifierVerdict }, '[AiEmailReply] Generated reply blocked by safety checks, sending fallback');
        await sendFallback(deterministic.reasons.join(', ') || 'reply failed a safety check');
        await finishAiAttentionCheck(check);
        return;
      }

      const config = await OrgLeadConfig.findOne({ organizationId: orgId, isActive: true }).select('gmailAddress').lean();
      await sendLeadReplyEmail(lead, generation.text, AI_AGENT_ACTOR_ID, String(orgId), [], (config as any)?.gmailAddress, {
        beforeDispatch: emailDispatchGuard(orgId, lead._id),
        requireVerifiedRecipient: true,
      });

      if (generation.handoffReason) {
        await writeAiHandoff({
          organizationId: String(orgId),
          leadId: String(lead._id),
          channel: 'email',
          reason: generation.handoffReason,
          topic: generation.handoffTopic,
          agentName,
          customerName,
          assignedTo: lead.assignedTo,
        }).catch((err) => logger.error({ err, leadId: lead._id }, '[AiEmailReply] handoff failed'));
      } else if (generation.milestoneNote) {
        const { decideAiInternalNote } = await import('../utils/aiInternalNotePolicy');
        const decision = decideAiInternalNote(generation.milestoneNote, { agentName, kind: 'milestone' });
        if (decision.keep) {
          await addLeadNoteAndNotify({
            organizationId: String(orgId),
            leadId: String(lead._id),
            text: decision.text,
            authorType: 'ai',
            authorName: agentName,
            milestone: true,
          }).catch((err) => {
            logger.error({ err, leadId: lead._id }, '[AiEmailReply] milestone note failed');
          });
        }
      }

      await finishAiAttentionCheck(check);
    } finally {
      await mongoose.model('Lead').updateOne(
        { _id: lead._id, organizationId: orgId, aiGeneratingAt: claimedForGen?.aiGeneratingAt },
        { $unset: { aiGeneratingAt: '' } },
      ).catch(() => undefined);
    }
  } catch (err) {
    if (err instanceof AiReplySuppressedError) {
      if (check) await finishAiAttentionCheck(check).catch(() => undefined);
      logger.info({ leadId: lead?._id }, '[AiEmailReply] AI email suppressed before dispatch');
      return;
    }
    if (isContactRestrictedError(err)) {
      if (check) await finishAiAttentionCheck(check).catch(() => undefined);
      logger.warn({ leadId: lead?._id, restricted: err.restricted }, '[AiEmailReply] Alex email blocked at dispatch: customer is not contactable');
      if (lead?._id) {
        await AiAgentLog.create({
          organizationId: String(orgId),
          channel: 'email',
          leadId: lead._id,
          status: 'skipped',
          failureReason: err.skipReason,
        }).catch(() => undefined);
      }
      return;
    }
    logger.error({ err, leadId: lead?._id }, '[AiEmailReply] triggerAiEmailReplyForNewInquiry failed');
  }
}

function emailDispatchGuard(orgId: any, leadId: any) {
  return async () => {
    await assertAiDispatchAllowed({ organizationId: orgId, channel: 'email', workflow: 'email_reply', leadId });
  };
}
