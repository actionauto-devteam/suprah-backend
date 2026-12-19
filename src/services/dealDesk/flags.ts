/**
 * Deal Desk feature flags. Both default ON. Set the env var to `false`,
 * `0`, `off`, or `no` to turn that feature off and restore the previous
 * API shape. Unset or blank stays on.
 *
 * DEAL_DESK_MULTI_TRADE — one deal can hold several trade-ins.
 * DEAL_DESK_PURCHASE_CONTRACT — in-house / buy-here-pay-here purchase type.
 */
import { envEnabled } from '../../utils/envFlag';

export function multiTradeEnabled(): boolean {
  return envEnabled('DEAL_DESK_MULTI_TRADE');
}

export function purchaseContractEnabled(): boolean {
  return envEnabled('DEAL_DESK_PURCHASE_CONTRACT');
}

/** True only while the purchase-contract flag is on and the deal is that type. */
export function isPurchaseContract(d: { fourSquare?: { purchaseType?: string } | null } | null | undefined): boolean {
  return purchaseContractEnabled() && d?.fourSquare?.purchaseType === 'purchase_contract';
}
