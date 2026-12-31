/**
 * What a deal still needs, computed on read (never stored).
 *
 * Entering Submitted — and therefore the live desk — requires the intake
 * packet: customer name, phone or email, an owning salesperson, vehicle
 * stock number or VIN, payment method (cash or finance), and a down payment
 * (finance) or cash amount (cash). Finance deals also need a credit app on
 * file and a credit score or tier, plus trade identity and payoff (or
 * "no payoff") when the deal has a trade. The same gate applies to every
 * source: DealersCloud credit apps, CarGurus Digital Deals, drafts, manual
 * submit, and auto-advance.
 *
 * Income, credit authorization, sale price, and the driver's-license upload
 * stay on `missingItems` and do not block submit. They still block Structured,
 * Ready for F&I, and In F&I (`blocksFi`). Stock number is listed so the desk
 * can see it; submit is satisfied by stock number or VIN. Working / Deposit
 * is not gated, so a manager can still hand a deal to an FM to collect a
 * deposit; Start F&I is. Cash deals ask for a payment method and a license
 * instead of the finance packet.
 *
 * Purchase contracts (DEAL_DESK_PURCHASE_CONTRACT, default off) are in-house
 * buy-here-pay-here financing. The deal still records rate, term, monthly
 * payment, down payment, and amount financed. A third-party credit application
 * and credit authorization are not required, so those items are omitted.
 * Gross monthly income still blocks F&I: the store is the lender and
 * underwrites the payment itself, so income is how payment-to-income is
 * judged. It does not block submit. Rate, term, and monthly payment block
 * F&I until they are entered. The driver's license stays required. With the
 * flag off, a purchase_contract value is treated like any other non-cash deal.
 */
import { ApiError } from '../../utils/ApiError';
import { DealStage, STAGE_LABELS, isCashDeal } from './constants';
import { isPurchaseContract } from './flags';
import { cashTradeConfirmWarning } from './cashDealChecks';

export interface MissingItem {
  code: string;
  label: string;
  /** Stops POST /deals and Start Deal from putting the deal on the desk. */
  blocksSubmit: boolean;
  /** Stops a forward move into structured, ready_for_fi, or in_fi. */
  blocksFi: boolean;
}

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());

