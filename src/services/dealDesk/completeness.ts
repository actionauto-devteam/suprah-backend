/**
 * What a deal still needs, computed on read (never stored).
 *
 * Submit only requires a customer name (first and last), a phone or an email,
 * and a salesperson. Vehicle, stock number, price, income, credit
 * authorization, and the credit-app / driver's-license uploads do not block
 * the desk — they stay on `missingItems` and clear as each one is added.
 *
 * Advancing into Structured, Ready for F&I, or In F&I is refused until every
 * item with `blocksFi` is present. Stock number is listed so the desk can see
 * it, and it does not block those stages. Working / Deposit is not gated, so
 * a manager can still hand a deal to an FM to collect a deposit; Start F&I
 * is. Cash deals ask for a payment method and a license instead of the
 * finance packet.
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

function push(items: MissingItem[], code: string, label: string, blocksSubmit: boolean, blocksFi: boolean) {
  items.push({ code, label, blocksSubmit, blocksFi });
}

/** Stable order. An empty array means nothing on this list is still open. */
export function missingItems(deal: any): MissingItem[] {
  const d = deal || {};
  const customer = d.customer || {};
  const vehicle = d.vehicle || {};
  const items: MissingItem[] = [];

  if (!text(customer.firstName) || !text(customer.lastName)) push(items, 'customer_name', 'Customer name', true, true);
  if (!text(customer.phone) && !text(customer.email)) push(items, 'customer_contact', 'Customer phone or email', true, true);
  if (!d.salesperson?.id && !text(d.salesperson?.name)) push(items, 'salesperson', 'Salesperson', true, true);
  if (!hasVehicle(vehicle)) push(items, 'vehicle', 'Vehicle', false, true);
  if (!text(vehicle.stockNumber)) push(items, 'stock_number', 'Stock number', false, false);
  if (!positiveAmount(d.fourSquare?.salePrice) && !positiveAmount(vehicle.price)) push(items, 'sale_price', 'Sale price', false, true);

  if (isCashDeal(d)) {
    if (!d.fourSquare?.downPaymentMethod) push(items, 'payment_method', 'Payment method', false, true);
    if (!hasDoc(d, 'drivers_license')) push(items, 'drivers_license', "Driver's license", false, true);
  } else if (isPurchaseContract(d)) {
    // Income stays: the dealership is the lender. Credit app and authorization do not.
    if (!positiveAmount(d.creditApp?.grossMonthlyIncome)) push(items, 'gross_monthly_income', 'Gross monthly income', false, true);
    if (!hasRate(d.fourSquare?.rate)) push(items, 'rate', 'Rate', false, true);
    if (!hasTerm(d.fourSquare?.term)) push(items, 'term', 'Term', false, true);
    if (!hasPayment(d.fourSquare?.monthlyPayment)) push(items, 'monthly_payment', 'Monthly payment', false, true);
    if (!hasDoc(d, 'drivers_license')) push(items, 'drivers_license', "Driver's license", false, true);
  } else {
    if (!positiveAmount(d.creditApp?.grossMonthlyIncome)) push(items, 'gross_monthly_income', 'Gross monthly income', false, true);
    if (!d.creditApp?.consent?.granted) push(items, 'credit_authorization', 'Credit authorization', false, true);
    if (!hasDoc(d, 'credit_app')) push(items, 'credit_app', 'Credit application', false, true);
    if (!hasDoc(d, 'drivers_license')) push(items, 'drivers_license', "Driver's license", false, true);
  }
  return items;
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
 * Labels that still stop a submit. `requireDocs` is ignored: the credit
 * application and the driver's license are gaps, not a submit block.
 */
export function submitProblems(d: any, requireDocs = false): string[] {
  void requireDocs;
  return missingItems(d).filter((item) => item.blocksSubmit).map((item) => item.label);
}

export function fiAdvanceProblems(d: any): MissingItem[] {
  return missingItems(d).filter((item) => item.blocksFi);
}

/**
 * True when the deal arrived as a DealersCloud lead or a credit application.
 * `dealerscloud` may not be in the source enum yet; a string match still
 * counts, as does the lead provider copied onto the worksheet.
 */
export function creditAppReceived(deal: any): boolean {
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
