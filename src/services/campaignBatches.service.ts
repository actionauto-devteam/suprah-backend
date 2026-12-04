import { Model } from 'mongoose';
import Lead from '../models/lead.model';
import { countedLeadFilter } from '../constants/leadStatus';
import { MAX_CAMPAIGN_RECIPIENTS, emailDedupeKey, phoneDedupeKey, uniqueBy } from '../constants/campaignBatches';
import { nextSendingDayStart } from '../utils/sendingWindow';

export async function uniqueAudienceSize(
  query: Record<string, unknown>,
  field: 'phone' | 'email',
  total: number,
): Promise<number> {
  if (total <= 0) return 0;
  if (total > MAX_CAMPAIGN_RECIPIENTS) return MAX_CAMPAIGN_RECIPIENTS;
  const rows: any[] = await Lead.find(query).select(field).lean();
  const keyOf = field === 'phone' ? (row: any) => phoneDedupeKey(row.phone) : (row: any) => emailDedupeKey(row.email);
  return uniqueBy(rows, keyOf).length;
}

export function isBatchedCampaign(campaign: any): boolean {
  return Number(campaign?.batchCount || 1) > 1;
}

export function currentBatchOf(campaign: any): number {
  return Math.max(1, Number(campaign?.currentBatch || 1));
}

export function campaignDiscoveryFilter(now: Date): Record<string, unknown> {
  return {
    $or: [
      { status: 'queued' },
      { status: 'sending', nextBatchAt: { $not: { $gt: now } } },
      { status: 'scheduled', scheduledAt: { $lte: now } },
    ],
  };
}

export function pendingRecipientFilter(campaign: any): Record<string, unknown> {
  return {
    campaignId: campaign._id,
    status: 'pending',
    ...(isBatchedCampaign(campaign) ? { batchNumber: { $lte: currentBatchOf(campaign) } } : {}),
  };
}

export async function releaseWaitingBatch(model: Model<any>, sending: any, now: Date): Promise<any | null> {
  if (!sending || !sending.nextBatchAt) return sending;
  if (new Date(sending.nextBatchAt).getTime() > now.getTime()) return null;
  const released = await model.findOneAndUpdate(
    { _id: sending._id, status: 'sending', nextBatchAt: { $lte: now } },
    { $inc: { currentBatch: 1 }, $unset: { nextBatchAt: 1 } },
    { new: true },
  );
  return released || model.findOne({ _id: sending._id, status: 'sending', nextBatchAt: null });
}

export async function waitForNextBatchWhenDone(
  model: Model<any>,
  recipientModel: Model<any>,
  campaign: any,
  openStatuses: string[],
  now: Date = new Date(),
): Promise<boolean> {
  if (!isBatchedCampaign(campaign)) return false;
  const current = currentBatchOf(campaign);
  if (current >= Number(campaign.batchCount)) return false;
  const left = await recipientModel.countDocuments({
    campaignId: campaign._id,
    status: { $in: openStatuses },
    batchNumber: { $lte: current },
  });
  if (left > 0) return false;
  const last: any = await recipientModel.findOne({ campaignId: campaign._id, batchNumber: current })
    .sort({ updatedAt: -1 })
    .select('updatedAt')
    .lean();
  const lastAt = last?.updatedAt ? new Date(last.updatedAt).getTime() : NaN;
  const finishedAt = Number.isFinite(lastAt) && lastAt < now.getTime() ? new Date(lastAt) : now;
  const waiting = await model.updateOne(
    { _id: campaign._id, status: 'sending', currentBatch: current, nextBatchAt: null },
    { $set: { nextBatchAt: nextSendingDayStart(finishedAt) } },
  );
  return waiting.modifiedCount > 0;
}

export async function leadsStillInAudience(campaign: any, recipients: Array<{ leadId?: unknown }>): Promise<Set<string> | null> {
  if (!isBatchedCampaign(campaign)) return null;
  const leadIds = recipients.map((recipient) => recipient.leadId).filter(Boolean);
  if (!leadIds.length) return null;
  const statuses = Array.isArray(campaign.audienceStatuses) ? campaign.audienceStatuses.filter(Boolean) : [];
  const leads: any[] = await Lead.find({
    _id: { $in: leadIds },
    organizationId: campaign.organizationId,
    ...countedLeadFilter(),
    ...(statuses.length ? { status: { $in: statuses } } : {}),
  }).select('_id').lean();
  return new Set(leads.map((lead) => String(lead._id)));
}
