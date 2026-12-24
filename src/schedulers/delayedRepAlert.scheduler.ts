import cron from 'node-cron';
import DelayedRepAlert from '../models/DelayedRepAlert.model';
import { deliverDueRepAlert } from '../services/delayedRepAlert.service';
import logger from '../utils/logger';

const CRON_SCHEDULE = process.env.AI_INBOUND_REP_ALERT_CRON || '* * * * *';
const CLAIM_STALE_MS = 2 * 60 * 1000;
const BATCH_LIMIT = 100;

export async function runDelayedRepAlertSweep(now = new Date()): Promise<{ scanned: number; sent: number; skipped: number; errors: number }> {
  const stats = { scanned: 0, sent: 0, skipped: 0, errors: 0 };
  const staleBefore = new Date(now.getTime() - CLAIM_STALE_MS);

  const due = await DelayedRepAlert.find({
    status: 'pending',
    dueAt: { $lte: now },
    $or: [{ claimedAt: null }, { claimedAt: { $lte: staleBefore } }],
  })
    .sort({ dueAt: 1 })
    .limit(BATCH_LIMIT)
    .lean();

  stats.scanned = due.length;

  for (const alert of due as any[]) {
    try {
      const claimed = await DelayedRepAlert.findOneAndUpdate(
        {
          _id: alert._id,
          status: 'pending',
          $or: [{ claimedAt: null }, { claimedAt: { $lte: staleBefore } }],
        },
        { $set: { claimedAt: now } },
        { new: true },
      ).lean();
      if (!claimed) continue;
      const result = await deliverDueRepAlert(claimed, now);
      if (result === 'sent') stats.sent++;
      else if (result === 'skipped') stats.skipped++;
      else stats.errors++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, alertId: String(alert._id) }, '[DelayedRepAlert] Sweep item failed');
    }
  }

  return stats;
}

export function initDelayedRepAlertScheduler(): void {
  runDelayedRepAlertSweep().catch((err) => logger.error(err, '[DelayedRepAlert] Startup sweep failed'));
  cron.schedule(CRON_SCHEDULE, async () => {
    try {
      const stats = await runDelayedRepAlertSweep();
      if (stats.sent > 0 || stats.skipped > 0 || stats.errors > 0) {
        logger.info(stats, '[DelayedRepAlert] Sweep complete');
      }
    } catch (err) {
      logger.error(err, '[DelayedRepAlert] Sweep failed');
    }
  });
  logger.info(`[DelayedRepAlert] Initialized. Schedule: ${CRON_SCHEDULE}`);
}
