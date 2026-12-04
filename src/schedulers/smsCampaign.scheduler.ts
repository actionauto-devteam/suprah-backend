import cron from 'node-cron';
import SmsCampaign from '../models/SmsCampaign.model';
import SmsCampaignRecipient from '../models/SmsCampaignRecipient.model';
import { sendStaffAttributedSms } from '../services/communication.service';
import { stampLeadCampaign } from '../utils/leadActivity';
import { isWithinSendingHours } from '../utils/sendingWindow';
import logger from '../utils/logger';
import { isSmsDestinationError } from '../utils/smsDestination';
import { isDoNotContactError } from '../services/contactRestriction.service';
import {
  campaignDiscoveryFilter,
  leadsStillInAudience,
  pendingRecipientFilter,
  releaseWaitingBatch,
  waitForNextBatchWhenDone,
} from '../services/campaignBatches.service';
import { LEFT_AUDIENCE_REASON, campaignSendsPerTick } from '../constants/campaignBatches';

const CRON_SCHEDULE = process.env.SMS_CAMPAIGN_CRON || '* * * * *';
const BATCH_PER_TICK = campaignSendsPerTick('sms');
const ACTIVE_CAMPAIGN_LIMIT = 5;

interface CampaignSweepStats {
  campaignsProcessed: number;
  sent: number;
  failed: number;
  skipped: number;
}

async function claimCampaignForSending(campaignId: any): Promise<any | null> {
  const now = new Date();

  const freshlyClaimed = await SmsCampaign.findOneAndUpdate(
    {
      _id: campaignId,
      $or: [
        { status: 'queued' },
        { status: 'scheduled', scheduledAt: { $lte: now } },
      ],
    },
    { $set: { status: 'sending', startedAt: now } },
    { new: true },
  );
  if (freshlyClaimed) return freshlyClaimed;

  const sending = await SmsCampaign.findOne({ _id: campaignId, status: 'sending' });
  return releaseWaitingBatch(SmsCampaign, sending, now);
}

