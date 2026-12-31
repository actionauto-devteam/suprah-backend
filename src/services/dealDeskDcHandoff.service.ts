/**
 * Phase A of Send to DealersCloud.
 *
 * This module never calls DealersCloud and never writes a deal there. It
 * freezes a desk snapshot and a plain-text entry sheet so a person can type
 * the deal in. The snapshot is built by naming each field. The deal document
 * is never spread into it, so SSN, SSN last 4, date of birth, driver-license
 * number, income, and credit-report data cannot ride along.
 *
 * Ready for F&I (`stage === 'ready_for_fi'`) is the desk approval. That move
 * stamps `timestamps.approvedAt`. A Finance Manager has approved the deal
 * once they have taken it:
 *   - `timestamps.acceptedAt` is set (stamped when the deal enters Working),
 *   - an offer attempt has outcome `accepted`, or
 *   - the stage is `working`, `in_fi`, `signed`, or `funded` (those stages
 *     are only reached after an FM takes the deal).
 * `offered` is still waiting on an FM and is not approval by itself.
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../models/DealDeskDeal.model';
import { ApiError } from '../utils/ApiError';
import { isCashDeal } from './dealDesk/constants';
import { isPurchaseContract } from './dealDesk/flags';
import { DC_DEAL_NUMBER_MESSAGE, DC_DEAL_NUMBER_PATTERN } from './dealDesk/stageMoves';
import { resolveTrades, type DealTrade } from './dealDesk/trades';

export const DC_HANDOFF_FIELD_ORDER = [
  'customer_search',
  'buyer',
  'co_buyer',
  'salesperson_lead_source',
  'vehicle_by_stock',
  'trades',
  'price_fees',
  'down_rebates',
  'finance',
  'backend_products',
  'save_as_prospect_or_working',
] as const;

/** The order a clerk follows, and the order of the entry sheet. */
export const DC_ENTRY_ORDER_LINE =
  'customer search (phone, email, name) -> buyer -> co-buyer -> salesperson/lead source -> vehicle by stock -> trades -> price/fees -> down/rebates -> finance -> backend products -> save as prospect/working';

const HISTORY_LIMIT = 25;
const DC_HOSTS = ['dealerscloud.com', 'autodealerscloud.com'];
const SENSITIVE_KEY = /ssn|social|dob|birth|dlnumber|driverlicense|driverslicense|licensenumber|income|creditreport|creditscore|creditfile|bureau/i;

export interface HandoffActor {
  id: string;
  name: string;
}

export type DcHandoffStatus = 'requested' | 'entered' | 'failed';

export interface DcAddress {
  street: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export interface DcParty {
  name: string;
  cell: string | null;
  email: string | null;
  address: DcAddress | null;
}

export interface DcCoBuyer extends DcParty {
  relationship: string | null;
}

export interface DcTrade {
  vin: string | null;
  ymm: string | null;
  mileage: number | null;
  allowance: number | null;
  payoff: number | null;
  lienholder: string | null;
}

export interface DcProduct {
  name: string;
  price: number | null;
  cost: number | null;
}

export interface DcRebate {
  name: string | null;
  amount: number;
}

export interface DcHandoffSnapshot {
  buyer: DcParty;
  coBuyer: DcCoBuyer | null;
  salesperson: string | null;
  leadSource: string | null;
  vehicle: {
    stock: string | null;
    vin: string | null;
    year: number | null;
    make: string | null;
    model: string | null;
    mileage: number | null;
  };
  trades: DcTrade[];
  sellingPrice: number | null;
  fees: { docFee: number | null; otherFees: number | null };
  cashDown: number | null;
  rebates: DcRebate[];
  lender: string | null;
  rate: number | null;
  term: number | null;
  payment: number | null;
  amountFinanced: number | null;
  cashDeal: boolean;
  backendProducts: DcProduct[];
}

function text(v: unknown, max = 200): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function joinName(first: unknown, last: unknown): string {
  return [text(first, 80), text(last, 80)].filter(Boolean).join(' ');
}

function phone(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(Math.trunc(v));
  return text(v, 40);
}

/** Finite number inside the same bounds the deal worksheet already accepts. */
function finite(v: unknown): number | null {
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim()) n = Number(v.replace(/[$,\s]/g, ''));
  else return null;
  if (!Number.isFinite(n) || n < -10_000_000 || n > 10_000_000) return null;
  return n;
}

