/**
 * Marking a deal Signed requires a Finance Manager on `deal.financeManager`.
 * Every path that sets Signed goes through `transition()`, which calls this.
 */
import { ApiError } from '../../utils/ApiError';

export const SIGNED_REQUIRES_FM_MESSAGE = 'Assign a finance manager before marking this deal Signed.';

export function financeManagerAssigned(deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined): boolean {
  const id = deal?.financeManager?.id;
  if (id == null || id === '') return false;
  return String(id).trim().length > 0;
}

export function assertFinanceManagerForSigned(
  deal: { financeManager?: { id?: unknown; name?: unknown } | null } | null | undefined,
  pendingSet?: Record<string, unknown> | null,
): void {
  if (financeManagerAssigned(deal)) return;
  const pending = pendingSet || {};
  if (financeManagerAssigned({ financeManager: pending.financeManager as { id?: unknown } })) return;
  if (pending['financeManager.id']) return;
  throw new ApiError(400, SIGNED_REQUIRES_FM_MESSAGE);
}
