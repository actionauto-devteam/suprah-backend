/**
 * Deal Desk feature flags. Both default OFF. Unset, empty, and any value
 * other than 1 / true / yes / on leaves the feature off, and the API keeps
 * the shape it has today.
 *
 * DEAL_DESK_MULTI_TRADE — one deal can hold several trade-ins.
 * DEAL_DESK_PURCHASE_CONTRACT — in-house / buy-here-pay-here purchase type.
 */
function envOn(name: string): boolean {
  const raw = process.env[name];
  if (raw == null) return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

export function multiTradeEnabled(): boolean {
  return envOn('DEAL_DESK_MULTI_TRADE');
}

export function purchaseContractEnabled(): boolean {
  return envOn('DEAL_DESK_PURCHASE_CONTRACT');
}

/** True only while the purchase-contract flag is on and the deal is that type. */
export function isPurchaseContract(d: { fourSquare?: { purchaseType?: string } | null } | null | undefined): boolean {
  return purchaseContractEnabled() && d?.fourSquare?.purchaseType === 'purchase_contract';
}