function firstFinite(values: unknown[]): number | null {
  for (const v of values) {
    const n = finite(v);
    if (n != null) return n;
  }
  return null;
}

function plain(value: any): any {
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toObject === 'function') return value.toObject();
  return value;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function person(p: any): { id: string; name: string } | null {
  if (!p || typeof p !== 'object') return null;
  const id = p.id != null && String(p.id) ? String(p.id) : '';
  const name = text(p.name, 160) || '';
  if (!id && !name) return null;
  return { id, name };
}

function addressOf(raw: unknown): DcAddress | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const address: DcAddress = {
    street: text(src.street, 160),
    city: text(src.city, 80),
    state: text(src.state, 40),
    zip: text(src.zip, 20),
  };
  if (!address.street && !address.city && !address.state && !address.zip) return null;
  return address;
}

function partyOf(raw: any): DcParty {
  return {
    name: joinName(raw?.firstName, raw?.lastName) || text(raw?.name, 160) || '',
    cell: phone(raw?.cell) || phone(raw?.phone) || phone(raw?.mobile),
    email: text(raw?.email, 160),
    address: addressOf(raw?.address),
  };
}

function coBuyerOf(raw: any): DcCoBuyer | null {
  if (!raw || typeof raw !== 'object') return null;
  const party = partyOf(raw);
  const relationship = text(raw.relationship, 80);
  const marked = raw.present === true;
  if (!marked && !party.name && !party.cell && !party.email && !party.address && !relationship) return null;
  return { ...party, relationship };
}

function stockOf(deal: any): string | null {
  return text(deal?.vehicle?.stockNumber, 40) || text(deal?.vehicle?.stock, 40);
}

function lenderOf(deal: any): string | null {
  return text(deal?.selectedLender?.name, 160);
}

function ymm(t: DealTrade): string | null {
  const parts = [t.year, t.make, t.model]
    .filter((p) => p !== undefined && p !== null && String(p).trim() !== '')
    .map((p) => String(p).trim());
  return parts.length ? parts.join(' ') : null;
}

function allowanceOf(t: DealTrade): number | null {
  const allowance = finite(t.allowance);
  if (t.allowance !== undefined && t.allowance !== null && allowance != null) return allowance;
  return finite(t.acv);
}

function tradeHasSomething(t: DcTrade): boolean {
  return [t.vin, t.ymm, t.mileage, t.allowance, t.payoff, t.lienholder].some((v) => v != null && v !== '');
}

function tradesOf(deal: any): DcTrade[] {
  return resolveTrades(deal)
    .map((t) => ({
      vin: text(t.vin, 32),
      ymm: ymm(t),
      mileage: finite(t.mileage),
      allowance: allowanceOf(t),
      payoff: finite(t.payoff),
      lienholder: text(t.lienholder, 160),
    }))
    .filter(tradeHasSomething);
}

function parseRebateRow(raw: unknown): DcRebate | null {
  if (typeof raw === 'number' || typeof raw === 'string') {
    const amount = finite(raw);
    return amount == null ? null : { name: null, amount };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const amount = firstFinite([src.amount, src.value, src.price]);
  if (amount == null) return null;
  return { name: text(src.name, 120) || text(src.label, 120), amount };
}

function parseRebates(raw: unknown): DcRebate[] | null {
  if (Array.isArray(raw)) {
    const rows = raw.map(parseRebateRow).filter((row): row is DcRebate => !!row);
    return rows.length ? rows : null;
  }
  const one = parseRebateRow(raw);
  return one ? [one] : null;
}

function rebatesOf(deal: any): DcRebate[] {
  const candidates = [deal?.rebates, deal?.fourSquare?.rebates, deal?.worksheet?.rebates, deal?.fourSquare?.rebate, deal?.rebate];
  for (const candidate of candidates) {
    const parsed = parseRebates(candidate);
    if (parsed) return parsed;
  }
  return [];
}

function parseProduct(raw: unknown): DcProduct | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const name = text(src.name, 120) || text(src.productName, 120) || text(src.label, 120);
  const price = firstFinite([src.price, src.retail, src.amount]);
  const cost = firstFinite([src.cost, src.dealerCost]);
  if (!name && price == null && cost == null) return null;
  return { name: name || 'Backend product', price, cost };
}

