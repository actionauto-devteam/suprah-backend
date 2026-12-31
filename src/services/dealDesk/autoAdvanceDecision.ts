/**
 * Pure decisions for Deal Desk auto-advance.
 *
 * The engine moves one stage at a time and never backward:
 *   Waiting pickup → In review → (Deal Builder) → Structured → Ready for F&I.
 * It stops at Ready for F&I. A paused deal is left where a person put the hold.
 */
import { enteredNumber, fiAdvanceProblems, fiGateMessage, submitMissing } from './completeness';
import { isCashDeal, STAGE_LABELS } from './constants';
import { autoAdvanceMinReadiness, autoSigningTextEnabled, isPurchaseContract } from './flags';
import { evaluateAutoAdvanceHolds, holdPayload, type HoldContext, type HoldReason } from './autoAdvanceHolds';

export interface Blocker {
  code: string;
  label: string;
}

export interface AutoHistoryEntry {
  from: string;
  to: string;
  at: Date;
  by: 'auto';
  reasons: string[];
  readiness: number | null;
  lenderId: string | null;
}

export type AdvanceAction = 'move' | 'select_lender' | 'run_builder' | 'wait' | 'stop';

export interface AdvanceDecision {
  action: AdvanceAction;
  to?: 'picked_up' | 'ready_for_fi';
  reasons: string[];
  blockers: Blocker[];
  lender?: any;
  status: 'paused' | 'waiting' | 'advancing' | 'ready' | 'stopped';
}

const FORWARD: Record<string, string> = {
  submitted: 'picked_up',
  structured: 'ready_for_fi',
};

/** True only for the next legal auto step. Skips and backward moves are false. */
export function isAutoForward(from: string, to: string): boolean {
  return FORWARD[from] === to;
}

const hasRate = (value: unknown) => {
  const n = enteredNumber(value);
  return n != null && n >= 0;
};
const hasTerm = (value: unknown) => {
  const n = enteredNumber(value);
  return n != null && n >= 1;
};
const hasPayment = (value: unknown) => {
  const n = enteredNumber(value);
  return n != null && n > 0;
};

/**
 * Remaining backend-product room for a lender, in dollars.
 * Lender caps and book values are not on the match yet. A later change can
 * set `backendRoom` on the match. Until then every lender ties at 0 and the
 * matrix order (best eligible fit) wins.
 */
export function backendProductRoom(match: any): number {
  const room = match?.backendRoom;
  return typeof room === 'number' && Number.isFinite(room) ? room : 0;
}

function sameLender(a: any, b: any): boolean {
  if (!a || !b) return false;
  if (a.lenderId && b.lenderId && String(a.lenderId) === String(b.lenderId)) return true;
  if (a.partnerKey && b.partnerKey && a.partnerKey === b.partnerKey) return true;
  return !!(a.name && b.name && a.name === b.name);
}

/** True when eligibility hard-failed this lender or it is listed in doesntQualify. */
export function lenderDoesntQualify(match: any, doesntQualify?: any[] | null): boolean {
  if (!match) return false;
  if (match.eligibility?.status === 'ineligible') return true;
  return (doesntQualify || []).some((item) => sameLender(item, match));
}

/** Top eligible lender. Failing fits and doesntQualify lenders are not eligible. Equal room keeps matrix order. */
export function pickAutoLender(matches: any[] | null | undefined, doesntQualify?: any[] | null): any | null {
  const eligible = (matches || []).filter((m) => m && m.fit !== 'fail' && !lenderDoesntQualify(m, doesntQualify));
  if (!eligible.length) return null;
  return [...eligible].sort((a, b) => backendProductRoom(b) - backendProductRoom(a))[0];
}

export function structureFingerprint(deal: any): string {
  const docs = (deal?.documents || [])
    .map((d: any) => `${d.kind || ''}:${d._id || d.name || ''}`)
    .sort()
    .join(',');
  const fs = deal?.fourSquare || {};
  const ca = deal?.creditApp || {};
  const v = deal?.vehicle || {};
  return [
    docs,
    fs.salePrice,
    fs.downPayment,
    fs.purchaseType,
    fs.downPaymentMethod,
    fs.rate,
    fs.term,
    fs.monthlyPayment,
    fs.desiredTerm,
    fs.taxRate,
    fs.docFee,
    fs.otherFees,
    fs.backendProducts,
    ca.grossMonthlyIncome,
    ca.consent?.granted ? 1 : 0,
    ca.creditScore,
    v.vin,
    v.stockNumber,
    v.price,
    v.year,
    v.make,
    v.model,
    v.bookValue,
    (deal?.trades || []).map((t: any) => `${t?.allowance ?? ''}:${t?.payoff ?? ''}:${t?.acv ?? ''}`).join(','),
    deal?.tradeIn?.allowance,
    deal?.tradeIn?.payoff,
    deal?.tradeIn?.acv,
  ].join('|');
}

