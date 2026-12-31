import cron from 'node-cron';
import Appointment from '../models/Appointment.model';
import { sendReviewRequestText, checkConversationPauseForLead, shouldDeferAutomatedFollowUp } from '../services/communication.service';
import emailService from '../services/email.service';
import logger from '../utils/logger';
import { isSmsDestinationError } from '../utils/smsDestination';
import { isDoNotContactError } from '../services/contactRestriction.service';
import { isWithinSendingHours } from '../utils/sendingWindow';
import { recentVisitSince } from '../utils/oldVisit';
import { reviewRequestHoldEnabled, reviewRequestHoldMaxAgeHours, reviewRequestHoldReason } from '../services/reviewRequestHold.service';

const CRON_SCHEDULE = process.env.REVIEW_REQUEST_CRON || '*/15 * * * *';
const DELAY_MINUTES = parseInt(process.env.REVIEW_REQUEST_DELAY_MINUTES || '60', 10);
const MAX_AGE_HOURS = parseInt(process.env.REVIEW_REQUEST_MAX_AGE_HOURS || '48', 10);
const MAX_ATTEMPTS = parseInt(process.env.REVIEW_REQUEST_MAX_ATTEMPTS || '3', 10);
const RETRY_MINUTES = parseInt(process.env.REVIEW_REQUEST_RETRY_MINUTES || '15', 10);
const PROCESSING_TIMEOUT_MINUTES = 10;
const BATCH_LIMIT = 100;

interface ReviewRequestStats {
  scanned: number;
  sent: number;
  skipped: number;
  errors: number;
  emailScanned: number;
  emailSent: number;
  emailSkipped: number;
  emailErrors: number;
}

