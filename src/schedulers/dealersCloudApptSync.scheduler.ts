import cron from 'node-cron';
import logger from '../utils/logger';
import { readSyncGates } from '../services/dealersCloudApptSync/gates';
import { processOverlapLock } from '../services/dealersCloudApptSync/overlapLock';
import { parseCliArgs } from '../workers/dealersCloudApptSync/cliArgs';
import { runAppointmentSync } from '../workers/dealersCloudApptSync/runner';

let scheduled = false;

export function schedulerCliArgs(env: NodeJS.ProcessEnv = process.env) {
  const gates = readSyncGates(env);
  if (gates.writeEnabled) return parseCliArgs(['--apply']);
  if (gates.applySuprahEnabled) return parseCliArgs(['--apply-suprah']);
  return parseCliArgs(['--dry-run']);
}

export async function runDealersCloudApptSyncTick(
  env: NodeJS.ProcessEnv = process.env,
  run = runAppointmentSync,
): Promise<'disabled' | 'overlap' | 'ran'> {
  const gates = readSyncGates(env);
  if (!gates.schedulerEnabled) return 'disabled';
  if (processOverlapLock.isHeld()) {
    logger.warn('[DealersCloudApptSync] Skipped overlapping run');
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
      '[DealersCloudApptSync] Run complete',
    );
    return 'ran';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/already in progress/i.test(message)) {
      logger.warn('[DealersCloudApptSync] Skipped overlapping run');
      return 'overlap';
    }
    logger.error({ err }, '[DealersCloudApptSync] Run failed');
    throw err;
  }
}

export const initDealersCloudApptSyncScheduler = (env: NodeJS.ProcessEnv = process.env) => {
  const gates = readSyncGates(env);
  if (!gates.schedulerEnabled) {
    logger.info('[DealersCloudApptSync] Disabled. Set DEALERSCLOUD_APPT_SYNC_ENABLED=true to enable hourly dry-run.');
    return;
  }
  if (scheduled) return;
  scheduled = true;
  cron.schedule(gates.schedule, () => {
    void runDealersCloudApptSyncTick(env);
  });
  logger.info(
    `[DealersCloudApptSync] Initialized. Schedule: ${gates.schedule}. DC writes: ${gates.writeEnabled ? 'enabled' : 'disabled'}.`,
  );
};

export function resetDealersCloudApptSyncSchedulerForTests(): void {
  scheduled = false;
}
