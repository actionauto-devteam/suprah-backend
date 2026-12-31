import mongoose from 'mongoose';
import SmsOptOut from '../models/SmsOptOut.model';
import { Conversation } from '../models/communication.model';

function LeadModel() {
  return mongoose.models.Lead || require('../models/lead.model').default;
}

function DealDeskDealModel() {
  return mongoose.models.DealDeskDeal || require('../models/DealDeskDeal.model').default;
}

import { ACTIVE_STAGES } from './dealDesk/constants';
import { isWithinSendingHours } from '../utils/sendingWindow';
import { checkContactForSend } from './contactRestriction.service';
import { resolveSalesRepSettings } from './aiSalesRepSettings.service';
import logger from '../utils/logger';

export interface AutomatedTextGateResult {
  ok: boolean;
  reason?: string;
  code?:
    | 'sales_rep_off'
    | 'paused'
    | 'opted_out'
    | 'restricted'
    | 'open_deal'
    | 'quiet_hours'
    | 'consent'
    | 'duplicate'
    | 'missing_lead';
}

const INBOUND_LOCK_MS = 20_000;
const PROACTIVE_LOCK_MS = 24 * 60 * 60 * 1000;

function orgIdVariants(organizationId: unknown): any[] {
  const value = String(organizationId || '');
  return mongoose.isValidObjectId(value) ? [value, new mongoose.Types.ObjectId(value)] : [value];
}

function normalizePhone(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return String(phone || '').trim();
}

/**
 * Proactive/unsolicited texts require a granted SMS consent record.
 * Replies to a customer who texted first do not need prior opt-in.
 */
export async function checkTextConsentIfPresent(
  lead: any,
  opts: { proactive: boolean; organizationId?: any; phone?: string | null },
): Promise<boolean> {
  if (!opts.proactive) return true;
  const { hasActiveSmsConsent } = await import('./smsConsent');
  return hasActiveSmsConsent(opts.organizationId || lead?.organizationId, opts.phone || lead?.phone);
}

export async function leadHasOpenDealDeskDeal(organizationId: any, leadId: any): Promise<boolean> {
  if (!leadId) return false;
  const leadKey = mongoose.isValidObjectId(leadId) ? new mongoose.Types.ObjectId(String(leadId)) : leadId;
  const found = await DealDeskDealModel().exists({
    organizationId,
    'customer.leadId': leadKey,
    stage: { $in: ACTIVE_STAGES },
    'dead.at': null, 'duplicateOf.at': null,
  });
  return Boolean(found);
}

async function conversationPaused(organizationId: any, phone?: string | null, leadId?: any): Promise<boolean> {
  if (!phone) return false;
  const conversation: any = await Conversation.findOne({
    orgId: { $in: orgIdVariants(organizationId) },
    customerPhone: phone,
  })
    .select('leadId aiPausedAt aiHumanAttention aiAutoPausedUntil')
    .lean();
  if (!conversation) return false;
  if (conversation.leadId && leadId && String(conversation.leadId) !== String(leadId)) return true;
  if (conversation.aiPausedAt || conversation.aiHumanAttention) return true;
  if (conversation.aiAutoPausedUntil && new Date(conversation.aiAutoPausedUntil) > new Date()) return true;
  return false;
}

export async function canSendAutomatedText(
  lead: any,
  opts: { proactive: boolean; organizationId?: any; phone?: string | null; now?: Date; skipSalesRepSwitch?: boolean; channel?: 'sms' | 'webchat' },
): Promise<AutomatedTextGateResult> {
  if (!lead?._id) return { ok: false, reason: 'Lead is missing', code: 'missing_lead' };

  const organizationId = opts.organizationId || lead.organizationId;
  const phone = opts.phone || lead.phone;
  const now = opts.now || new Date();

  if (!opts.skipSalesRepSwitch) {
    const settings = await resolveSalesRepSettings(organizationId);
    if (!settings.active) return { ok: false, reason: 'Sales rep is off', code: 'sales_rep_off' };
  }

  if (lead.aiPausedAt) return { ok: false, reason: 'AI is paused on this lead', code: 'paused' };
  if (await conversationPaused(organizationId, phone, lead._id)) {
    return { ok: false, reason: 'AI conversation is currently paused', code: 'paused' };
  }

  const channel = opts.channel || 'sms';
  if (channel === 'sms' && phone) {
    const opted: any = await SmsOptOut.findOne({ organizationId: String(organizationId), phone: normalizePhone(phone) })
      .select('optedOut')
      .lean();
    if (opted?.optedOut) return { ok: false, reason: 'Customer opted out of SMS', code: 'opted_out' };
  }

  if (channel === 'sms') {
    const restriction = await checkContactForSend(
      {
        organizationId,
        phone,
        email: lead.email,
        leadId: lead._id,
        customerId: lead.customerId,
      },
      { channel: 'sms', purpose: opts.proactive ? 'ai_follow_up' : 'alex_sms_reply', actor: { kind: 'ai', userId: 'ai-agent', name: 'Alex' } },
    );
    if (restriction.status !== 'allowed') {
      return { ok: false, reason: 'Customer is not contactable', code: 'restricted' };
    }
  }

  if (await leadHasOpenDealDeskDeal(organizationId, lead._id)) {
    return { ok: false, reason: 'Lead is attached to an open Deal Desk deal', code: 'open_deal' };
  }

  if (opts.proactive && !isWithinSendingHours(now)) {
    return { ok: false, reason: 'Outside proactive sending hours', code: 'quiet_hours' };
  }

  if (opts.proactive && channel === 'sms') {
    const consented = await checkTextConsentIfPresent(lead, { proactive: true, organizationId, phone });
    if (!consented) return { ok: false, reason: 'Customer has not consented to texts', code: 'consent' };
  }

  return { ok: true };
}

export async function claimAutomatedOutreachLock(leadId: any, proactive: boolean, now = new Date()): Promise<boolean> {
  const windowMs = proactive ? PROACTIVE_LOCK_MS : INBOUND_LOCK_MS;
  const staleBefore = new Date(now.getTime() - windowMs);
  const claimed = await LeadModel().findOneAndUpdate(
    {
      _id: leadId,
      $or: [
        { 'followUp.lastAutomatedOutreachAt': null },
        { 'followUp.lastAutomatedOutreachAt': { $exists: false } },
        { 'followUp.lastAutomatedOutreachAt': { $lte: staleBefore } },
      ],
    },
    { $set: { 'followUp.lastAutomatedOutreachAt': now } },
    { new: true, timestamps: false },
  );
  return Boolean(claimed);
}

export async function noteOpenDealInternalOnly(input: {
  organizationId: any;
  lead: any;
  agentName: string;
  reason: string;
}): Promise<void> {
  try {
    const { writeAiHandoff } = await import('./aiHandoffRouting.service');
    const customerName = [input.lead?.firstName, input.lead?.lastName].filter(Boolean).join(' ').trim() || 'A customer';
    await writeAiHandoff({
      organizationId: String(input.organizationId),
      leadId: String(input.lead._id),
      channel: 'sms',
      reason: input.reason,
      agentName: input.agentName,
      customerName,
      assignedTo: input.lead?.assignedTo,
    });
  } catch (err) {
    logger.error({ err, leadId: input.lead?._id }, '[AiSalesRep] Open-deal internal nudge failed');
  }
}