function productsOf(deal: any): DcProduct[] {
  const candidates = [
    deal?.backendProducts,
    deal?.backendProductLines,
    deal?.products,
    deal?.fourSquare?.backendProductLines,
    deal?.fourSquare?.products,
    deal?.fourSquare?.backendProducts,
    deal?.worksheet?.backendProducts,
  ];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const rows = candidate.map(parseProduct).filter((row): row is DcProduct => !!row);
    if (rows.length) return rows;
  }
  const total = firstFinite([
    Array.isArray(deal?.fourSquare?.backendProducts) ? undefined : deal?.fourSquare?.backendProducts,
    Array.isArray(deal?.backendProducts) ? undefined : deal?.backendProducts,
  ]);
  if (total == null) return [];
  return [{ name: 'Backend products', price: total, cost: null }];
}

function assertSnapshotSafe(value: unknown, path = 'snapshot'): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertSnapshotSafe(item, `${path}[${i}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) {
      console.error('[deal-desk] dc handoff refused sensitive field', `${path}.${key}`);
      throw new ApiError(500, 'Could not build a DealersCloud entry sheet.');
    }
    assertSnapshotSafe(child, `${path}.${key}`);
  }
}

function lenderRequired(deal: any): boolean {
  return !isCashDeal(deal) && !isPurchaseContract(deal);
}

export function buildSnapshot(deal: any): DcHandoffSnapshot {
  const fs = deal?.fourSquare || {};
  const selected = deal?.selectedLender || {};
  const analysis = deal?.analysis || {};
  const cash = isCashDeal(deal);
  const snapshot: DcHandoffSnapshot = {
    buyer: partyOf(deal?.customer),
    coBuyer: coBuyerOf(deal?.coBuyer),
    salesperson: text(deal?.salesperson?.name, 160) || text(deal?.worksheet?.salesRepName, 160),
    leadSource: text(deal?.worksheet?.leadSource, 160),
    vehicle: {
      stock: stockOf(deal),
      vin: text(deal?.vehicle?.vin, 32),
      year: finite(deal?.vehicle?.year),
      make: text(deal?.vehicle?.make, 80),
      model: text(deal?.vehicle?.model, 80),
      mileage: finite(deal?.vehicle?.mileage),
    },
    trades: tradesOf(deal),
    sellingPrice: firstFinite([fs.salePrice, deal?.vehicle?.price]),
    fees: { docFee: finite(fs.docFee), otherFees: finite(fs.otherFees) },
    cashDown: finite(fs.downPayment),
    rebates: rebatesOf(deal),
    lender: cash ? 'Cash' : lenderOf(deal),
    rate: cash ? null : firstFinite([selected.rate, fs.rate, analysis.estRate]),
    term: cash ? null : firstFinite([selected.term, fs.term, analysis.estTerm]),
    payment: cash ? null : firstFinite([selected.payment, fs.monthlyPayment, analysis.estPayment]),
    amountFinanced: cash ? null : finite(analysis.amountFinanced),
    cashDeal: cash,
    backendProducts: productsOf(deal),
  };
  assertSnapshotSafe(snapshot);
  return snapshot;
}

function show(v: unknown): string {
  if (v == null || v === '') return '—';
  return String(v);
}

function money(v: unknown): string {
  const n = finite(v);
  if (n == null) return '—';
  const sign = n < 0 ? '-' : '';
  const [whole, frac] = Math.abs(n).toFixed(2).split('.');
  return `${sign}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

function formatAddress(address: DcAddress | null | undefined): string {
  if (!address) return '—';
  const cityLine = [address.city, [address.state, address.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const line = [address.street, cityLine].filter(Boolean).join(', ');
  return line || '—';
}

function tradeLines(trades: unknown): string[] {
  if (!Array.isArray(trades) || !trades.length) return ['None'];
  const lines: string[] = [];
  trades.forEach((t, i) => {
    lines.push(
      `${i + 1}. VIN: ${show(t?.vin)}`,
      `   YMM: ${show(t?.ymm)}`,
      `   Mileage: ${show(t?.mileage)}`,
      `   Allowance: ${money(t?.allowance)}`,
      `   Payoff: ${money(t?.payoff)}`,
      `   Lienholder: ${show(t?.lienholder)}`,
    );
  });
  return lines;
}

function rebateLines(rebates: unknown): string[] {
  if (!Array.isArray(rebates) || !rebates.length) return ['Rebates: —'];
  return rebates.map((r, i) => `Rebate ${i + 1}: ${r?.name ? `${r.name} ` : ''}${money(r?.amount)}`);
}

function productLines(products: unknown): string[] {
  if (!Array.isArray(products) || !products.length) return ['None'];
  return products.map((p) => `${show(p?.name)}: price ${money(p?.price)}, cost ${money(p?.cost)}`);
}

/** Plain-text sheet. It reads the frozen snapshot only, plus the deal number. */
export function buildEntrySheet(snapshot: DcHandoffSnapshot | null | undefined, dealNumber?: number | null): string {
  const buyer = snapshot?.buyer || { name: '', cell: null, email: null, address: null };
  const co = snapshot?.coBuyer;
  const vehicle = snapshot?.vehicle;
  const fees = snapshot?.fees;
  const dealLine = dealNumber != null && Number.isFinite(Number(dealNumber)) ? `Deal #${dealNumber}` : 'Deal';
  return [
    'DealersCloud entry sheet',
    dealLine,
    `Order: ${DC_ENTRY_ORDER_LINE}`,
    '',
    'Customer search',
    `Phone: ${show(buyer.cell)}`,
    `Email: ${show(buyer.email)}`,
    `Name: ${show(buyer.name)}`,
    '',
    'Buyer',
    `Name: ${show(buyer.name)}`,
    `Cell: ${show(buyer.cell)}`,
    `Email: ${show(buyer.email)}`,
    `Address: ${formatAddress(buyer.address)}`,
    '',
    'Co-buyer',
    ...(co
      ? [
          `Name: ${show(co.name)}`,
          `Cell: ${show(co.cell)}`,
          `Email: ${show(co.email)}`,
          `Address: ${formatAddress(co.address)}`,
          `Relationship: ${show(co.relationship)}`,
        ]
      : ['None']),
    '',
    'Salesperson / lead source',
    `Salesperson: ${show(snapshot?.salesperson)}`,
    `Lead source: ${show(snapshot?.leadSource)}`,
    '',
    'Vehicle by stock',
    `Stock: ${show(vehicle?.stock)}`,
    `VIN: ${show(vehicle?.vin)}`,
    `Year: ${show(vehicle?.year)}`,
    `Make: ${show(vehicle?.make)}`,
    `Model: ${show(vehicle?.model)}`,
    `Mileage: ${show(vehicle?.mileage)}`,
    '',
    'Trades',
    ...tradeLines(snapshot?.trades),
    '',
    'Price / fees',
    `Selling price: ${money(snapshot?.sellingPrice)}`,
    `Doc fee: ${money(fees?.docFee)}`,
    `Other fees: ${money(fees?.otherFees)}`,
    '',
    'Down / rebates',
    `Cash down: ${money(snapshot?.cashDown)}`,
    ...rebateLines(snapshot?.rebates),
    '',
    ...(snapshot?.cashDeal
      ? ['Finance: Cash deal, no lender', 'Lender: Cash']
      : [
          'Finance',
          `Lender: ${show(snapshot?.lender)}`,
          `Rate: ${show(snapshot?.rate)}`,
          `Term: ${show(snapshot?.term)}`,
          `Payment: ${money(snapshot?.payment)}`,
          `Amount financed: ${money(snapshot?.amountFinanced)}`,
        ]),
    '',
    'Backend products',
    ...productLines(snapshot?.backendProducts),
    '',
    'Save as prospect/working',
    'Save the DealersCloud record as a prospect or working deal.',
    '',
  ].join('\n');
}

export function missingHandoffFields(deal: any): string[] {
  const missing: string[] = [];
  if (!partyOf(deal?.customer).name) missing.push('buyer name');
  if (!stockOf(deal)) missing.push('stock number');
  if (lenderRequired(deal) && !lenderOf(deal)) missing.push('lender');
  return missing;
}

function missingMessage(missing: string[]): string {
  if (missing.length === 1) return `Missing ${missing[0]}.`;
  const last = missing[missing.length - 1];
  return `Missing ${missing.slice(0, -1).join(', ')} and ${last}.`;
}

function hasFmApproval(deal: any): boolean {
  if (deal?.timestamps?.acceptedAt) return true;
  if ((deal?.offerAttempts || []).some((attempt: any) => attempt?.outcome === 'accepted')) return true;
  const stage = deal?.stage === 'follow_up' ? deal?.followUpFromStatus : deal?.stage;
  return stage === 'working' || stage === 'in_fi' || stage === 'signed' || stage === 'funded';
}

/** Null when the deal may be sent. Dead deals stay frozen, same as the rest of the desk. */
export function handoffDenial(deal: any): { statusCode: number; message: string } | null {
  if (deal?.dead?.at) return { statusCode: 409, message: 'This deal is marked Dead. Restore it first.' };
  const stage = deal?.stage === 'follow_up' ? deal?.followUpFromStatus : deal?.stage;
  if (stage === 'ready_for_fi' || hasFmApproval(deal)) return null;
  return {
    statusCode: 409,
    message: 'Send to DealersCloud is available when the deal is Ready for F&I or a Finance Manager has approved it.',
  };
}

function defined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
  return out as T;
}

function archiveCurrent(existing: any, now: Date): Record<string, unknown>[] {
  const cur = plain(existing);
  const prior = Array.isArray(cur?.history) ? cur.history.map((entry: any) => cloneJson(plain(entry))) : [];
  if (!cur?.snapshot || !cur?.status) return prior.slice(-HISTORY_LIMIT);
  const entry = defined({
    status: cur.status,
    requestedBy: person(cur.requestedBy) || undefined,
    requestedAt: cur.requestedAt,
    snapshot: cloneJson(cur.snapshot),
    fieldOrder: Array.isArray(cur.fieldOrder) ? [...cur.fieldOrder] : [...DC_HANDOFF_FIELD_ORDER],
    entrySheet: typeof cur.entrySheet === 'string' ? cur.entrySheet : undefined,
    dcDealId: text(cur.dcDealId, 64) || undefined,
    dcUrl: typeof cur.dcUrl === 'string' ? cur.dcUrl : undefined,
    note: text(cur.note, 1000) || undefined,
    updatedBy: cur.updatedBy ? person(cur.updatedBy) || undefined : undefined,
    updatedAt: cur.updatedAt,
    replacedAt: now,
  });
  return [...prior, entry].slice(-HISTORY_LIMIT);
}

export function planDcHandoffRequest(deal: any, actor: HandoffActor, now = new Date()) {
  const denial = handoffDenial(deal);
  if (denial) throw new ApiError(denial.statusCode, denial.message);
  const missing = missingHandoffFields(deal);
  if (missing.length) throw new ApiError(400, missingMessage(missing), missing);
  const snapshot = buildSnapshot(deal);
  const entrySheet = buildEntrySheet(snapshot, deal?.dealNumber);
  const dcHandoff = {
    status: 'requested' as const,
    requestedBy: { id: String(actor.id), name: actor.name || 'User' },
    requestedAt: now,
    snapshot,
    fieldOrder: [...DC_HANDOFF_FIELD_ORDER],
    entrySheet,
    history: archiveCurrent(deal?.dcHandoff, now),
  };
  return {
    dcHandoff,
    entrySheet,
    update: { $set: { dcHandoff, lastActivityAt: now } },
  };
}

export function canonicalDcUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ApiError(400, 'dcUrl must be an https link on dealerscloud.com or autodealerscloud.com.');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ApiError(400, 'dcUrl must be an https link on dealerscloud.com or autodealerscloud.com.');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const allowed = DC_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (url.protocol !== 'https:' || url.username || url.password || !allowed || !/^[a-z0-9.-]+$/.test(host) || host.includes('..')) {
    throw new ApiError(400, 'dcUrl must be an https link on dealerscloud.com or autodealerscloud.com.');
  }
  return url.href;
}

function optionalNote(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') throw new ApiError(400, 'Note must be text.');
  const note = raw.trim();
  if (!note) return null;
  if (note.length > 1000) throw new ApiError(400, 'Note is too long.');
  return note;
}

function optionalDcDealId(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new ApiError(400, 'dcDealId must be text.');
  const id = String(raw).trim();
  if (!DC_DEAL_NUMBER_PATTERN.test(id)) {
    throw new ApiError(400, DC_DEAL_NUMBER_MESSAGE);
  }
  return id;
}

/**
 * Move a requested handoff to entered or failed.
 * `entered` records the DealersCloud deal id and URL. The returned update
 * sets those two fields only, so an existing credit-app `externalRefs.dealersCloud.id` stays.
 */
export function planDcHandoffStatus(deal: any, body: any, actor: HandoffActor, now = new Date()) {
  const current = plain(deal?.dcHandoff);
  if (!current?.status || !current?.snapshot) throw new ApiError(409, 'Request a DealersCloud entry before updating it.');
  const status = body?.status;
  if (status !== 'entered' && status !== 'failed') throw new ApiError(400, 'status must be entered or failed.');
  const note = optionalNote(body?.note);
  const dcDealId = optionalDcDealId(body?.dcDealId);
  const dcUrl = body?.dcUrl == null || body?.dcUrl === '' ? null : canonicalDcUrl(body.dcUrl);
  if (status === 'entered') {
    if (!dcDealId) throw new ApiError(400, 'dcDealId is required when status is entered.');
    if (!dcUrl) throw new ApiError(400, 'dcUrl is required when status is entered.');
  }
  if (status === 'failed' && !note) throw new ApiError(400, 'A note is required when status is failed.');

  const snapshot = cloneJson(current.snapshot);
  assertSnapshotSafe(snapshot);
  const dcHandoff = defined({
    status,
    requestedBy: person(current.requestedBy) || { id: '', name: '' },
    requestedAt: current.requestedAt,
    snapshot,
    fieldOrder: Array.isArray(current.fieldOrder) ? [...current.fieldOrder] : [...DC_HANDOFF_FIELD_ORDER],
    entrySheet: typeof current.entrySheet === 'string' ? current.entrySheet : buildEntrySheet(snapshot, deal?.dealNumber),
    history: Array.isArray(current.history) ? current.history.map((entry: any) => cloneJson(plain(entry))) : [],
    dcDealId: dcDealId || undefined,
    dcUrl: dcUrl || undefined,
    note: note || undefined,
    updatedBy: { id: String(actor.id), name: actor.name || 'User' },
    updatedAt: now,
  });
  const $set: Record<string, unknown> = { dcHandoff, lastActivityAt: now };
  if (status === 'entered') {
    $set['externalRefs.dealersCloud.dealId'] = dcDealId;
    $set['externalRefs.dealersCloud.dealUrl'] = dcUrl;
  }
  return { dcHandoff, entrySheet: dcHandoff.entrySheet as string, update: { $set } };
}

export function parseHandoffListStatus(raw: unknown): DcHandoffStatus {
  if (raw === 'requested' || raw === 'entered' || raw === 'failed') return raw;
  throw new ApiError(400, 'status must be requested, entered, or failed.');
}

export function toDcHandoffDTO(raw: any) {
  const src = plain(raw);
  if (!src?.status) return null;
  return {
    status: src.status as DcHandoffStatus,
    requestedBy: person(src.requestedBy),
    requestedAt: src.requestedAt || null,
    snapshot: src.snapshot || null,
    fieldOrder: Array.isArray(src.fieldOrder) ? [...src.fieldOrder] : [...DC_HANDOFF_FIELD_ORDER],
    entrySheet: typeof src.entrySheet === 'string' ? src.entrySheet : null,
    dcDealId: src.dcDealId || null,
    dcUrl: src.dcUrl || null,
    note: src.note || null,
    updatedBy: src.updatedBy ? person(src.updatedBy) : null,
    updatedAt: src.updatedAt || null,
    history: Array.isArray(src.history) ? src.history.map((entry: any) => plain(entry)) : [],
  };
}

export function dealersCloudDetailRef(externalRefs: any) {
  const dc = externalRefs?.dealersCloud || {};
  const ref: {
    id?: string;
    source?: string;
    provider?: string;
    leadType?: string;
    dealId: string | null;
    dealUrl: string | null;
  } = {
    dealId: text(dc.dealId, 64),
    dealUrl: text(dc.dealUrl, 2000),
  };
  const id = text(dc.id, 64);
  const source = text(dc.source, 80);
  const provider = text(dc.provider, 80);
  const leadType = text(dc.leadType, 80);
  if (id) ref.id = id;
  if (source) ref.source = source;
  if (provider) ref.provider = provider;
  if (leadType) ref.leadType = leadType;
  return ref;
}

export async function saveDcHandoffRequest(deal: any, actor: HandoffActor, now = new Date()) {
  const planned = planDcHandoffRequest(deal, actor, now);
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, organizationId: deal.organizationId },
    planned.update,
    { new: true },
  );
  if (!updated) throw new ApiError(404, 'Deal not found');
  return { deal: updated, dcHandoff: planned.dcHandoff, entrySheet: planned.entrySheet };
}

