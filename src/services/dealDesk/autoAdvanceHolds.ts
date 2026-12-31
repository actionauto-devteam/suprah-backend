/**
 * Auto-advance holds. Prefer a false hold over a false advance.
 *
 * Before a deal moves itself forward, these checks look at recent thread
 * messages, FM notes, required documents, open price requests, stock/VIN
 * conflicts, unresolved needs-info, and a manual move-back lock.
 */
import { isCashDeal } from './constants';
import { isPurchaseContract } from './flags';
import { normalizeStockNumber } from './duplicateStock';

export interface HoldReason {
  code: string;
  label: string;
}

export interface AutoAdvanceHold {
  reasons: HoldReason[];
  at: Date;
}

export interface HoldContext {
  messages?: Array<{ body?: string; kind?: string; createdAt?: Date | string; authorName?: string }>;
  otherDeals?: Array<{
    _id?: unknown;
    dealNumber?: number;
    stage?: string;
    followUpFromStatus?: string | null;
    dead?: { at?: unknown } | null;
    duplicateOf?: { at?: unknown } | null;
    vehicle?: { stockNumber?: string | null; vin?: string | null } | null;
  }>;
  vehicle?: { status?: string | null; stockNumber?: string | null; vin?: string | null; isDeleted?: boolean | null } | null;
  now?: Date;
}

export const HOLD_LABELS: Record<string, string> = {
  customer_undecided: 'Customer is still shopping or has not decided',
  missing_documents: 'Auto-advance held: required documents are missing',
  documents_pending: 'A thread message says documents are missing or pending',
  lender_stips: 'Lender stipulations are still outstanding',
  price_request_open: 'An open price request is pending',
  stock_conflict: 'This stock number or VIN is on another active deal',
  vehicle_unavailable: 'The vehicle is sold or pending sold',
  needs_info: 'The deal has an unresolved needs-info item',
  manual_move_back: 'A person moved this deal back; auto-advance is held',
};

const UNDECIDED_PHRASES = [
  'still shopping',
  'looking at other',
  'looking at another',
  'comparing',
  'other offer',
  'other offers',
  'shopping around',
  'not sure which',
  'thinking about it',
  'waiting to decide',
  'hasn\'t decided',
  'has not decided',
  'not decided',
  'still looking',
  'other units',
  'other unit',
  'comparing offers',
  'comparing prices',
  'not ready to decide',
  'wants to shop',
  'going to shop',
];

const DOC_PENDING_PHRASES = [
  'pay stubs missing',
  'paystubs missing',
  'pay stub missing',
  'stubs missing',
  'missing pay stub',
  'missing paystub',
  'missing stubs',
  'docs missing',
  'documents missing',
  'missing docs',
  'missing documents',
  'doc missing',
  'stubs pending',
  'pay stubs pending',
  'docs pending',
  'documents pending',
  'waiting on stubs',
  'waiting on pay stub',
  'waiting on documents',
  'waiting on docs',
  'need pay stub',
  'needs pay stub',
  'need stubs',
  'proof of income missing',
  'proof of residence missing',
  'insurance missing',
  'license missing',
  'dl missing',
  'references missing',
  'still need stubs',
  'still need documents',
  'still need docs',
];

const PRICE_REQUEST_PHRASES = [
  'price request',
  'pricing approval',
  'discount request',
  'requesting a discount',
  'requested a discount',
  'price match',
  'needs a better price',
  'asking for a discount',
  'open price',
  'pending price',
  'price approval',
];

const STIP_OUTSTANDING_PHRASES = [
  'stip outstanding',
  'stips outstanding',
  'outstanding stip',
  'outstanding stips',
  'stips pending',
  'stip pending',
  'missing stip',
  'lender stip',
  'need stip',
  'needs stip',
];

const DOC_LABELS: Record<string, string> = {
  credit_app: 'Credit application',
  drivers_license: "Driver's license",
  proof_income: 'Proof of income / pay stubs',
  proof_residence: 'Proof of residence',
  insurance: 'Insurance',
  references: 'References',
  trade_title: 'Trade title',
};

const OPEN_PRICE_STATUSES = new Set(['open', 'pending', 'requested', 'waiting', 'submitted']);
const CLOSED_PRICE_STATUSES = new Set([
  'approved',
  'denied',
  'rejected',
  'closed',
  'cancelled',
  'canceled',
  'resolved',
  'answered',
  'accepted',
  'declined',
  'complete',
  'completed',
]);

const text = (value: unknown) => String(value ?? '').trim();
const lower = (value: unknown) => text(value).toLowerCase();

function hasDoc(deal: any, kind: string): boolean {
  return (deal?.documents || []).some((doc: any) => doc?.kind === kind);
}

