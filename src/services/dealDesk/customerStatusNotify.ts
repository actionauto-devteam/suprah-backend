/**
 * Schedules a customer status text after a stage change.
 * The texting module loads only when auto-text is explicitly on, so the
 * default (off) path does not send anything.
 */
import { customerStatusAutoTextEnabled, customerStatusEnabled } from './flags';

export interface StatusChangePrevious {
  stage?: string;
  dead?: unknown;
}

export function noteCustomerStatusChange(current: any, previous: StatusChangePrevious) {
  try {
    if (!customerStatusEnabled() || !customerStatusAutoTextEnabled()) return;
    void import('./customerStatusAutoText')
      .then((mod) => mod.onCustomerStageChange(current, previous))
      .catch((err) => console.error('[deal-desk] customer status auto-text failed', err));
  } catch (err) {
    console.error('[deal-desk] customer status auto-text failed', err);
  }
}
