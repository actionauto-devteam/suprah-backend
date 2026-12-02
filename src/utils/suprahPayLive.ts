import logger from './logger';
import { emitToOrg } from './socketEmitter';

/**
 * Open SuprahPay screens refresh themselves (2026-12-02): when a payment is
 * paid, refunded, disputed (or the dispute is decided) or cancelled, the
 * dealership's open SuprahPay screens reload their totals, Revenue Trend and
 * lists. The dealership's live room can also hold its drivers and customers,
 * so the signal carries nothing: no amount, name or id. Each screen reloads
 * through the normal signed-in requests, which check who may see what.
 */
export const SUPRAHPAY_CHANGED = 'suprahpay:changed';

/** Tells the dealership's open SuprahPay screens to reload. Never throws. */
export function signalSuprahPayChange(dealershipId: string | null | undefined): void {
  const id = String(dealershipId ?? '').trim();
  if (!id || id === 'suprah') return;
  try {
    emitToOrg(id, SUPRAHPAY_CHANGED, {});
  } catch (err) {
    logger.warn({ err }, 'SuprahPay live refresh signal failed');
  }
}
