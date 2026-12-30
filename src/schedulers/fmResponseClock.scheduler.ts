import cron from 'node-cron';
import logger from '../utils/logger';
import { DealDeskSettings } from '../models/DealDeskSupport.model';
import { ensureFmClockGoLive, fmResponseClockEnabled, sweepFmClocks } from '../services/dealDesk/fmResponseClock';

let scheduled = false;

export function initFmResponseClockScheduler(): void {
  if (!fmResponseClockEnabled()) {
    logger.info('[FmResponseClock] Disabled. Set DEAL_DESK_FM_RESPONSE_CLOCK=false to keep it off.');
    return;
  }
  if (scheduled) return;
  scheduled = true;
  void DealDeskSettings.find({}).select('organizationId').lean().then((rows) => Promise.all(rows.map((row) => ensureFmClockGoLive(row.organizationId)))).catch((err) => logger.error({ err }, '[FmResponseClock] go-live stamp failed'));
  cron.schedule('* * * * *', () => {
    void sweepFmClocks().catch((err) => logger.error({ err }, '[FmResponseClock] sweep failed'));
  });
  logger.info('[FmResponseClock] Watching open deals every minute. Signed, funded, and closed deals are skipped.');
}
