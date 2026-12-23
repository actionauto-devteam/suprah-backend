import { APPT_SELECTORS, DC_APPT_SAVE, WRITE_SELECTORS } from './selectors';

export class ApptSyncSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApptSyncSafetyError';
  }
}

const WRITE_WORD = /\b(btn-task-submit|DeleteTask|save|submit)\b/i;

export function isDcWriteSelector(selector: string): boolean {
  if (APPT_SELECTORS.loginSubmit.fallbacks.includes(selector)) return false;
  if (selector === DC_APPT_SAVE) return true;
  if (WRITE_SELECTORS.some((item) => selector.includes(item))) return true;
  return WRITE_WORD.test(selector) && !/login/i.test(selector);
}

export function assertClickAllowed(selector: string, allowWrite: boolean): void {
  if (!isDcWriteSelector(selector)) return;
  if (allowWrite) return;
  throw new ApptSyncSafetyError(`DealersCloud write click blocked in dry-run: ${selector}`);
}

export function assertApplyWriteGate(cliApply: boolean, writeEnabled: boolean): void {
  if (!cliApply) return;
  if (!writeEnabled) {
    throw new ApptSyncSafetyError(
      'DealersCloud writes are disabled. Pass --apply only after DEALERSCLOUD_APPT_SYNC_WRITE_ENABLED=true.',
    );
  }
}
