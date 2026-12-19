/**
 * Deal Desk feature flags. Each one defaults ON. Set the env var to
 * `false`, `0`, `off`, or `no` to turn that feature off and restore the
 * previous API shape. Unset or blank stays on.
 *
 * DEAL_DESK_MULTI_TRADE — one deal can hold several trade-ins.
 * DEAL_DESK_PURCHASE_CONTRACT — in-house / buy-here-pay-here purchase type.
 * DEAL_DESK_DC_HANDOFF — Send to DealersCloud entry sheet. Does not call DealersCloud.
 * DEAL_DESK_APPROVAL_TRACKING — freeze F&I predictions and score outcomes.
 */
import { envEnabled } from '../../utils/envFlag';

export function multiTradeEnabled(): boolean {
  return envEnabled('DEAL_DESK_MULTI_TRADE');
}

export function purchaseContractEnabled(): boolean {
  return envEnabled('DEAL_DESK_PURCHASE_CONTRACT');
}

export function dcHandoffEnabled(): boolean {
  return envEnabled('DEAL_DESK_DC_HANDOFF');
}

export function approvalTrackingEnabled(): boolean {
  return envEnabled('DEAL_DESK_APPROVAL_TRACKING');
}

/** True only while the purchase-contract flag is on and the deal is that type. */
export function isPurchaseContract(d: { fourSquare?: { purchaseType?: string } | null } | null | undefined): boolean {
  return purchaseContractEnabled() && d?.fourSquare?.purchaseType === 'purchase_contract';
}
