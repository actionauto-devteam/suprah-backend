export function envFlagEnabled(value: string | undefined): boolean {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export interface SyncGateState {
  schedulerEnabled: boolean;
  writeEnabled: boolean;
  applySuprahEnabled: boolean;
  schedule: string;
}

export function readSyncGates(env: NodeJS.ProcessEnv = process.env): SyncGateState {
  return {
    schedulerEnabled: envFlagEnabled(env.DEALERSCLOUD_APPT_SYNC_ENABLED),
    writeEnabled: envFlagEnabled(env.DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED),
    applySuprahEnabled: envFlagEnabled(env.DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH),
    schedule: String(env.DEALERSCLOUD_APPT_SYNC_SCHEDULE || '0 * * * *').trim() || '0 * * * *',
  };
}

export class WriteGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WriteGateError';
  }
}

export function assertDcWritesAllowed(cliApply: boolean, env: NodeJS.ProcessEnv = process.env): void {
  if (!cliApply) {
    throw new WriteGateError('DealersCloud writes require the --apply CLI flag.');
  }
  if (!envFlagEnabled(env.DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED)) {
    throw new WriteGateError(
      'DealersCloud writes are disabled. Set DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=true after selector probing.',
    );
  }
}

export function canWriteDealersCloud(cliApply: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return cliApply && envFlagEnabled(env.DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED);
}

export function canApplySuprah(mode: 'dry-run' | 'apply-suprah' | 'apply', env: NodeJS.ProcessEnv = process.env): boolean {
  if (mode === 'dry-run') return false;
  if (mode === 'apply-suprah' || mode === 'apply') return true;
  return envFlagEnabled(env.DEALERSCLOUD_APPT_SYNC_APPLY_SUPRAH);
}
