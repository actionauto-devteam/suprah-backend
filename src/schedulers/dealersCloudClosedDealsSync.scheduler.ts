import cron from 'node-cron';
import logger from '../utils/logger';
import { readDealsSyncGates } from '../services/dealersCloudClosedDeals/gates';
import { processOverlapLock } from '../services/dealersCloudClosedDeals/overlapLock';
import { parseCliArgs } from '../workers/dealersCloudClosedDealsSync/cliArgs';
import { runClosedDealsSync } from '../workers/dealersCloudClosedDealsSync/runner';

let scheduled = false;

export function schedulerCliArgs(env: NodeJS.ProcessEnv = process.env) {
  const gates = readDealsSyncGates(env);
  if (gates.applySuprahEnabled) return parseCliArgs(['--apply-suprah']);
  return parseCliArgs(['--dry-run']);
}

export async function runDealersCloudClosedDealsSyncTick(
  env: NodeJS.ProcessEnv = process.env,
  run = runClosedDealsSync,
): Promise<'disabled' | 'overlap' | 'ran'> {
  const gates = readDealsSyncGates(env);
  if (!gates.schedulerEnabled) return 'disabled';
  if (processOverlapLock.isHeld()) {
    logger.warn('[DealersCloudClosedDealsSync] Skipped overlapping run');
    return 'overlap';
  }
  try {
    const report = await run(schedulerCliArgs(env), { env, persistRun: true, lock: processOverlapLock });
    logger.info(
      {
        mode: report.mode,
        wroteDealersCloud: report.wroteDealersCloud,
        wroteSuprah: report.wroteSuprah,
        counts: report.counts,
      },
      '[DealersCloudClosedDealsSync] Run complete',
    );
    return 'ran';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/already in progress/i.test(message)) {
      logger.warn('[DealersCloudClosedDealsSync] Skipped overlapping run');
      return 'overlap';
    }
    logger.error({ err }, '[DealersCloudClosedDealsSync] Run failed');
    throw err;
  }
}

export const initDealersCloudClosedDealsSyncScheduler = (env: NodeJS.ProcessEnv = process.env) => {
  const gates = readDealsSyncGates(env);
  if (!gates.schedulerEnabled) {
    logger.info('[DealersCloudClosedDealsSync] Disabled. Set DEALERSCLOUD_DEALS_SYNC_ENABLED=true to enable hourly dry-run.');
    return;
  }
  if (scheduled) return;
  scheduled = true;
  cron.schedule(gates.schedule, () => {
    void runDealersCloudClosedDealsSyncTick(env);
  });
  logger.info(
    `[DealersCloudClosedDealsSync] Initialized. Schedule: ${gates.schedule}. Suprah apply: ${gates.applySuprahEnabled ? 'enabled' : 'disabled'}. DealersCloud writes: never.`,
  );
};

export function resetDealersCloudClosedDealsSyncSchedulerForTests(): void {
  scheduled = false;
}