const STRUCTURE_GATE_ERROR = /can't move to Structured until these are complete/i;

/**
 * Skip another automatic run only after a real builder exception on the same
 * inputs. A Structured-gate refusal is not a failure. Older failures with no
 * stored reason were that gate thrown as a crash, so they can run again.
 */
export function shouldSkipBuilder(deal: any): boolean {
  const auto = deal?.autoAdvance;
  if (auto?.builderResult !== 'failed') return false;
  if (auto?.builderFingerprint !== structureFingerprint(deal)) return false;
  const error = String(auto?.builderError || '').trim();
  if (!error) return false;
  if (STRUCTURE_GATE_ERROR.test(error)) return false;
  return true;
}

/** Short, safe text from a builder exception. Never a stack or a secret. */
export function builderErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 240);
  return cleaned || 'Something unexpected failed while pricing this deal';
}

/** What the desk should read when the builder itself stopped. */
export function builderFailureLabel(deal: any): string {
  const reason = String(deal?.autoAdvance?.builderError || '').replace(/\s+/g, ' ').trim();
  if (!reason) {
    return 'Deal Builder stopped before it could structure this deal. Add the selling price, income, credit authorization, or missing documents and it will run again.';
  }
  return `Deal Builder stopped: ${reason}`;
}

/** Upstream name for the same builder-failure label. */
export function builderFailedLabel(deal: any): string {
  return builderFailureLabel(deal);
}

const PAYMENT_METHOD_LABEL = "Pick the payment method (cash, check, cashier's check, or card)";

/** Packet items that still stop a move to Structured, in the words the desk should see. */
export function packetBlockers(deal: any): Blocker[] {
  return fiAdvanceProblems(deal).map((item) => ({
    code: item.code,
    label: item.code === 'payment_method' ? PAYMENT_METHOD_LABEL : item.label,
  }));
}

function lenderRequired(deal: any): boolean {
  return !isCashDeal(deal) && !isPurchaseContract(deal);
}

function selectedEligible(deal: any): any | null {
  const selected = deal?.selectedLender;
  if (!selected || lenderDoesntQualify(selected, deal?.doesntQualify)) return null;
  const matches = deal?.lenderMatches || [];
  const found = matches.find((m: any) => sameLender(selected, m));
  if (found) return found.fit !== 'fail' && !lenderDoesntQualify(found, deal?.doesntQualify) ? found : null;
  if (selected.fit && selected.fit !== 'fail') return selected;
  return null;
}

function numberGaps(deal: any, lender: any): string[] {
  const gaps: string[] = [];
  const price = (enteredNumber(deal?.fourSquare?.salePrice) || 0) > 0 || (enteredNumber(deal?.vehicle?.price) || 0) > 0;
  if (!price) gaps.push('Sale price');
  if (enteredNumber(deal?.analysis?.amountFinanced) == null) gaps.push('Amount financed');
  if (isCashDeal(deal)) return gaps;
  if (isPurchaseContract(deal)) {
    if (!hasRate(deal?.fourSquare?.rate)) gaps.push('Rate');
    if (!hasTerm(deal?.fourSquare?.term)) gaps.push('Term');
    if (!hasPayment(deal?.fourSquare?.monthlyPayment)) gaps.push('Monthly payment');
    return gaps;
  }
  const rate = lender?.rate ?? deal?.analysis?.estRate;
  const term = lender?.term ?? deal?.analysis?.estTerm;
  const payment = lender?.payment ?? deal?.analysis?.estPayment;
  if (!hasRate(rate)) gaps.push('Rate');
  if (!hasTerm(term)) gaps.push('Term');
  if (!hasPayment(payment)) gaps.push('Monthly payment');
  return gaps;
}

function wait(blockers: Blocker[], status: AdvanceDecision['status'] = 'waiting'): AdvanceDecision {
  return { action: 'wait', reasons: [], blockers, status };
}

