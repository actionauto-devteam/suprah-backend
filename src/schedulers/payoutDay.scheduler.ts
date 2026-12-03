import cron from 'node-cron';
import logger from '../utils/logger';
import { sendPayoutDayNotices } from '../services/dealershipPayouts.service';
import { PAYOUT_TIME_ZONE } from '../utils/dealershipPayouts';

/**
 * Payout day notice (Phase 3, 2026-12-01): at 8:00 in the morning, Utah time,
 * Suprah's super admins get a bell notification and an email when one or more
 * dealerships reach their payout day with money to send. Sent once a day.
 */
export const PAYOUT_DAY_CRON = '0 8 * * *';

export function initPayoutDayScheduler(): void {
  cron.schedule(PAYOUT_DAY_CRON, async () => {
    try {
      const result = await sendPayoutDayNotices(new Date());
      if (result.sent) logger.info(result, '[PayoutDay] Notice sent');
    } catch (err) {
      logger.error(err, '[PayoutDay] Notice failed');
    }
  }, { timezone: PAYOUT_TIME_ZONE });

  logger.info(`[PayoutDay] Initialized. Schedule: ${PAYOUT_DAY_CRON} (${PAYOUT_TIME_ZONE})`);
}
