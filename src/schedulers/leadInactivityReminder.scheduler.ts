import cron from 'node-cron';
import Lead from '../models/lead.model';
import { notifyLeadPeople } from '../services/leadNoticeRouting.service';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { isWithinSendingHours } from '../utils/sendingWindow';
import logger from '../utils/logger';

const CRON_SCHEDULE = process.env.LEAD_REMINDER_CRON || '0 */2 * * *';
const INACTIVITY_HOURS = parseInt(process.env.LEAD_INACTIVITY_HOURS || '4');
const REMINDER_INTERVAL_HOURS = parseInt(process.env.LEAD_REMINDER_INTERVAL_HOURS || '6');
const MAX_REMINDERS = parseInt(process.env.LEAD_MAX_REMINDERS || '3');
const WAIT_LOOKBACK_HOURS = 48;
const BATCH_LIMIT = 200;
const HOUR_MS = 60 * 60 * 1000;

interface ReminderStats {
  leadsScanned: number;
  remindersSent: number;
  errors: number;
}

function waitingLeadsQuery(now: Date) {
  const waitedLongEnough = { $lte: new Date(now.getTime() - INACTIVITY_HOURS * HOUR_MS), $gte: new Date(now.getTime() - WAIT_LOOKBACK_HOURS * HOUR_MS) };
  return {
    $and: [
      { 'combinedInto.leadId': { $exists: false } },
      {
        $or: [
          { status: { $nin: LIFECYCLE_TERMINAL_STATUSES }, 'followUp.awaitingReplySince': waitedLongEnough },
          {
            status: 'New',
            'followUp.awaitingReplySince': null,
            'followUp.lastRepResponseAt': null,
            'followUp.lastAnsweredAt': null,
            createdAt: waitedLongEnough,
          },
        ],
      },
      {
        $or: [
          { 'followUp.lastReminderSentAt': null },
          { 'followUp.lastReminderSentAt': { $lte: new Date(now.getTime() - REMINDER_INTERVAL_HOURS * HOUR_MS) } },
        ],
      },
      {
        $or: [
          { 'followUp.reminderCount': { $lt: MAX_REMINDERS } },
          { 'followUp.reminderCount': { $exists: false } },
          { $expr: { $lt: ['$followUp.lastReminderSentAt', { $ifNull: ['$followUp.awaitingReplySince', '$createdAt'] }] } },
        ],
      },
    ],
  };
}

export async function runLeadInactivityCheck(now: Date = new Date()): Promise<ReminderStats> {
  if (!isWithinSendingHours(now)) return { leadsScanned: 0, remindersSent: 0, errors: 0 };

  const staleLeads = await Lead.find(waitingLeadsQuery(now))
    .select('_id organizationId assignedTo firstName lastName email followUp createdAt')
    .limit(BATCH_LIMIT)
    .lean();

  let remindersSent = 0;
  let errors = 0;

  for (const lead of staleLeads) {
    try {
      const customerName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || 'Unknown Customer';
      const waitingSince = new Date(lead.followUp?.awaitingReplySince ?? lead.createdAt);
      const hoursAgo = Math.floor((now.getTime() - waitingSince.getTime()) / HOUR_MS);
      const lastSent = lead.followUp?.lastReminderSentAt ? new Date(lead.followUp.lastReminderSentAt) : null;
      const newWait = !lastSent || lastSent < waitingSince;

      const audience = await notifyLeadPeople({
        organizationId: lead.organizationId,
        leadId: lead._id,
        type: 'reminder',
        title: `Follow-up Needed: ${customerName}`,
        message: `${customerName}'s inquiry has been unanswered for ${hoursAgo}+ hour${hoursAgo !== 1 ? 's' : ''}. Follow up to keep them engaged.`,
        metadata: {
          leadId: lead._id,
          customerName,
          customerEmail: lead.email,
          route: `/crm/leads?leadId=${lead._id}`,
        },
        assignedOwnerOnly: true,
      });

      if (audience === 'nobody') continue;

      await Lead.updateOne(
        { _id: lead._id },
        {
          $set: { 'followUp.lastReminderSentAt': now, ...(newWait ? { 'followUp.reminderCount': 1 } : {}) },
          ...(newWait ? {} : { $inc: { 'followUp.reminderCount': 1 } }),
          $push: {
            'followUp.reminderHistory': {
              sentAt: now,
              ...(lead.assignedTo ? { userId: lead.assignedTo } : {}),
              thresholdMinutes: INACTIVITY_HOURS * 60,
              note: `Auto-reminder: unanswered for ${hoursAgo}h`,
            },
          },
        }
      );

      remindersSent++;
      logger.info({ leadId: lead._id, audience, hoursAgo }, '[LeadReminder] Reminder sent');
    } catch (err) {
      errors++;
      logger.error({ err, leadId: lead._id }, '[LeadReminder] Failed to send reminder for lead');
    }
  }

  return { leadsScanned: staleLeads.length, remindersSent, errors };
}

export function initLeadInactivityReminderScheduler(): void {
  runLeadInactivityCheck().catch((err) =>
    logger.error(err, '[LeadReminder] Startup check failed')
  );

  cron.schedule(CRON_SCHEDULE, async () => {
    try {
      const stats = await runLeadInactivityCheck();
      logger.info(stats, '[LeadReminder] Cron complete');
    } catch (err) {
      logger.error(err, '[LeadReminder] Cron failed');
    }
  });

  logger.info(`[LeadReminder] Initialized — schedule: ${CRON_SCHEDULE}, threshold: ${INACTIVITY_HOURS}h, interval: ${REMINDER_INTERVAL_HOURS}h, max: ${MAX_REMINDERS}`);
}