function hasReferences(deal: any): boolean {
  if (hasDoc(deal, 'references')) return true;
  const refs = deal?.references || deal?.customer?.references || deal?.creditApp?.references;
  if (Array.isArray(refs) && refs.length > 0) return true;
  if (typeof refs === 'string' && refs.trim()) return true;
  return (deal?.documents || []).some((doc: any) => /reference/i.test(String(doc?.name || '')) || /reference/i.test(String(doc?.kind || '')));
}

/** Documents auto-advance treats as required for this deal. */
export function requiredHoldDocuments(deal: any): string[] {
  const listed = deal?.requiredDocuments || deal?.checklist?.requiredDocuments || deal?.stips?.requiredDocuments;
  if (Array.isArray(listed) && listed.length) return listed.map((item) => String(item));
  const tracksReferences = checklistTracksReferences(deal);
  if (isCashDeal(deal)) return ['drivers_license', 'proof_residence', 'insurance', ...(tracksReferences ? ['references'] : [])];
  if (isPurchaseContract(deal)) return ['drivers_license', 'proof_income', 'proof_residence', 'insurance', ...(tracksReferences ? ['references'] : [])];
  return ['credit_app', 'drivers_license', 'proof_income', 'proof_residence', 'insurance', ...(tracksReferences ? ['references'] : [])];
}

function checklistTracksReferences(deal: any): boolean {
  const bags = [deal?.checklist, deal?.stips, deal?.requiredDocuments, deal?.stipulations];
  const blob = JSON.stringify(bags).toLowerCase();
  if (blob.includes('reference')) return true;
  if (deal?.referencesRequired === true || deal?.checklist?.references === true) return true;
  return false;
}

export function missingHoldDocuments(deal: any): HoldReason[] {
  const missing: HoldReason[] = [];
  for (const kind of requiredHoldDocuments(deal)) {
    const present = kind === 'references' ? hasReferences(deal) : hasDoc(deal, kind);
    if (!present) missing.push({ code: 'missing_documents', label: `Auto-advance held: ${DOC_LABELS[kind] || kind.replace(/_/g, ' ')} is missing` });
  }
  const stipItems = outstandingStipItems(deal);
  for (const item of stipItems) missing.push(item);
  return missing;
}

function outstandingStipItems(deal: any): HoldReason[] {
  const out: HoldReason[] = [];
  const bags = [deal?.stips, deal?.lenderStips, deal?.checklist?.stips, deal?.selectedLender?.stips];
  for (const bag of bags) {
    if (!bag) continue;
    const rows = Array.isArray(bag) ? bag : Array.isArray(bag.items) ? bag.items : [];
    for (const row of rows) {
      const status = lower(row?.status || row?.state);
      const done = row?.received === true || row?.complete === true || row?.satisfied === true || ['received', 'complete', 'satisfied', 'cleared', 'done'].includes(status);
      if (done) continue;
      const label = text(row?.label || row?.name || row?.kind || row) || 'Lender stipulation';
      out.push({ code: 'lender_stips', label: `${label} is outstanding` });
    }
  }
  for (const flag of deal?.analysis?.flags || []) {
    const code = lower(flag?.code);
    const message = text(flag?.message);
    if (code.includes('stip') || /stip/i.test(message)) {
      if (flag?.level === 'block' || flag?.level === 'warn' || /outstanding|missing|pending/i.test(message)) {
        out.push({ code: 'lender_stips', label: message || 'Lender stipulation outstanding' });
      }
    }
  }
  return out;
}

function lastAnchorAt(deal: any): number {
  const times: number[] = [];
  const approved = deal?.timestamps?.approvedAt;
  if (approved) times.push(new Date(approved).getTime());
  if (deal?.stageEnteredAt) times.push(new Date(deal.stageEnteredAt).getTime());
  const history = deal?.stageHistory || [];
  if (history.length) {
    const last = history[history.length - 1];
    if (last?.enteredAt) times.push(new Date(last.enteredAt).getTime());
  }
  const finite = times.filter((n) => Number.isFinite(n) && n > 0);
  return finite.length ? Math.max(...finite) : 0;
}