async function processCampaign(campaign: any, budget: number): Promise<number> {
  if (budget <= 0) return 0;

  const active = await claimCampaignForSending(campaign._id);
  if (!active) return 0;

  const recipients = await SmsCampaignRecipient.find(pendingRecipientFilter(active))
    .limit(budget)
    .lean();
  const inAudience = await leadsStillInAudience(active, recipients as any[]);

  let spent = 0;

  for (const recipient of recipients as any[]) {
    if (inAudience && !inAudience.has(String(recipient.leadId))) {
      const left = await SmsCampaignRecipient.updateOne(
        { _id: recipient._id, status: 'pending' },
        { $set: { status: 'skipped', failureReason: LEFT_AUDIENCE_REASON } },
      );
      if (left.modifiedCount > 0) await SmsCampaign.updateOne({ _id: campaign._id }, { $inc: { skippedCount: 1 } });
      continue;
    }

    const claimed = await SmsCampaignRecipient.findOneAndUpdate(
      { _id: recipient._id, status: 'pending' },
      { $set: { status: 'sent', sentAt: new Date() } },
      { new: false },
    );
    if (!claimed) continue;
    spent += 1;

    try {
      const delivered = await sendStaffAttributedSms({
        orgId: campaign.organizationId,
        toPhone: recipient.phone,
        body: campaign.message,
        leadId: recipient.leadId,
        customerName: recipient.customerName,
        actor: { userId: String(campaign.createdBy), name: campaign.createdByName || 'Staff' },
      });

      if (delivered) {
        await SmsCampaignRecipient.updateOne(
          { _id: recipient._id },
          {
            $set: {
              providerMessageId: delivered.message?.providerMessageId,
              deliveryStatus: 'accepted',
              deliveryStatusUpdatedAt: new Date(),
            },
          },
        );
        await SmsCampaign.updateOne({ _id: campaign._id }, { $inc: { sentCount: 1 } });
        await stampLeadCampaign(recipient.leadId, 'sms_campaign');
      } else {
        await SmsCampaignRecipient.updateOne(
          { _id: recipient._id },
          { $set: { status: 'skipped', failureReason: 'Customer opted out of SMS' } },
        );
        await SmsCampaign.updateOne({ _id: campaign._id }, { $inc: { skippedCount: 1 } });
      }
    } catch (err) {
      if (isSmsDestinationError(err)) {
        await SmsCampaignRecipient.updateOne(
          { _id: recipient._id },
          { $set: { status: 'skipped', failureReason: err.message }, $unset: { sentAt: 1 } },
        );
        await SmsCampaign.updateOne({ _id: campaign._id }, { $inc: { skippedCount: 1 } });
        logger.warn({ campaignId: campaign._id, recipientId: recipient._id, reason: err.reason }, '[SmsCampaign] Recipient skipped: phone number cannot be texted');
        continue;
      }
      if (isDoNotContactError(err)) {
        await SmsCampaignRecipient.updateOne(
          { _id: recipient._id },
          { $set: { status: 'skipped', failureReason: err.message }, $unset: { sentAt: 1 } },
        );
        await SmsCampaign.updateOne({ _id: campaign._id }, { $inc: { skippedCount: 1 } });
        logger.warn({ campaignId: campaign._id, recipientId: recipient._id }, '[SmsCampaign] Recipient skipped: customer is marked Do Not Contact');
        continue;
      }
      await SmsCampaignRecipient.updateOne(
        { _id: recipient._id },
        { $set: { status: 'failed', failureReason: String((err as any)?.message || err).slice(0, 500) } },
      );
      await SmsCampaign.updateOne({ _id: campaign._id }, { $inc: { failedCount: 1 } });
      logger.error({ err, campaignId: campaign._id, recipientId: recipient._id }, '[SmsCampaign] Send failed');
    }
  }

  const remaining = await SmsCampaignRecipient.countDocuments({
    campaignId: campaign._id,
    status: 'pending',
  });
  if (remaining === 0) {
    await SmsCampaign.updateOne(
      { _id: campaign._id, status: { $in: ['queued', 'sending'] } },
      { $set: { status: 'completed', completedAt: new Date() } },
    );
  } else {
    await waitForNextBatchWhenDone(SmsCampaign, SmsCampaignRecipient, active, ['pending']);
  }

  return spent;
}

export async function runSmsCampaignSweep(): Promise<CampaignSweepStats> {
  const stats: CampaignSweepStats = { campaignsProcessed: 0, sent: 0, failed: 0, skipped: 0 };
  if (!isWithinSendingHours(new Date())) return stats;

  const now = new Date();
  const campaigns = await SmsCampaign.find(campaignDiscoveryFilter(now))
    .sort({ createdAt: 1 })
    .limit(ACTIVE_CAMPAIGN_LIMIT)
    .lean();

  let budget = BATCH_PER_TICK;
  for (const campaign of campaigns) {
    if (budget <= 0) break;
    const spent = await processCampaign(campaign, budget);
    budget -= spent;
    stats.campaignsProcessed += 1;
  }

  return stats;
}

export function initSmsCampaignScheduler(): void {
  if (process.env.SMS_CAMPAIGN_ENABLED !== 'true') {
    logger.info('[SmsCampaign] Disabled. Set SMS_CAMPAIGN_ENABLED=true to enable');
    return;
  }

  runSmsCampaignSweep().catch((err) => logger.error(err, '[SmsCampaign] Startup sweep failed'));

  cron.schedule(CRON_SCHEDULE, async () => {
    try {
      const stats = await runSmsCampaignSweep();
      if (stats.campaignsProcessed > 0) {
        logger.info(stats, '[SmsCampaign] Sweep complete');
      }
    } catch (err) {
      logger.error(err, '[SmsCampaign] Sweep failed');
    }
  });

  logger.info(`[SmsCampaign] Initialized. Schedule: ${CRON_SCHEDULE}, batch per tick: ${BATCH_PER_TICK}`);
}