export async function saveDcHandoffStatus(deal: any, body: unknown, actor: HandoffActor, now = new Date()) {
  const planned = planDcHandoffStatus(deal, body, actor, now);
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, organizationId: deal.organizationId },
    planned.update,
    { new: true },
  );
  if (!updated) throw new ApiError(404, 'Deal not found');
  return { deal: updated, dcHandoff: planned.dcHandoff, entrySheet: planned.entrySheet };
}

export async function listOrgHandoffs(orgId: string, status: DcHandoffStatus) {
  const rows = await DealDeskDeal.find({
    organizationId: new Types.ObjectId(orgId),
    'dcHandoff.status': status,
    'duplicateOf.at': null,
  })
    .select('dealNumber dcHandoff.status dcHandoff.requestedAt dcHandoff.snapshot dcHandoff.entrySheet customer.firstName customer.lastName vehicle.stockNumber')
    .sort({ 'dcHandoff.requestedAt': 1, _id: 1 })
    .limit(200)
    .lean();
  return rows.map((row: any) => {
    const snap = row.dcHandoff?.snapshot;
    const buyerName = text(snap?.buyer?.name, 160) || joinName(row.customer?.firstName, row.customer?.lastName) || '';
    const stock = text(snap?.vehicle?.stock, 40) || text(row.vehicle?.stockNumber, 40);
    const entrySheet = typeof row.dcHandoff?.entrySheet === 'string' ? row.dcHandoff.entrySheet : buildEntrySheet(snap, row.dealNumber);
    return {
      dealId: String(row._id),
      dealNumber: row.dealNumber,
      buyerName,
      stock,
      requestedAt: row.dcHandoff?.requestedAt || null,
      status: row.dcHandoff?.status,
      entrySheet,
    };
  });
}
