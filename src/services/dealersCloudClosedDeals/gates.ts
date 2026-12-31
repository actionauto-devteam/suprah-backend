export function envFlagEnabled(value: string | undefined): boolean {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export interface DealsSyncGateState {
  schedulerEnabled: boolean;
  applySuprahEnabled: boolean;
  salesLeaderboardEnabled: boolean;
  includeWorking: boolean;
  schedule: string;
}

export function readDealsSyncGates(env: NodeJS.ProcessEnv = process.env): DealsSyncGateState {
  return {
    schedulerEnabled: envFlagEnabled(env.DEALERSCLOUD_DEALS_SYNC_ENABLED),
    applySuprahEnabled: envFlagEnabled(env.DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH),
    salesLeaderboardEnabled: envFlagEnabled(env.DEALERSCLOUD_SALES_LEADERBOARD_ENABLED),
    includeWorking: envFlagEnabled(env.DEALERSCLOUD_DEALS_SYNC_INCLUDE_WORKING),
    schedule: String(env.DEALERSCLOUD_DEALS_SYNC_SCHEDULE || '0 * * * *').trim() || '0 * * * *',
  };
}

export function isDealersCloudSalesLeaderboardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readDealsSyncGates(env).salesLeaderboardEnabled;
}

export class DealsSyncGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DealsSyncGateError';
  }
}

export function assertNeverWritesDealersCloud(): void {
  // This worker is GET + HTML parse only. DealersCloud writes are not implemented.
}

export function canApplySuprah(mode: DealersCloudDealsSyncModeLike, env: NodeJS.ProcessEnv = process.env): boolean {
  if (mode !== 'apply-suprah') return false;
  return envFlagEnabled(env.DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH);
}

type DealersCloudDealsSyncModeLike = 'probe-selectors' | 'dry-run' | 'apply-suprah';