export async function runReviewRequestSweep(): Promise<ReviewRequestStats> {
  const stats: ReviewRequestStats = {
    scanned: 0,
    sent: 0,
    skipped: 0,
    errors: 0,
    emailScanned: 0,
    emailSent: 0,
    emailSkipped: 0,
    emailErrors: 0,
  };
  const now = new Date();
  if (!isWithinSendingHours(now)) return stats;

  const smsEnabled = process.env.REVIEW_REQUEST_ENABLED === 'true';
  const emailEnabled = process.env.REVIEW_REQUEST_EMAIL_ENABLED === 'true';
  const staleBefore = new Date(now.getTime() - PROCESSING_TIMEOUT_MINUTES * 60 * 1000);
  const ageWindow = {
    $gte: new Date(now.getTime() - MAX_AGE_HOURS * 60 * 60 * 1000),
    $lte: new Date(now.getTime() - DELAY_MINUTES * 60 * 1000),
  };

  if (smsEnabled) {
    const candidates = await Appointment.find({
      entryType: 'appointment',
      status: 'completed',
      reviewRequestSentAt: null,
      reviewRequestStatus: { $nin: ['sent', 'skipped'] },
      $and: [
        {
          $or: [
            { reviewRequestAttemptCount: { $lt: MAX_ATTEMPTS } },
            { reviewRequestAttemptCount: { $exists: false } },
          ],
        },
        {
          $or: [
            { reviewRequestNextRetryAt: null },
            { reviewRequestNextRetryAt: { $exists: false } },
            { reviewRequestNextRetryAt: { $lte: now } },
          ],
        },
        {
          $or: [
            { reviewRequestStatus: { $ne: 'processing' } },
            { reviewRequestLastAttemptAt: { $lte: staleBefore } },
          ],
        },
      ],
      'customerBooking.phone': { $exists: true, $ne: '' },
      customerMessagesOff: { $ne: true },
      $or: reviewRequestHoldEnabled()
        ? [
            { updatedAt: ageWindow },
            {
              reviewRequestHeldAt: { $ne: null },
              updatedAt: {
                $gte: new Date(now.getTime() - reviewRequestHoldMaxAgeHours() * 60 * 60 * 1000),
                $lte: new Date(now.getTime() - DELAY_MINUTES * 60 * 1000),
              },
            },
          ]
        : [{ updatedAt: ageWindow }],
      startTime: { $gte: recentVisitSince(now) },
    })
      .select('title organizationId customerBooking leadId vehicleId reviewRequestAttemptCount')
      .limit(BATCH_LIMIT)
      .lean();

    stats.scanned = candidates.length;

    for (const appointment of candidates as any[]) {
      try {
        const holdReason = await reviewRequestHoldReason(appointment);
        if (holdReason) {
          await Appointment.updateOne(
            { _id: appointment._id },
            { $set: { reviewRequestHeldAt: now, reviewRequestFailureReason: `Held: ${holdReason}` } },
            { timestamps: false },
          );
          stats.skipped++;
          continue;
        }

        const earlyPauseCheck = await checkConversationPauseForLead({
          organizationId: appointment.organizationId,
          phone: appointment.customerBooking?.phone,
          leadId: appointment.leadId,
        });
        if (shouldDeferAutomatedFollowUp(earlyPauseCheck)) {
          stats.skipped++;
          continue;
        }

        const claimed = await Appointment.findOneAndUpdate(
          {
            _id: appointment._id,
            status: 'completed',
            reviewRequestSentAt: null,
            reviewRequestStatus: { $nin: ['sent', 'skipped'] },
            $and: [
              {
                $or: [
                  { reviewRequestAttemptCount: { $lt: MAX_ATTEMPTS } },
                  { reviewRequestAttemptCount: { $exists: false } },
                ],
              },
              {
                $or: [
                  { reviewRequestStatus: { $ne: 'processing' } },
                  { reviewRequestLastAttemptAt: { $lte: staleBefore } },
                ],
              },
            ],
          },
          {
            $set: {
              reviewRequestStatus: 'processing',
              reviewRequestLastAttemptAt: now,
            },
            $inc: { reviewRequestAttemptCount: 1 },
            $unset: { reviewRequestFailureReason: 1, reviewRequestNextRetryAt: 1 },
          },
          { new: true, timestamps: false },
        );
        if (!claimed) continue;

        const latePauseCheck = await checkConversationPauseForLead({
          organizationId: appointment.organizationId,
          phone: appointment.customerBooking?.phone,
          leadId: appointment.leadId,
        });
        if (shouldDeferAutomatedFollowUp(latePauseCheck)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestStatus: 'processing' },
            {
              $set: {
                reviewRequestFailureReason: `Suppressed: ${latePauseCheck.reason || 'AI conversation is currently paused'}`,
              },
              $unset: { reviewRequestStatus: 1, reviewRequestLastAttemptAt: 1 },
              $inc: { reviewRequestAttemptCount: -1 },
            },
            { timestamps: false },
          );
          stats.skipped++;
          continue;
        }

        if (await sendReviewRequestText(appointment)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestStatus: 'processing' },
            {
              $set: { reviewRequestStatus: 'sent', reviewRequestSentAt: new Date() },
              $unset: { reviewRequestNextRetryAt: 1, reviewRequestFailureReason: 1 },
            },
            { timestamps: false },
          );
          stats.sent++;
        } else {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestStatus: 'processing' },
            {
              $set: {
                reviewRequestStatus: 'skipped',
                reviewRequestFailureReason: 'Customer opted out of SMS',
              },
              $unset: { reviewRequestNextRetryAt: 1 },
            },
            { timestamps: false },
          );
          stats.skipped++;
        }
      } catch (err) {
        if (isSmsDestinationError(err)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestStatus: 'processing' },
            {
              $set: { reviewRequestStatus: 'skipped', reviewRequestFailureReason: err.message },
              $unset: { reviewRequestNextRetryAt: 1 },
            },
            { timestamps: false },
          ).catch(() => undefined);
          stats.skipped++;
          logger.warn({ appointmentId: appointment._id, reason: err.reason }, '[ReviewRequest] SMS skipped: phone number cannot be texted');
          continue;
        }
        if (isDoNotContactError(err)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestStatus: 'processing' },
            {
              $set: { reviewRequestStatus: 'skipped', reviewRequestFailureReason: err.message },
              $unset: { reviewRequestNextRetryAt: 1 },
            },
            { timestamps: false },
          ).catch(() => undefined);
          stats.skipped++;
          logger.warn({ appointmentId: appointment._id }, '[ReviewRequest] SMS skipped: customer is marked Do Not Contact');
          continue;
        }
        const attempts = (appointment.reviewRequestAttemptCount || 0) + 1;
        const exhausted = attempts >= MAX_ATTEMPTS;
        await Appointment.updateOne(
          { _id: appointment._id, reviewRequestStatus: 'processing' },
          {
            $set: {
              reviewRequestStatus: 'failed',
              reviewRequestFailureReason: String((err as any)?.message || err).slice(0, 500),
              ...(exhausted
                ? {}
                : {
                    reviewRequestNextRetryAt: new Date(
                      Date.now() + RETRY_MINUTES * attempts * 60 * 1000,
                    ),
                  }),
            },
            ...(exhausted ? { $unset: { reviewRequestNextRetryAt: 1 } } : {}),
          },
          { timestamps: false },
        ).catch(() => undefined);
        stats.errors++;
        logger.error({ err, appointmentId: appointment._id }, '[ReviewRequest] Failed to process appointment');
      }
    }
  }

  if (emailEnabled) {
    const emailCandidates = await Appointment.find({
      entryType: 'appointment',
      status: 'completed',
      reviewRequestEmailSentAt: null,
      reviewRequestEmailStatus: { $nin: ['sent', 'skipped'] },
      $and: [
        {
          $or: [
            { reviewRequestEmailAttemptCount: { $lt: MAX_ATTEMPTS } },
            { reviewRequestEmailAttemptCount: { $exists: false } },
          ],
        },
        {
          $or: [
            { reviewRequestEmailNextRetryAt: null },
            { reviewRequestEmailNextRetryAt: { $exists: false } },
            { reviewRequestEmailNextRetryAt: { $lte: now } },
          ],
        },
        {
          $or: [
            { reviewRequestEmailStatus: { $ne: 'processing' } },
            { reviewRequestEmailLastAttemptAt: { $lte: staleBefore } },
          ],
        },
      ],
      'customerBooking.email': { $exists: true, $ne: '' },
      customerMessagesOff: { $ne: true },
      $or: reviewRequestHoldEnabled()
        ? [
            { updatedAt: ageWindow },
            {
              reviewRequestEmailHeldAt: { $ne: null },
              updatedAt: {
                $gte: new Date(now.getTime() - reviewRequestHoldMaxAgeHours() * 60 * 60 * 1000),
                $lte: new Date(now.getTime() - DELAY_MINUTES * 60 * 1000),
              },
            },
          ]
        : [{ updatedAt: ageWindow }],
      startTime: { $gte: recentVisitSince(now) },
    })
      .select('title organizationId customerBooking leadId vehicleId reviewRequestEmailAttemptCount')
      .limit(BATCH_LIMIT)
      .lean();

    stats.emailScanned = emailCandidates.length;

    for (const appointment of emailCandidates as any[]) {
      try {
        const holdReason = await reviewRequestHoldReason(appointment);
        if (holdReason) {
          await Appointment.updateOne(
            { _id: appointment._id },
            { $set: { reviewRequestEmailHeldAt: now, reviewRequestEmailFailureReason: `Held: ${holdReason}` } },
            { timestamps: false },
          );
          stats.skipped++;
          continue;
        }

        const earlyPauseCheck = await checkConversationPauseForLead({
          organizationId: appointment.organizationId,
          phone: appointment.customerBooking?.phone,
          leadId: appointment.leadId,
        });
        if (shouldDeferAutomatedFollowUp(earlyPauseCheck)) {
          stats.emailSkipped++;
          continue;
        }

        const claimed = await Appointment.findOneAndUpdate(
          {
            _id: appointment._id,
            status: 'completed',
            reviewRequestEmailSentAt: null,
            reviewRequestEmailStatus: { $nin: ['sent', 'skipped'] },
            $and: [
              {
                $or: [
                  { reviewRequestEmailAttemptCount: { $lt: MAX_ATTEMPTS } },
                  { reviewRequestEmailAttemptCount: { $exists: false } },
                ],
              },
              {
                $or: [
                  { reviewRequestEmailStatus: { $ne: 'processing' } },
                  { reviewRequestEmailLastAttemptAt: { $lte: staleBefore } },
                ],
              },
            ],
          },
          {
            $set: {
              reviewRequestEmailStatus: 'processing',
              reviewRequestEmailLastAttemptAt: now,
            },
            $inc: { reviewRequestEmailAttemptCount: 1 },
            $unset: { reviewRequestEmailFailureReason: 1, reviewRequestEmailNextRetryAt: 1 },
          },
          { new: true, timestamps: false },
        );
        if (!claimed) continue;

        const latePauseCheck = await checkConversationPauseForLead({
          organizationId: appointment.organizationId,
          phone: appointment.customerBooking?.phone,
          leadId: appointment.leadId,
        });
        if (shouldDeferAutomatedFollowUp(latePauseCheck)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestEmailStatus: 'processing' },
            {
              $set: {
                reviewRequestEmailFailureReason: `Suppressed: ${latePauseCheck.reason || 'AI conversation is currently paused'}`,
              },
              $unset: { reviewRequestEmailStatus: 1, reviewRequestEmailLastAttemptAt: 1 },
              $inc: { reviewRequestEmailAttemptCount: -1 },
            },
            { timestamps: false },
          );
          stats.emailSkipped++;
          continue;
        }

        if (await emailService.sendReviewRequestEmail(appointment)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestEmailStatus: 'processing' },
            {
              $set: { reviewRequestEmailStatus: 'sent', reviewRequestEmailSentAt: new Date() },
              $unset: { reviewRequestEmailNextRetryAt: 1, reviewRequestEmailFailureReason: 1 },
            },
            { timestamps: false },
          );
          stats.emailSent++;
        } else {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestEmailStatus: 'processing' },
            {
              $set: {
                reviewRequestEmailStatus: 'skipped',
                reviewRequestEmailFailureReason: 'Customer opted out of email',
              },
              $unset: { reviewRequestEmailNextRetryAt: 1 },
            },
            { timestamps: false },
          );
          stats.emailSkipped++;
        }
      } catch (err) {
        if (isDoNotContactError(err)) {
          await Appointment.updateOne(
            { _id: appointment._id, reviewRequestEmailStatus: 'processing' },
            {
              $set: { reviewRequestEmailStatus: 'skipped', reviewRequestEmailFailureReason: err.message },
              $unset: { reviewRequestEmailNextRetryAt: 1 },
            },
            { timestamps: false },
          ).catch(() => undefined);
          stats.emailSkipped++;
          logger.warn({ appointmentId: appointment._id }, '[ReviewRequest] Email skipped: customer is marked Do Not Contact');
          continue;
        }
        const attempts = (appointment.reviewRequestEmailAttemptCount || 0) + 1;
        const exhausted = attempts >= MAX_ATTEMPTS;
        await Appointment.updateOne(
          { _id: appointment._id, reviewRequestEmailStatus: 'processing' },
          {
            $set: {
              reviewRequestEmailStatus: 'failed',
              reviewRequestEmailFailureReason: String((err as any)?.message || err).slice(0, 500),
              ...(exhausted
                ? {}
                : {
                    reviewRequestEmailNextRetryAt: new Date(
                      Date.now() + RETRY_MINUTES * attempts * 60 * 1000,
                    ),
                  }),
            },
            ...(exhausted ? { $unset: { reviewRequestEmailNextRetryAt: 1 } } : {}),
          },
          { timestamps: false },
        ).catch(() => undefined);
        stats.emailErrors++;
        logger.error({ err, appointmentId: appointment._id }, '[ReviewRequest] Failed to process appointment email');
      }
    }
  }

  return stats;
}

export function initReviewRequestScheduler(): void {
  const smsEnabled = process.env.REVIEW_REQUEST_ENABLED === 'true';
  const emailEnabled = process.env.REVIEW_REQUEST_EMAIL_ENABLED === 'true';
  if (!smsEnabled && !emailEnabled) {
    logger.info('[ReviewRequest] Disabled. Set REVIEW_REQUEST_ENABLED=true and/or REVIEW_REQUEST_EMAIL_ENABLED=true to enable');
    return;
  }

  runReviewRequestSweep().catch((err) => logger.error(err, '[ReviewRequest] Startup sweep failed'));

  cron.schedule(CRON_SCHEDULE, async () => {
    try {
      const stats = await runReviewRequestSweep();
      if (stats.sent > 0 || stats.errors > 0 || stats.emailSent > 0 || stats.emailErrors > 0) {
        logger.info(stats, '[ReviewRequest] Sweep complete');
      }
    } catch (err) {
      logger.error(err, '[ReviewRequest] Sweep failed');
    }
  });

  logger.info(
    `[ReviewRequest] Initialized. Schedule: ${CRON_SCHEDULE}, delay: ${DELAY_MINUTES}m, window: ${MAX_AGE_HOURS}h`,
  );
}
