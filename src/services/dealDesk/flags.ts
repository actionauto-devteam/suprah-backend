/**
 * Deal Desk feature flags. Each one defaults ON unless noted. Set the env var
 * to `false`, `0`, `off`, or `no` to turn that feature off. Unset or blank
 * stays on.
 *
 * DEAL_DESK_MULTI_TRADE — one deal can hold several trade-ins.
 * DEAL_DESK_PURCHASE_CONTRACT — in-house / buy-here-pay-here purchase type.
 * DEAL_DESK_DC_HANDOFF — Send to DealersCloud entry sheet. Does not call DealersCloud.
 * DEAL_DESK_APPROVAL_TRACKING — freeze F&I predictions and score outcomes.
 * DEAL_DESK_AUTO_ADVANCE — move a qualifying deal to Ready for F&I.
 * DEAL_DESK_ALTERNATIVES — save other structures when the deal does not qualify.
 * DEAL_DESK_MENTION_PUSH — push when someone is @mentioned in a deal thread.
 * DEAL_DESK_CUSTOMER_STATUS — customer status link and the public status page.
 * DEAL_DESK_CUSTOMER_STATUS_AUTO_TEXT — text the customer when their status changes.
 *   This one defaults OFF. It runs only when the env var is exactly `true`.
 * DEAL_DESK_MISSING_ITEM_AUTO_TEXT — remind the customer about missing items.
 *   This one defaults OFF. It runs only when the env var is exactly `true`.
 * DEAL_BUILDER_RANKING_V2 — rank by backend room and payment, and enforce DTI caps.
 * DEAL_DESK_VEHICLE_SOLD_GUARD — flag open deals whose unit sold elsewhere.
 * DEAL_DESK_TURN_CARS — other in-stock units when the selected car does not fit.
 * DEAL_DESK_TURN_CARS_CUSTOMER_LINK — staff can mint a customer pre-qualified cars link.
 * DEAL_DESK_LOCALITY_TAX — Utah dealer-location combined sales tax. On unless set false.
 * DEAL_DESK_LEAD_SOLD_ON_SIGNED — mark the linked CRM lead Sold when a deal is Signed. On unless set to false.
 * DEAL_DESK_DC_CONTRACTED_ALERT — amber alert when the read-only DealersCloud closed-deals sync shows the deal Contracted or Funded.
 * DEAL_DESK_DC_MISMATCH_WARN — amber warning when DealersCloud stock, cash/finance, or lender disagrees with the desk.
 * DEAL_DESK_CASH_TRADE_CHECK — cash-deal trade confirm and cash-to-finance warnings.
 * DEAL_BUILDER_UNVERIFIED_LENDERS — seeded unverified lenders. Defaults to Ridgeline,Alpine,OE Federal. false turns the demotion off.
 * DEAL_BUILDER_AFCU_DTI_FALLBACK — suggest Cyprus when America First cuts a deal back for DTI.
 * DEAL_DESK_FM_RESPONSE_CLOCK — FM first-action and step clock. On unless set false.
 *
 * DEAL_DESK_AUTO_SIGNING_TEXT defaults OFF. Customer "come in to sign" texts
 * are drafted either way and are sent only when this flag is explicitly on.
 * DEAL_DESK_AUTO_ADVANCE_MIN_READINESS defaults to 85.
 * DEAL_DESK_REASSIGN_PRICE_BAND defaults to 15 (percent either side of the current price).
 * DEAL_BUILDER_BACKEND_TARGET defaults to 4750 (see rankingV2.backendTargetFromEnv).
 */
import { envEnabled, envOptIn } from '../../utils/envFlag';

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

/** Push notification when a deal-thread message @mentions someone. On unless disabled. */
export function dealDeskMentionPushEnabled(): boolean {
  return envEnabled('DEAL_DESK_MENTION_PUSH');
}

/** On unless DEAL_DESK_CUSTOMER_STATUS is false, 0, off, or no. */
export function customerStatusEnabled(): boolean {
  return envEnabled('DEAL_DESK_CUSTOMER_STATUS');
}

/**
 * Off unless DEAL_DESK_CUSTOMER_STATUS_AUTO_TEXT is exactly `true`.
 * Unset, blank, `1`, and `yes` stay off.
 */
export function customerStatusAutoTextEnabled(): boolean {
  return String(process.env.DEAL_DESK_CUSTOMER_STATUS_AUTO_TEXT ?? '').trim() === 'true';
}

/**
 * Off unless DEAL_DESK_MISSING_ITEM_AUTO_TEXT is exactly `true`.
 * Unset, blank, `1`, and `yes` stay off.
 */
