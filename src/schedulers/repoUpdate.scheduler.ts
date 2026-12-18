import cron from 'node-cron';
import logger from '../utils/logger';
import { areBackgroundJobsDisabled } from '../config/backgroundJobs';
import repoUpdateService from '../services/repoUpdate.service';

const DEFAULT_CRON = '*/3 * * * *';
let running = false;

function resolveCron(): string {
  const raw = (process.env.REPO_UPDATE_SYNC_CRON || '').trim();
  if (!raw) return DEFAULT_CRON;
  if (cron.validate(raw)) return raw;
  logger.warn(`[repo-updates] REPO_UPDATE_SYNC_CRON "${raw}" is invalid. Using ${DEFAULT_CRON}.`);
  return DEFAULT_CRON;
}

export async function runRepoUpdateSync(): Promise<void> {
  if (areBackgroundJobsDisabled()) return;
  if (running) return;
  running = true;
  try {
    const result = await repoUpdateService.syncNow();
    if (result.syncedCount > 0) {
      logger.info({ syncedCount: result.syncedCount }, '[repo-updates] stored new commits');
    }
  } catch (err) {
    logger.error({ err }, '[repo-updates] scheduled sync failed');
  } finally {
    running = false;
  }
}

export function initRepoUpdateScheduler(): void {
  if (areBackgroundJobsDisabled()) {
    logger.warn('[repo-updates] DISABLE_SCHEDULERS=true: GitHub repo sync is not running.');
    return;
  }
  const schedule = resolveCron();
  logger.info(`[repo-updates] GitHub sync scheduled (${schedule})`);
  cron.schedule(schedule, () => {
    void runRepoUpdateSync();
  });
  void runRepoUpdateSync();
}
