import cron from 'node-cron';
import logger from '../utils/logger';
import { fmResponseClockEnabled, sweepFmClocks } from '../services/dealDesk/fmResponseClock';

let scheduled = false;

export function initFmResponseClockScheduler(): void {
  if (!fmResponseClockEnabled()) {
    logger.info('[FmResponseClock] Disabled. Set DEAL_DESK_FM_RESPONSE_CLOCK=false to keep it off.');
    return;
  }
  if (scheduled) return;
  scheduled = true;
  cron.schedule('* * * * *', () => {
    void sweepFmClocks().catch((err) => logger.error({ err }, '[FmResponseClock] sweep failed'));
  });
  logger.info('[FmResponseClock] Watching open deals every minute. Signed, funded, and closed deals are skipped.');
}