function stop(status: AdvanceDecision['status']): AdvanceDecision {
  return { action: 'stop', reasons: [], blockers: [], status };
}

export function holdBlockers(deal: any, ctx?: HoldContext): HoldReason[] {
  return evaluateAutoAdvanceHolds(deal, ctx || deal?.autoAdvanceHoldContext);
}

/** Missing proof of income, residence, or insurance does not stop the builder at pickup. */
export function holdsBlockingAdvance(deal: any, ctx?: HoldContext): HoldReason[] {
  const holds = holdBlockers(deal, ctx);
  if (String(deal?.stage || '') !== 'picked_up') return holds;
  return holds.filter((hold) => hold.code !== 'missing_documents');
}

function decideAdvanceCore(deal: any, opts?: { minReadiness?: number }): AdvanceDecision {
  const stage = String(deal?.stage || '');
  const min = opts?.minReadiness ?? autoAdvanceMinReadiness();

  if (stage === 'processing') return wait([{ code: 'builder', label: 'Deal Builder is running' }], 'advancing');
  if (stage === 'ready_for_fi') return stop('ready');
  if (!['submitted', 'picked_up', 'structured'].includes(stage)) return stop('stopped');

  if (stage === 'submitted') {
    const blocks = submitMissing(deal);
    if (blocks.length) return wait(blocks.map((item) => ({ code: item.code, label: item.label })));
    return { action: 'move', to: 'picked_up', reasons: ['Required intake items are in'], blockers: [], status: 'advancing' };
  }

  if (stage === 'picked_up') {
    const blocks = packetBlockers(deal);
    const hasDocs = (deal?.documents || []).length > 0;
    const analyzed = !!deal?.analysis?.computedAt;
    // A document can fill an empty field. Run once for that, then name every
    // item that is still open. Never replace that list with a generic lock.
    if (blocks.length) {
      if (hasDocs && !analyzed && !shouldSkipBuilder(deal)) {
        return { action: 'run_builder', reasons: ['Run the Deal Builder'], blockers: [], status: 'advancing' };
      }
      return wait(blocks);
    }
    if (shouldSkipBuilder(deal)) return wait([{ code: 'builder', label: builderFailureLabel(deal) }]);
    return { action: 'run_builder', reasons: ['Run the Deal Builder'], blockers: [], status: 'advancing' };
  }

  const cash = isCashDeal(deal);
  const contract = isPurchaseContract(deal);
  const chosen = selectedEligible(deal);
  if (lenderRequired(deal) && !chosen) {
    const pick = pickAutoLender(deal?.lenderMatches, deal?.doesntQualify);
    if (pick) return { action: 'select_lender', lender: pick, reasons: [`Select ${pick.name}`], blockers: [], status: 'advancing' };
  }

  const blockers: Blocker[] = [];
  if (lenderRequired(deal) && !chosen) blockers.push({ code: 'lender', label: 'Eligible lender' });
  const readiness = typeof deal?.analysis?.readiness === 'number' && Number.isFinite(deal.analysis.readiness) ? deal.analysis.readiness : null;
  if (readiness == null || readiness < min) {
    blockers.push({ code: 'readiness', label: `Readiness ${readiness ?? 'not scored'} is below ${min}` });
  }
  for (const gap of numberGaps(deal, chosen)) blockers.push({ code: 'numbers', label: gap });
  for (const item of fiAdvanceProblems(deal)) blockers.push({ code: item.code, label: item.label });
  const gate = fiGateMessage(deal, 'structured', 'ready_for_fi');
  if (blockers.length || gate) {
    return wait(blockers.length ? blockers : [{ code: 'gate', label: 'F&I packet' }]);
  }

  const reasons = [
    `Readiness ${readiness}`,
    cash ? 'Cash deal' : contract ? 'Purchase contract' : `Lender ${chosen?.name || deal?.selectedLender?.name || ''} selected`.trim(),
    'Price, amount financed, rate, term, and payment are set',
    'No stipulations blocking F&I',
  ];
  if (cash) reasons[2] = 'Price and amount financed are set';
  return { action: 'move', to: 'ready_for_fi', reasons, blockers: [], status: 'advancing' };
}