function recentTexts(deal: any, ctx?: HoldContext): string[] {
  const since = lastAnchorAt(deal);
  const texts: string[] = [];
  const pushIfRecent = (body: unknown, at?: unknown) => {
    const value = text(body);
    if (!value) return;
    if (since && at) {
      const ms = new Date(at as any).getTime();
      if (Number.isFinite(ms) && ms < since) return;
    }
    texts.push(value);
  };

  for (const msg of ctx?.messages || deal?.threadMessages || deal?.messages || []) {
    if (msg?.kind === 'system' && /^auto-advanced/i.test(text(msg.body))) continue;
    pushIfRecent(msg?.body, msg?.createdAt);
  }
  for (const note of deal?.fmNotes || deal?.notes || []) {
    pushIfRecent(note?.text || note?.body || note, note?.createdAt);
  }
  for (const match of [...(deal?.lenderMatches || []), deal?.selectedLender].filter(Boolean)) {
    for (const note of match?.fmNotes || []) pushIfRecent(note?.text, note?.createdAt);
    for (const line of match?.notes || []) pushIfRecent(line, match?.selectedAt);
  }
  if (deal?.needsInfoNote) texts.push(String(deal.needsInfoNote));
  if (deal?.fourSquare?.priceComments) texts.push(String(deal.fourSquare.priceComments));
  return texts;
}

function matchesAny(haystack: string, phrases: string[]): boolean {
  const blob = haystack.toLowerCase();
  return phrases.some((phrase) => blob.includes(phrase));
}

/** Nested mongoose paths read as {} when nothing was stored. */
function requestRecord(item: any): any {
  if (!item || item === true || typeof item !== 'object') return item;
  if (typeof item.toObject === 'function') {
    try {
      return item.toObject();
    } catch {
      return item;
    }
  }
  return item;
}

function realPriceRequest(item: any): boolean {
  if (item === true) return true;
  const rec = requestRecord(item);
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (lower(rec.status || rec.state)) return true;
  if (rec.pending === true || rec.open === true) return true;
  if (typeof rec.amount === 'number' && Number.isFinite(rec.amount)) return true;
  if (text(rec.note)) return true;
  if (rec.requestedAt) return true;
  return false;
}

function recordIsOpen(item: any): boolean {
  if (item === true) return true;
  if (!realPriceRequest(item)) return false;
  const rec = requestRecord(item);
  if (rec.resolved === true || rec.answered === true || rec.closed === true || rec.cleared === true) return false;
  const status = lower(rec.status || rec.state);
  if (status && CLOSED_PRICE_STATUSES.has(status)) return false;
  if (!status || OPEN_PRICE_STATUSES.has(status) || rec.pending === true || rec.open === true) return true;
  // A real request with an unknown status is still unresolved.
  return true;
}

function priceRequestOpen(deal: any, texts: string[]): boolean {
  const candidates = [deal?.priceRequest, deal?.pricingApproval, deal?.discountRequest, deal?.openPriceRequest];
  for (const item of candidates) {
    if (recordIsOpen(item)) return true;
  }
  if (Array.isArray(deal?.priceRequests) && deal.priceRequests.some((item: any) => recordIsOpen(item))) return true;
  return texts.some((body) => matchesAny(body, PRICE_REQUEST_PHRASES) && !/\b(approved|cleared|resolved|denied|answered|closed)\b/i.test(body));
}

/** True only when a real unresolved price request exists on the deal or in recent thread text. */
export function hasOpenPriceRequest(deal: any, ctx?: HoldContext): boolean {
  return priceRequestOpen(deal, recentTexts(deal, ctx || deal?.autoAdvanceHoldContext));
}

function normalizeVin(value: unknown): string {
  return text(value).toUpperCase().replace(/\s+/g, '');
}

function vehicleSoldStatus(status: unknown): boolean {
  const value = lower(status);
  return value === 'sold' || value === 'pending sold' || value === 'pending_sold' || value === 'pendingsold' || value.includes('pending sold');
}

export function materialFingerprint(deal: any, ctx?: HoldContext): string {
  const docs = (deal?.documents || [])
    .map((d: any) => `${d.kind || ''}:${d._id || d.name || ''}`)
    .sort()
    .join(',');
  const messages = (ctx?.messages || deal?.threadMessages || [])
    .map((m: any) => `${m.createdAt || ''}:${text(m.body).slice(0, 80)}`)
    .join('|');
  return [
    docs,
    deal?.vehicle?.vin,
    deal?.vehicle?.stockNumber,
    deal?.fourSquare?.salePrice,
    deal?.needsInfoNote || '',
    deal?.stage,
    deal?.priceRequest?.status || '',
    messages,
  ].join('::');
}

export function manualMoveBackActive(deal: any, ctx?: HoldContext): boolean {
  const lock = deal?.autoAdvance?.manualMoveBack;
  if (!lock?.at) return false;
  if (lock.clearedAt) return false;
  // A send-back holds until a person moves the deal forward. A Deal Builder
  // re-run, a new document, or a system thread entry must not release it.
  return true;
}

function pushReason(reasons: HoldReason[], code: string, label?: string) {
  if (reasons.some((row) => row.code === code && row.label === (label || HOLD_LABELS[code]))) return;
  reasons.push({ code, label: label || HOLD_LABELS[code] || code });
}