export function missingItemAutoTextEnabled(): boolean {
  return String(process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT ?? '').trim() === 'true';
}

/** Backend-room ranking, DTI caps, and the book-value warning. On unless set off. */
export function dealBuilderRankingV2Enabled(): boolean {
  return envEnabled('DEAL_BUILDER_RANKING_V2');
}

/** True only while the purchase-contract flag is on and the deal is that type. */
export function isPurchaseContract(d: { fourSquare?: { purchaseType?: string } | null } | null | undefined): boolean {
  return purchaseContractEnabled() && d?.fourSquare?.purchaseType === 'purchase_contract';
}

/** Move qualifying deals forward without a person clicking each stage. */
export function autoAdvanceEnabled(): boolean {
  return envEnabled('DEAL_DESK_AUTO_ADVANCE');
}

/** Readiness score (0–100) required before auto-advance leaves Structured. */
export function autoAdvanceMinReadiness(): number {
  const raw = process.env.DEAL_DESK_AUTO_ADVANCE_MIN_READINESS;
  if (raw == null || String(raw).trim() === '') return 85;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 85;
  return Math.min(100, Math.max(0, n));
}

/**
 * Customer SMS for "come in to sign". Off unless the env var is explicitly on.
 * Drafting the text does not depend on this flag.
 */
export function autoSigningTextEnabled(): boolean {
  return envOptIn('DEAL_DESK_AUTO_SIGNING_TEXT');
}

/** Other structures when the as-built deal does not qualify. */
export function alternativesEnabled(): boolean {
  return envEnabled('DEAL_DESK_ALTERNATIVES');
}

/** Flag open deals whose stock or VIN sold on another deal or left inventory. */
export function vehicleSoldGuardEnabled(): boolean {
  return envEnabled('DEAL_DESK_VEHICLE_SOLD_GUARD');
}

/** Other in-stock units when the selected car does not fit the customer. */
export function turnCarsEnabled(): boolean {
  return envEnabled('DEAL_DESK_TURN_CARS');
}

/** Customer pre-qualified turn-car link. Requires turn cars to be on. */
export function turnCarsCustomerLinkEnabled(): boolean {
  return turnCarsEnabled() && envEnabled('DEAL_DESK_TURN_CARS_CUSTOMER_LINK');
}

/** Utah dealer-location combined sales tax. On unless DEAL_DESK_LOCALITY_TAX is false, 0, off, or no. */
export function localityTaxEnabled(): boolean {
  return envEnabled('DEAL_DESK_LOCALITY_TAX');
}

/** On unless DEAL_DESK_LEAD_SOLD_ON_SIGNED is exactly "false". */
export function leadSoldOnSignedEnabled(): boolean {
  return process.env.DEAL_DESK_LEAD_SOLD_ON_SIGNED !== 'false';
}

/** Amber "Contracted in DealersCloud" alert on open deals. On unless DEAL_DESK_DC_CONTRACTED_ALERT is false, 0, off, or no. */
export function dcContractedAlertEnabled(): boolean {
  return envEnabled('DEAL_DESK_DC_CONTRACTED_ALERT');
}

/** Amber DealersCloud mismatch warning. On unless DEAL_DESK_DC_MISMATCH_WARN is false, 0, off, or no. */
export function dcMismatchWarnEnabled(): boolean {
  return envEnabled('DEAL_DESK_DC_MISMATCH_WARN');
}

/** Cash trade confirm and cash-to-finance warnings. On unless set off. */
export function cashTradeCheckEnabled(): boolean {
  return envEnabled('DEAL_DESK_CASH_TRADE_CHECK');
}

/** Rank seeded or low-hit-rate lenders below verified ones. On unless set off. */
export function unverifiedLenderRankingEnabled(): boolean {
  return envEnabled('DEAL_BUILDER_UNVERIFIED_LENDERS');
}

/** Suggest Cyprus when America First cuts a deal back for DTI. On unless set off. */
export function afcuDtiFallbackEnabled(): boolean {
  return envEnabled('DEAL_BUILDER_AFCU_DTI_FALLBACK');
}

/** Credit-union membership check. On unless DEAL_BUILDER_CU_MEMBERSHIP is false, 0, off, or no. */
export function cuMembershipEnabled(): boolean {
  return envEnabled('DEAL_BUILDER_CU_MEMBERSHIP');
}

/** Price window for reassignment, as a percent either side of the current unit. Default 15. */
export function reassignPriceBandPercent(): number {
  const raw = process.env.DEAL_DESK_REASSIGN_PRICE_BAND;
  if (raw == null || String(raw).trim() === '') return 15;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 15;
  return Math.min(100, n);
}