export function decideAdvance(deal: any, opts?: { minReadiness?: number; holdContext?: HoldContext }): AdvanceDecision {
  if (deal?.autoAdvance?.paused) return { action: 'stop', reasons: ['Paused by a person'], blockers: [], status: 'paused' };
  if (deal?.dead?.at) return stop('stopped');
  if (deal?.duplicateOf?.at) return stop('stopped');
  const decision = decideAdvanceCore(deal, opts);
  const stage = String(deal?.stage || '');
  const holds = holdsBlockingAdvance(deal, opts?.holdContext);
  if (holds.length && ['submitted', 'picked_up', 'structured'].includes(stage) && decision.action !== 'stop') {
    const extra = decision.blockers.filter((item) => !holds.some((hold) => hold.code === item.code && hold.label === item.label));
    return wait([...holds.map((item) => ({ code: item.code, label: item.label })), ...extra]);
  }
  return decision;
}

export function makeAutoHistory(input: {
  from: string;
  to: string;
  at?: Date;
  reasons: string[];
  readiness?: number | null;
  lenderId?: string | null;
}): AutoHistoryEntry {
  return Object.freeze({
    from: input.from,
    to: input.to,
    at: input.at || new Date(),
    by: 'auto' as const,
    reasons: [...input.reasons],
    readiness: input.readiness ?? null,
    lenderId: input.lenderId ?? null,
  });
}

export function autoAdvanceNote(entry: { to: string; readiness?: number | null }, deal: any): string {
  const label = STAGE_LABELS[entry.to as keyof typeof STAGE_LABELS] || entry.to;
  if (entry.to === 'ready_for_fi') {
    const readiness = entry.readiness != null ? `readiness ${entry.readiness}` : 'readiness met';
    const cash = isCashDeal(deal);
    const contract = isPurchaseContract(deal);
    const lender = deal?.selectedLender?.name;
    const who = lender ? `, lender ${lender} selected` : cash ? ', cash deal' : contract ? ', purchase contract' : '';
    return `Auto-advanced to Ready for F&I: ${readiness}${who}, all stips in.`;
  }
  if (entry.to === 'picked_up') return 'Auto-advanced to In review: required intake items are in.';
  return `Auto-advanced to ${label}.`;
}

const SSN_RE = /\b\d{3}-?\d{2}-?\d{4}\b/;
const DOB_RE = /\b(?:19|20)\d{2}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/;

function sensitive(value: unknown): boolean {
  const text = String(value ?? '');
  return SSN_RE.test(text) || DOB_RE.test(text);
}

/** Customer prompt. First name and vehicle only — never SSN, DOB, phone, or email. */
export function draftSigningText(deal: any): string {
  const first = String(deal?.customer?.firstName || '').trim();
  const name = first && !sensitive(first) ? first : 'there';
  const vehicleBits = [deal?.vehicle?.year, deal?.vehicle?.make, deal?.vehicle?.model].filter((part) => part && !sensitive(part));
  const vehicle = vehicleBits.length ? ` on the ${vehicleBits.join(' ')}` : '';
  const lender = deal?.selectedLender?.name && !sensitive(deal.selectedLender.name) ? ` with ${deal.selectedLender.name}` : '';
  return `Hi ${name}, your deal${vehicle} is approved${lender}. Come in to sign when you are ready.`;
}

export function readyMessage(input: { dealNumber: number | string; customerName: string; lenderName: string }): string {
  return `System: Deal #${input.dealNumber} ${input.customerName} is approved with ${input.lenderName}. Bring them in for signing.`;
}

export function dealLink(dealId: string): string {
  return `/crm/deal-desk/${dealId}`;
}

export function historyOf(deal: any): AutoHistoryEntry[] {
  const rows = deal?.autoAdvance?.history || [];
  return rows.map((row: any) => ({
    from: row.from,
    to: row.to,
    at: row.at,
    by: 'auto' as const,
    reasons: Array.isArray(row.reasons) ? [...row.reasons] : [],
    readiness: row.readiness ?? null,
    lenderId: row.lenderId ?? null,
  }));
}

export function signingOf(deal: any): { status: 'pending' | 'sent'; body: string; draftedAt: Date | null; sentAt: Date | null } | null {
  const text = deal?.autoAdvance?.signingText;
  if (!text?.body) return null;
  return {
    status: text.status === 'sent' ? 'sent' : 'pending',
    body: String(text.body),
    draftedAt: text.draftedAt || null,
    sentAt: text.sentAt || null,
  };
}

export interface AutoAdvanceView {
  enabled: boolean;
  paused: boolean;
  status: 'off' | 'paused' | 'waiting' | 'advancing' | 'ready' | 'stopped';
  label: string;
  waitingOn: string[];
  blockers: Blocker[];
  lastMove: AutoHistoryEntry | null;
}