/** Pure hold evaluation. Empty reasons means auto-advance may proceed. */
export function evaluateAutoAdvanceHolds(deal: any, ctx?: HoldContext): HoldReason[] {
  const reasons: HoldReason[] = [];
  const texts = recentTexts(deal, ctx);

  if (texts.some((body) => matchesAny(body, UNDECIDED_PHRASES))) {
    pushReason(reasons, 'customer_undecided');
  }

  const missingDocs = missingHoldDocuments(deal);
  for (const item of missingDocs) {
    if (!reasons.some((row) => row.code === item.code && row.label === item.label)) reasons.push(item);
  }

  if (texts.some((body) => matchesAny(body, DOC_PENDING_PHRASES))) {
    pushReason(reasons, 'documents_pending');
  }
  if (texts.some((body) => matchesAny(body, STIP_OUTSTANDING_PHRASES))) {
    pushReason(reasons, 'lender_stips');
  }

  if (priceRequestOpen(deal, texts)) {
    pushReason(reasons, 'price_request_open');
  }

  const stock = normalizeStockNumber(deal?.vehicle?.stockNumber);
  const vin = normalizeVin(deal?.vehicle?.vin);
  const selfId = String(deal?._id || deal?.id || '');
  for (const other of ctx?.otherDeals || []) {
    if (selfId && String(other._id || '') === selfId) continue;
    if (other.dead?.at) continue;
    if (other.duplicateOf?.at) continue;
    if (other.stage === 'funded' || other.stage === 'cancelled') continue;
    const otherStock = normalizeStockNumber(other.vehicle?.stockNumber);
    const otherVin = normalizeVin(other.vehicle?.vin);
    const stockHit = !!(stock && otherStock && stock === otherStock);
    const vinHit = !!(vin && otherVin && vin === otherVin);
    if (!stockHit && !vinHit) continue;
    pushReason(reasons, 'stock_conflict', `Stock or VIN is on deal #${other.dealNumber || other._id}`);
    const otherStage = other.stage === 'follow_up' ? String(other.followUpFromStatus || '') : String(other.stage || '');
    if (['working', 'in_fi', 'signed'].includes(otherStage)) {
      pushReason(reasons, 'vehicle_unavailable', 'Vehicle is pending sold on another deal');
    }
  }

  if (ctx?.vehicle && vehicleSoldStatus(ctx.vehicle.status)) {
    pushReason(reasons, 'vehicle_unavailable', ctx.vehicle.status === 'Sold' || lower(ctx.vehicle.status) === 'sold' ? 'Vehicle is sold in inventory' : 'Vehicle is pending sold in inventory');
  }

  const soldFlag = deal?.vehicleSold;
  if (soldFlag?.at && !soldFlag?.resolvedAt) {
    if (soldFlag.source === 'deal' || soldFlag.soldOnDealNumber) {
      pushReason(reasons, 'stock_conflict', `Stock or VIN sold on deal #${soldFlag.soldOnDealNumber || soldFlag.soldOnDealId || ''}`.trim());
    }
    pushReason(
      reasons,
      'vehicle_unavailable',
      soldFlag.soldOnDealNumber
        ? `Stock ${soldFlag.stockNumber || deal?.vehicle?.stockNumber || ''} sold on Deal #${soldFlag.soldOnDealNumber}`.trim()
        : soldFlag.source === 'dealerscloud'
          ? 'Vehicle is sold in DealersCloud'
          : 'The vehicle is sold or pending sold',
    );
  }

  if (deal?.stage === 'needs_info' || text(deal?.needsInfoNote)) {
    pushReason(reasons, 'needs_info');
  }
  const infoItems = deal?.needsInfoItems || deal?.needsInfo?.items;
  if (Array.isArray(infoItems) && infoItems.some((item: any) => item && item.resolved !== true && item.done !== true && lower(item.status) !== 'resolved')) {
    pushReason(reasons, 'needs_info');
  }

  if (manualMoveBackActive(deal, ctx)) {
    pushReason(reasons, 'manual_move_back');
  }

  return reasons;
}

export function holdPayload(reasons: HoldReason[], at = new Date()): AutoAdvanceHold | null {
  if (!reasons.length) return null;
  return { reasons: reasons.map((row) => ({ code: row.code, label: row.label })), at };
}

export function storedHold(deal: any): AutoAdvanceHold | null {
  const hold = deal?.autoAdvanceHold || deal?.autoAdvance?.hold;
  if (!hold || !Array.isArray(hold.reasons) || !hold.reasons.length) return null;
  return {
    reasons: hold.reasons.map((row: any) => ({ code: String(row.code || ''), label: String(row.label || HOLD_LABELS[row.code] || row.code || '') })),
    at: hold.at ? new Date(hold.at) : new Date(),
  };
}
