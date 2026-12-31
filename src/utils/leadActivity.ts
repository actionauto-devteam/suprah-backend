import mongoose from 'mongoose';
import { emitToOrg } from './socketEmitter';
import { matchableIdentityPhone } from './contactIdentity';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { isAutomatedActor } from './conversationOwnership';

/** AI, system, and automation senders must not clear a lead's needs-reply flag. */
/** AI_NEEDS_REPLY_GUARD_ENABLED: default on; "false" restores the pre-guard sender check. */
function needsReplyGuardOn(): boolean {
  const raw = process.env.AI_NEEDS_REPLY_GUARD_ENABLED;
  if (raw == null || String(raw).trim() === '') return true;
  return !['false', '0', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

export function senderClearsNeedsReply(userId: unknown): boolean {
  const id = String(userId || '').trim();
  if (!id) return false;
  if (isAutomatedActor(id)) return false;
  if (!needsReplyGuardOn()) return true;
  // Only a signed-in team member (a Mongo user id) counts as a human reply.
  // Other non-human senders, such as the external-rep API, must not clear it.
  return mongoose.isValidObjectId(id);
}

export const LEAD_CAMPAIGN_FIELDS = {
  price_drop: 'campaignSentAt.priceDrop',
  reengagement: 'campaignSentAt.reengagement',
  sms_campaign: 'campaignSentAt.smsCampaign',
  email_campaign: 'campaignSentAt.emailCampaign',
} as const;

export type LeadCampaignKind = keyof typeof LEAD_CAMPAIGN_FIELDS;

export async function stampLeadCampaign(leadId: unknown, kind: LeadCampaignKind, at?: Date | string | null): Promise<void> {
  const id = leadId ? String((leadId as any)?._id ?? leadId) : '';
  const field = LEAD_CAMPAIGN_FIELDS[kind];
  if (!field || !mongoose.isValidObjectId(id)) return;
  const when = at ? new Date(at) : new Date();
  const stamp = Number.isNaN(when.getTime()) ? new Date() : when;
  try {
    await mongoose.model('Lead').updateOne({ _id: id }, { $max: { [field]: stamp } });
  } catch {
    return;
  }
}

export async function touchLeadActivity(leadId: unknown, organizationId?: unknown, at?: Date | string | null): Promise<void> {
  const id = leadId ? String((leadId as any)?._id ?? leadId) : '';
  if (!mongoose.isValidObjectId(id)) return;
  const when = at ? new Date(at) : new Date();
  const stamp = Number.isNaN(when.getTime()) ? new Date() : when;
  try {
    const result = await mongoose.model('Lead').updateOne({ _id: id }, { $max: { 'followUp.lastActivityAt': stamp } });
    if (result.modifiedCount && organizationId) emitToOrg(String(organizationId), 'lead:update', { leadId: id });
  } catch {
    return;
  }
}

function leadIdOf(leadId: unknown): string {
  const id = leadId ? String((leadId as any)?._id ?? leadId) : '';
  return mongoose.isValidObjectId(id) ? id : '';
}

function stampOf(at?: Date | string | null): Date {
  const when = at ? new Date(at) : new Date();
  return Number.isNaN(when.getTime()) ? new Date() : when;
}

export async function touchLeadEngagement(leadId: unknown, at: Date | string | null = new Date()): Promise<void> {
  const id = leadIdOf(leadId);
  if (!id) return;
  try {
    await mongoose.model('Lead').updateOne(
      { _id: id },
      { $max: { 'followUp.lastEngagementAt': stampOf(at) } },
      { timestamps: false },
    );
  } catch {
    return;
  }
}

export async function markLeadAwaitingReply(
  leadId: unknown,
  at?: Date | string | null,
  organizationId?: unknown,
  always = false,
): Promise<void> {
  const id = leadIdOf(leadId);
  if (!id) return;
  const stamp = stampOf(at);
  try {
    const marked = await mongoose.model('Lead').updateOne(
      always
        ? { _id: id }
        : {
            _id: id,
            $and: [
              { $or: [{ 'followUp.lastAnsweredAt': null }, { 'followUp.lastAnsweredAt': { $lt: stamp } }] },
              { $or: [{ 'followUp.lastRepResponseAt': null }, { 'followUp.lastRepResponseAt': { $lt: stamp } }] },
            ],
          },
      { $min: { 'followUp.awaitingReplySince': stamp } },
      { timestamps: false },
    );
    if (marked.modifiedCount && organizationId) emitToOrg(String(organizationId), 'lead:update', { leadId: id });
  } catch {
    return;
  }
}

export async function moveLeadAwaitingReply(fromLeadIds: unknown[], toLeadId: unknown, organizationId?: unknown): Promise<void> {
  const from = fromLeadIds.map(leadIdOf).filter(Boolean);
  const to = leadIdOf(toLeadId);
  if (!from.length || !to) return;
  try {
    const LeadModel = mongoose.model('Lead');
    const waiting: any[] = await LeadModel.find({ _id: { $in: from }, 'followUp.awaitingReplySince': { $ne: null } })
      .select('followUp.awaitingReplySince')
      .lean();
    const times = waiting
      .map((lead) => new Date(lead?.followUp?.awaitingReplySince).getTime())
      .filter((time) => Number.isFinite(time));
    if (!times.length) return;
    await LeadModel.updateMany(
      { _id: { $in: waiting.map((lead) => lead._id) } },
      { $unset: { 'followUp.awaitingReplySince': 1 } },
      { timestamps: false },
    );
    await markLeadAwaitingReply(to, new Date(Math.min(...times)), organizationId);
  } catch {
    return;
  }
}

export async function clearLeadAwaitingReply(leadId: unknown, organizationId?: unknown, handledAt?: Date | null): Promise<boolean> {
  const id = leadIdOf(leadId);
  if (!id) return false;
  try {
    const cleared = await mongoose.model('Lead').updateOne(
      { _id: id, 'followUp.awaitingReplySince': { $ne: null } },
      {
        $unset: { 'followUp.awaitingReplySince': 1 },
        ...(handledAt ? { $max: { 'followUp.lastAnsweredAt': stampOf(handledAt) } } : {}),
      },
      { timestamps: false },
    );
    if (cleared.modifiedCount && organizationId) emitToOrg(String(organizationId), 'lead:update', { leadId: id });
    return cleared.modifiedCount > 0;
  } catch {
    return false;
  }
}

export async function recordLeadAnswered(leadId: unknown, organizationId?: unknown, at?: Date | string | null): Promise<void> {
  const id = leadIdOf(leadId);
  if (!id) return;
  const stamp = stampOf(at);
  try {
    const LeadModel = mongoose.model('Lead');
    await LeadModel.updateOne({ _id: id }, { $max: { 'followUp.lastAnsweredAt': stamp } }, { timestamps: false });
    const cleared = await LeadModel.updateOne(
      {
        _id: id,
        'followUp.awaitingReplySince': { $ne: null },
        $or: [{ 'followUp.lastCustomerActivityAt': { $lte: stamp } }, { 'followUp.lastCustomerActivityAt': null }],
      },
      { $unset: { 'followUp.awaitingReplySince': 1 } },
      { timestamps: false },
    );
    if (cleared.modifiedCount && organizationId) emitToOrg(String(organizationId), 'lead:update', { leadId: id });
  } catch {
    return;
  }
}

export async function recordPhoneAnswered(phone: unknown, organizationId: unknown, at?: Date | string | null): Promise<void> {
  const normalizedPhone = matchableIdentityPhone(phone);
  const orgId = String(organizationId ?? '');
  if (!normalizedPhone || !mongoose.isValidObjectId(orgId)) return;
  const stamp = stampOf(at);
  try {
    const LeadModel = mongoose.model('Lead');
    const waiting = {
      organizationId: orgId,
      normalizedPhone,
      status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
      'combinedInto.leadId': { $exists: false },
      'followUp.awaitingReplySince': { $lte: stamp },
      $or: [{ 'followUp.lastCustomerActivityAt': { $lte: stamp } }, { 'followUp.lastCustomerActivityAt': null }],
    };
    const leads: any[] = await LeadModel.find(waiting).select('_id').limit(50).lean();
    if (!leads.length) return;
    const cleared = await LeadModel.updateMany(
      { ...waiting, _id: { $in: leads.map((lead) => lead._id) } },
      { $unset: { 'followUp.awaitingReplySince': 1 }, $max: { 'followUp.lastAnsweredAt': stamp } },
      { timestamps: false },
    );
    if (!cleared.modifiedCount) return;
    for (const lead of leads) emitToOrg(orgId, 'lead:update', { leadId: String(lead._id) });
  } catch {
    return;
  }
}
