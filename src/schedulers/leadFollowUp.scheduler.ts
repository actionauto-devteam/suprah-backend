import cron from 'node-cron';
import { sendDueFollowUps } from '../services/leadFollowUp.service';
import logger from '../utils/logger';

let running = false;

export function initLeadFollowUpScheduler(): void {
  cron.schedule('* * * * *', async () => {
    if (running) return;
    running = true;
    try {
      const stats = await sendDueFollowUps();
      if (stats.sent || stats.skipped || stats.failed) logger.info(stats, '[LeadFollowUp] Reminders sent');
    } catch (err) {
      logger.error({ err }, '[LeadFollowUp] Reminder check failed');
    } finally {
      running = false;
    }
  });
  logger.info('[LeadFollowUp] Initialized, checks every minute');
}