/** A real number, including worksheet strings such as "12.9", "$1,200", or "7.45%". */
export function enteredNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed.replace(/[$,%\s]/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function positiveAmount(value: unknown): boolean {
  const n = enteredNumber(value);
  return n != null && n > 0;
}

function hasDoc(deal: any, kind: string): boolean {
  return (deal?.documents || []).some((doc: any) => doc?.kind === kind);
}

function hasVehicle(vehicle: any): boolean {
  if (!vehicle) return false;
  if (text(vehicle.vin)) return true;
  return !!(vehicle.year && text(vehicle.make) && text(vehicle.model));
}

function hasVehicleId(vehicle: any): boolean {
  return !!(text(vehicle?.stockNumber) || text(vehicle?.vin));
}

function purchaseTypeOf(deal: any): string {
  return text(deal?.fourSquare?.purchaseType).toLowerCase();
}

function hasPaymentMethod(deal: any): boolean {
  const type = purchaseTypeOf(deal);
  return type === 'cash' || type === 'finance' || type === 'purchase_contract';
}

function hasEnteredAmount(value: unknown): boolean {
  return enteredNumber(value) != null;
}

function hasCreditScoreOrTier(deal: any): boolean {
  const score = enteredNumber(deal?.creditApp?.creditScore);
  if (score != null && score > 0) return true;
  return !!(text(deal?.creditApp?.creditTier) || text(deal?.creditApp?.tier) || text(deal?.worksheet?.creditTier));
}

function tradeRows(deal: any): any[] {
  const trades = Array.isArray(deal?.trades) ? deal.trades : [];
  if (trades.length) return trades;
  if (deal?.tradeIn?.present === true) return [deal.tradeIn];
  const trade = deal?.tradeIn || {};
  if (text(trade.vin) || (trade.year && text(trade.make) && text(trade.model)) || text(trade.make) || text(trade.model)) {
    return [trade];
  }
  return [];
}

function tradeHasIdentity(trade: any): boolean {
  if (text(trade?.vin)) return true;
  return !!(trade?.year && text(trade?.make) && text(trade?.model));
}

function tradeHasPayoff(trade: any): boolean {
  if (trade?.noPayoff === true || trade?.payoffNone === true) return true;
  const payoff = enteredNumber(trade?.payoff);
  return payoff != null && payoff >= 0;
}

function push(items: MissingItem[], code: string, label: string, blocksSubmit: boolean, blocksFi: boolean) {
  items.push({ code, label, blocksSubmit, blocksFi });
}

/** Stable order. An empty array means nothing on this list is still open. */
export function missingItems(deal: any): MissingItem[] {
  const d = deal || {};
  const customer = d.customer || {};
  const vehicle = d.vehicle || {};
  const items: MissingItem[] = [];
  const cash = isCashDeal(d);
  const contract = isPurchaseContract(d);
  // The stored deal type decides the submit gate. A deal saved as a purchase
  // contract skips the lender packet even while DEAL_DESK_PURCHASE_CONTRACT is
  // off; the flag still decides the F&I packet below.
  const contractType = purchaseTypeOf(d) === 'purchase_contract';
  const finance = !cash && !contract;

  if (!text(customer.firstName) || !text(customer.lastName)) push(items, 'customer_name', 'Customer name', true, true);
  if (!text(customer.phone) && !text(customer.email)) push(items, 'customer_contact', 'Customer phone or email', true, true);
  if (!d.salesperson?.id && !text(d.salesperson?.name)) push(items, 'salesperson', 'Salesperson', true, true);
  if (!hasVehicle(vehicle)) push(items, 'vehicle', 'Vehicle', false, true);
  if (!hasVehicleId(vehicle)) push(items, 'vehicle_id', 'Stock number or VIN', true, false);
  if (!text(vehicle.stockNumber)) push(items, 'stock_number', 'Stock number', false, false);
  if (!positiveAmount(d.fourSquare?.salePrice) && !positiveAmount(vehicle.price)) push(items, 'sale_price', 'Sale price', false, true);
  if (!hasPaymentMethod(d)) push(items, 'purchase_type', 'Payment method (cash or finance)', true, false);
  if (cash) {
    if (!positiveAmount(d.fourSquare?.salePrice) && !positiveAmount(vehicle.price) && !positiveAmount(d.fourSquare?.downPayment)) {
      push(items, 'cash_amount', 'Cash amount', true, false);
    }
  } else if (!hasEnteredAmount(d.fourSquare?.downPayment)) {
    push(items, 'down_payment', 'Down payment', true, false);
  }

  if (cash) {
    if (!d.fourSquare?.downPaymentMethod) push(items, 'payment_method', 'Payment method', false, true);
    if (!hasDoc(d, 'drivers_license')) push(items, 'drivers_license', "Driver's license", false, true);
  } else if (contract) {
    // Income stays: the dealership is the lender. Credit app and authorization do not.
    if (!positiveAmount(d.creditApp?.grossMonthlyIncome)) push(items, 'gross_monthly_income', 'Gross monthly income', false, true);
    if (!hasRate(d.fourSquare?.rate)) push(items, 'rate', 'Rate', false, true);
    if (!hasTerm(d.fourSquare?.term)) push(items, 'term', 'Term', false, true);
    if (!hasPayment(d.fourSquare?.monthlyPayment)) push(items, 'monthly_payment', 'Monthly payment', false, true);
    if (!hasDoc(d, 'drivers_license')) push(items, 'drivers_license', "Driver's license", false, true);
  } else {
    if (!positiveAmount(d.creditApp?.grossMonthlyIncome)) push(items, 'gross_monthly_income', 'Gross monthly income', false, true);
    if (!d.creditApp?.consent?.granted) push(items, 'credit_authorization', 'Credit authorization', false, true);
    // Submit / F&I still treat a DealersCloud or credit-app source as a
    // stand-in for the uploaded application. The badge (`creditAppReceived`)
    // is stricter and needs real evidence, so a source-only deal can stay
    // submittable while the desk shows that no credit app is on file yet.
    if (!hasDoc(d, 'credit_app') && !creditAppSourceHint(d)) push(items, 'credit_app', 'Credit application', !contractType, true);
    if (!hasCreditScoreOrTier(d)) push(items, 'credit_score', 'Credit score or tier', !contractType, false);
    if (!hasDoc(d, 'drivers_license')) push(items, 'drivers_license', "Driver's license", false, true);
  }

  if (finance || cash || contract) {
    const trades = tradeRows(d);
    if (trades.length) {
      if (trades.some((trade) => !tradeHasIdentity(trade))) push(items, 'trade_vehicle', 'Trade year/make/model or VIN', true, false);
      if (trades.some((trade) => !tradeHasPayoff(trade))) push(items, 'trade_payoff', "Trade payoff or 'no payoff'", true, false);
    }
  }

  const cashTrade = cashTradeConfirmWarning(d);
  if (cashTrade) push(items, cashTrade.code, cashTrade.label, false, false);
  return items;
}

/** Items that stop a deal from entering Submitted / the live desk. */
export function submitMissing(deal: any): MissingItem[] {
  return missingItems(deal).filter((item) => item.blocksSubmit);
}

export function isDealIncomplete(deal: any): boolean {
  return submitMissing(deal).length > 0;
}

export function missingNudgeText(deal: any): string {
  const labels = submitMissing(deal).map((item) => item.label);
  return labels.length ? `Missing: ${labels.join(', ')}` : '';
}

/** 0% is a real contract rate. Missing means the field was not entered. */
function hasRate(value: unknown): boolean {
  const n = enteredNumber(value);
  return n != null && n >= 0;
}

function hasTerm(value: unknown): boolean {
  const n = enteredNumber(value);
  return n != null && n >= 1;
}

function hasPayment(value: unknown): boolean {
  const n = enteredNumber(value);
  return n != null && n > 0;
}

/**
 * Labels that still stop a submit. `requireDocs` is ignored: the driver's
 * license stays a gap, not a submit block. Finance credit-app and score
 * requirements are part of the intake gate.
 */
export function submitProblems(d: any, requireDocs = false): string[] {
  void requireDocs;
  return submitMissing(d).map((item) => item.label);
}

export function assertSubmitComplete(deal: any, pendingSet?: Record<string, unknown>) {
  const problems = submitProblems(applyPendingSet(deal, pendingSet), false);
  if (problems.length) {
    throw new ApiError(400, `Complete these before submitting: ${problems.join(', ')}.`);
  }
}

export function fiAdvanceProblems(d: any): MissingItem[] {
  return missingItems(d).filter((item) => item.blocksFi);
}

/**
 * Source hint only: the deal arrived as a DealersCloud lead or a credit
 * application. `dealerscloud` may not be in the source enum yet; a string
 * match still counts, as does the lead provider copied onto the worksheet.
 *
 * This is not evidence that a credit app is on file. The intake gate still
 * uses it so a DealersCloud deal without an uploaded `credit_app` document
 * is not newly blocked. The desk badge uses `creditAppReceived` instead.
 */
export function creditAppSourceHint(deal: any): boolean {
  // In-house contracts do not carry a credit-app badge. The source text is
  // ignored so the desk does not treat the deal as waiting on a credit app.
  // With the flag off this returns to the source check below.
  if (isPurchaseContract(deal)) return false;
  const source = text(deal?.source).toLowerCase();
  const leadSource = text(deal?.worksheet?.leadSource).toLowerCase();
  const provider = text(deal?.worksheet?.sourceProvider).toLowerCase();
  if (['dealerscloud', 'credit_app', 'credit-app', 'creditapp'].includes(source)) return true;
  const blob = `${source} ${leadSource} ${provider}`;
  if (/dealers\s*cloud/.test(blob)) return true;
  // "credit app" / "credit application", not "credit approval".
  if (/credit\s*app(?:lication)?\b/.test(blob)) return true;
  return false;
}

/**
 * True when a credit app is actually on file.
 *
 * Evidence is either:
 * - an uploaded `credit_app` document, or
 * - credit-app details filled on the deal: gross monthly income present
 *   (`creditApp.grossMonthlyIncome` > 0) and credit authorization captured
 *   (`creditApp.consent.granted`). Those are the fields the public website
 *   credit-app form requires, so a web submission still counts.
 *
 * DealersCloud / credit-app source text is only a hint (`creditAppSourceHint`)
 * and does not count on its own. A DealersCloud deal with blank employer,
 * income, housing, score, and authorization therefore returns false.
 *
 * In-house purchase contracts still return false: they do not carry this badge.
 */
export function creditAppReceived(deal: any): boolean {
  if (isPurchaseContract(deal)) return false;
  if (hasDoc(deal, 'credit_app')) return true;
  return positiveAmount(deal?.creditApp?.grossMonthlyIncome) && deal?.creditApp?.consent?.granted === true;
}

const FI_GATE = new Set<DealStage>(['structured', 'ready_for_fi', 'in_fi']);

/** Later rank means further down the desk. Moving to an earlier rank is a step back. */
const STAGE_RANK: Record<string, number> = {
  draft: 0,
  submitted: 1,
  picked_up: 2,
  processing: 3,
  needs_info: 4,
  structured: 5,
  ready_for_fi: 6,
  offered: 7,
  working: 8,
  in_fi: 9,
  signed: 10,
  funded: 11,
  cancelled: 12,
  // Follow Up is off the linear path. Callers pass the stage the deal came from.
  follow_up: -1,
};

export function isAdvancingIntoFiGate(from: string, to: string): boolean {
  if (!FI_GATE.has(to as DealStage)) return false;
  return (STAGE_RANK[to] ?? -1) > (STAGE_RANK[from] ?? -1);
}

function plainDeal(deal: any) {
  if (deal && typeof deal.toObject === 'function') return deal.toObject();
  return JSON.parse(JSON.stringify(deal ?? {}));
}

/** Overlay dotted $set paths (extraction merge) without mutating the deal. */
export function applyPendingSet(deal: any, set?: Record<string, unknown>) {
  const plain = plainDeal(deal);
  if (!set) return plain;
  for (const [path, value] of Object.entries(set)) {
    const keys = path.split('.');
    let cursor = plain;
    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      if (cursor[key] == null || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) cursor[key] = {};
      cursor = cursor[key];
    }
    cursor[keys[keys.length - 1]] = value;
  }
  return plain;
}

/** Null when the move is allowed. Otherwise the 400 message for the client. */
export function fiGateMessage(deal: any, from: string, to: string, pendingSet?: Record<string, unknown>): string | null {
  if (!isAdvancingIntoFiGate(from, to)) return null;
  const blockers = fiAdvanceProblems(applyPendingSet(deal, pendingSet));
  if (!blockers.length) return null;
  const label = STAGE_LABELS[to as DealStage] || to;
  return `This deal can't move to ${label} until these are complete: ${blockers.map((item) => item.label).join(', ')}.`;
}

export function assertFiAdvance(deal: any, from: string, to: string, pendingSet?: Record<string, unknown>) {
  const message = fiGateMessage(deal, from, to, pendingSet);
  if (message) throw new ApiError(400, message);
}