export function autoAdvanceStatus(deal: any, opts?: { enabled?: boolean; minReadiness?: number }): AutoAdvanceView {
  const enabled = opts?.enabled !== false;
  const history = historyOf(deal);
  const lastMove = history.length ? history[history.length - 1] : null;
  if (!enabled) {
    return { enabled: false, paused: !!deal?.autoAdvance?.paused, status: 'off', label: 'Auto: off', waitingOn: [], blockers: [], lastMove };
  }
  if (deal?.autoAdvance?.paused) {
    return { enabled: true, paused: true, status: 'paused', label: 'Auto: paused', waitingOn: [], blockers: [], lastMove };
  }
  const decision = decideAdvance(deal, { minReadiness: opts?.minReadiness });
  const waitingOn = decision.blockers.map((item) => item.label);
  const status = decision.status;
  const held = decision.blockers.some((item) => HOLD_STATUS_CODES.has(item.code));
  const label =
    status === 'ready'
      ? 'Auto: Ready for F&I'
      : status === 'stopped'
        ? 'Auto: stopped'
        : status === 'advancing'
          ? deal?.stage === 'processing'
            ? 'Auto: structuring'
            : 'Auto: moving forward'
          : held && waitingOn[0]
            ? `Auto: held — ${waitingOn[0]}`
            : waitingOn[0]
              ? `Auto: waiting on ${waitingOn[0]}`
              : 'Auto: checking';
  return { enabled: true, paused: false, status, label, waitingOn, blockers: decision.blockers, lastMove };
}

const HOLD_STATUS_CODES = new Set([
  'customer_undecided',
  'missing_documents',
  'documents_pending',
  'lender_stips',
  'price_request_open',
  'stock_conflict',
  'vehicle_unavailable',
  'needs_info',
  'manual_move_back',
]);

export function currentHold(deal: any, ctx?: HoldContext) {
  return holdPayload(holdsBlockingAdvance(deal, ctx || deal?.autoAdvanceHoldContext));
}

export function readyRecipients(deal: any, settings: { financeManagerIds?: unknown[]; managerIds?: unknown[] } | null | undefined, managerUserIds: string[] = []): string[] {
  if (deal?.financeManager?.id) return [String(deal.financeManager.id)];
  const ids = new Set<string>();
  for (const id of settings?.financeManagerIds || []) if (id) ids.add(String(id));
  for (const id of settings?.managerIds || []) if (id) ids.add(String(id));
  for (const id of managerUserIds) if (id) ids.add(String(id));
  return [...ids];
}

export function alternativeRecipients(deal: any, settings: { financeManagerIds?: unknown[]; managerIds?: unknown[] } | null | undefined, managerUserIds: string[] = []): string[] {
  const ids = new Set<string>();
  if (deal?.salesperson?.id) ids.add(String(deal.salesperson.id));
  if (deal?.financeManager?.id) ids.add(String(deal.financeManager.id));
  else {
    for (const id of readyRecipients(deal, settings, managerUserIds)) ids.add(id);
  }
  return [...ids];
}

/**
 * Store the come-in-to-sign draft. The sender runs only when the flag is on
 * and a sender was provided. Default is off, so nothing is texted.
 */
export async function deliverSigningDraft(
  deal: any,
  deps: { save: (draft: { status: 'pending' | 'sent'; body: string; draftedAt: Date; sentAt?: Date }) => Promise<void>; send?: (phone: string, body: string) => Promise<void | boolean> },
  env: { enabled: boolean } = { enabled: autoSigningTextEnabled() },
): Promise<{ status: 'pending' | 'sent'; sent: boolean; body: string }> {
  const body = draftSigningText(deal);
  const draftedAt = new Date();
  if (!env.enabled || !deps.send) {
    await deps.save({ status: 'pending', body, draftedAt });
    return { status: 'pending', sent: false, body };
  }
  const phone = String(deal?.customer?.phone || '').trim();
  if (!phone) {
    await deps.save({ status: 'pending', body, draftedAt });
    return { status: 'pending', sent: false, body };
  }
  const sent = await deps.send(phone, body);
  if (sent === false) {
    await deps.save({ status: 'pending', body, draftedAt });
    return { status: 'pending', sent: false, body };
  }
  await deps.save({ status: 'sent', body, draftedAt, sentAt: new Date() });
  return { status: 'sent', sent: true, body };
}
