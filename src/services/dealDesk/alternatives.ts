/**
 * Other ways to write a deal that does not qualify as built.
 *
 * The as-built deal is left alone. This builds one to three structures the
 * desk can present, ranked by approval odds and then gross. Lender fits come
 * from the same matrix the Deal Builder uses, so a lender that fails eligibility
 * is not offered as a real approval.
 */
import { analyzeDeal, type AnalysisResult, type LenderInput, type LenderMatch } from './analysis';
import { lenderDoesntQualify } from './autoAdvanceDecision';
import { monthlyPayment, round2 } from './calc';
import { isCashDeal } from './constants';
import { isPurchaseContract } from './flags';

export type AlternativeKind = 'lender' | 'term' | 'down_payment' | 'co_signer' | 'inventory';

export interface InventoryUnit {
  stockNumber?: string | null;
  year?: number | null;
  make?: string | null;
  model?: string | null;
  price?: number | null;
  bodyStyle?: string | null;
  vehicleType?: string | null;
  cost?: number | null;
  mileage?: number | null;
  bookValue?: number | null;
}

export interface AlternativeOption {
  rank: number;
  kind: AlternativeKind;
  generatedAt: string;
  inputs: Record<string, unknown>;
  lenderId: string | null;
  lender: string | null;
  term: number | null;
  rate: number | null;
  payment: number | null;
  down: number | null;
  ltv: number | null;
  amountFinanced: number | null;
  approvalOdds: number;
  gross: number;
  changed: string;
  needsCoSigner: boolean;
  vehicle: {
    stockNumber: string | null;
    year: number | null;
    make: string | null;
    model: string | null;
    price: number | null;
    bodyStyle: string | null;
  } | null;
}

export interface AlternativesBuild {
  generatedAt: string;
  reasons: string[];
  inputs: Record<string, unknown>;
  fingerprint: string;
  options: AlternativeOption[];
}

const TERMS = [36, 48, 60, 72, 84];

const num = (value: unknown): number | null => {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

export function vehicleClass(unit: { bodyStyle?: string | null; vehicleType?: string | null } | null | undefined): string {
  return String(unit?.bodyStyle || unit?.vehicleType || '')
    .trim()
    .toLowerCase();
}

/** Extra cash down that brings amount financed to `targetAmount`. Tax does not depend on down, so this is exact. */
export function downToReachAmount(currentDown: number, amountFinanced: number, targetAmount: number): number {
  const delta = round2(amountFinanced - targetAmount);
  const base = round2(Math.max(0, currentDown));
  if (!(delta > 0)) return base;
  return round2(base + delta);
}

/** Principal that amortizes to `payment` at `aprPercent` over `termMonths`. */
export function principalForPayment(payment: number, aprPercent: number, termMonths: number): number {
  const pay = num(payment) ?? 0;
  const term = Math.max(1, Math.round(num(termMonths) ?? 1));
  const r = (num(aprPercent) ?? 0) / 1200;
  if (!(pay > 0)) return 0;
  if (r === 0) return round2(pay * term);
  return round2((pay * (1 - Math.pow(1 + r, -term))) / r);
}

export function qualificationGaps(deal: any, analysis: Pick<AnalysisResult, 'lenderMatches' | 'flags' | 'ltv' | 'estPayment'> | null | undefined): string[] {
  if (isCashDeal(deal)) return [];
  const reasons: string[] = [];
  const flags = analysis?.flags || [];
  if (!isPurchaseContract(deal)) {
    const eligible = (analysis?.lenderMatches || []).filter((m) => m.fit !== 'fail');
    if (!eligible.length) reasons.push('no_lender');
  }
  const ltv = analysis?.ltv;
  if (flags.some((f) => f.code === 'ltv_high') || (typeof ltv === 'number' && ltv > 130)) reasons.push('ltv_high');
  const desired = num(deal?.fourSquare?.desiredPayment);
  const payment = num(analysis?.estPayment);
  if (desired != null && desired > 0 && payment != null && payment > desired * 1.1) reasons.push('payment_target');
  else if (flags.some((f) => f.code === 'over_target') && !reasons.includes('payment_target')) reasons.push('payment_target');
  return reasons;
}

function inputsSnapshot(deal: any, analysis?: Partial<AnalysisResult> | null): Record<string, unknown> {
  const fs = deal?.fourSquare || {};
  const v = deal?.vehicle || {};
  return {
    salePrice: num(fs.salePrice) ?? num(v.price),
    downPayment: num(fs.downPayment) ?? 0,
    term: num(fs.desiredTerm) ?? num(fs.term) ?? num(analysis?.estTerm) ?? 72,
    rate: num(fs.rate) ?? num(analysis?.estRate),
    amountFinanced: num(analysis?.amountFinanced),
    ltv: num(analysis?.ltv),
    payment: num(fs.monthlyPayment) ?? num(analysis?.estPayment),
    desiredPayment: num(fs.desiredPayment),
    creditScore: num(deal?.creditApp?.creditScore),
    stockNumber: v.stockNumber || null,
    purchaseType: fs.purchaseType || 'finance',
  };
}

function bestEligible(matches: LenderMatch[] | undefined, blocked?: any[] | null): LenderMatch | undefined {
  return (matches || []).find((m) => m.fit !== 'fail' && !lenderDoesntQualify(m, blocked));
}

function oddsFor(match: LenderMatch | undefined, extras: { meetsTarget: boolean; ltvOk: boolean; needsCoSigner?: boolean }): number {
  if (extras.needsCoSigner) return 42;
  if (!match || match.fit === 'fail') return 0;
  let score = match.fit === 'strong' ? 86 : match.fit === 'good' ? 74 : 58;
  score += Math.round(Math.min(10, (match.score || 0) / 10));
  if (extras.meetsTarget) score += 5;
  if (extras.ltvOk) score += 3;
  return Math.min(99, score);
}

function grossOf(salePrice: number, cost: number | null, flat: number | null): number {
  return round2((salePrice || 0) - (cost || 0) + (flat || 0));
}

function idOf(value: unknown): string | null {
  if (value == null || value === '') return null;
  return String(value);
}

function money(value: number | null): string {
  if (value == null) return '';
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function sentence(parts: {
  lender: string | null;
  term: number | null;
  rate: number | null;
  payment: number | null;
  down: number | null;
  ltv: number | null;
  what: string;
}): string {
  const bits = [
    parts.lender,
    parts.term != null ? `${parts.term} mo` : null,
    parts.rate != null ? `${parts.rate}%` : null,
    parts.payment != null ? `${money(parts.payment)}/mo` : null,
    parts.down != null ? `${money(parts.down)} down` : null,
    parts.ltv != null ? `LTV ${parts.ltv}` : null,
  ].filter(Boolean);
  return `${bits.join(', ')}. ${parts.what}`;
}

interface Draft extends Omit<AlternativeOption, 'rank' | 'generatedAt' | 'inputs'> {
  generatedAt?: string;
}

function draftFromAnalysis(
  kind: AlternativeKind,
  deal: any,
  analysis: AnalysisResult,
  match: LenderMatch | undefined,
  what: string,
  extras: { down?: number; salePrice?: number; cost?: number | null; needsCoSigner?: boolean; vehicle?: AlternativeOption['vehicle'] },
): Draft | null {
  const desired = num(deal?.fourSquare?.desiredPayment);
  const payment = num(match?.payment) ?? num(analysis.estPayment);
  const rate = num(match?.rate) ?? num(analysis.estRate);
  const term = num(match?.term) ?? num(analysis.estTerm);
  const ltvVal = num(analysis.ltv);
  const down = extras.down ?? num(deal?.fourSquare?.downPayment) ?? 0;
  const sale = extras.salePrice ?? num(deal?.fourSquare?.salePrice) ?? num(deal?.vehicle?.price) ?? 0;
  const meetsTarget = desired == null || desired <= 0 || (payment != null && payment <= desired * 1.01);
  const ltvOk = ltvVal == null || ltvVal <= 130;
  if (match && lenderDoesntQualify(match)) return extras.needsCoSigner ? draftFromAnalysis(kind, deal, analysis, undefined, what, { ...extras, needsCoSigner: true }) : null;
  if (!extras.needsCoSigner && (!match || match.fit === 'fail')) return null;
  const lenderName = match?.name || null;
  return {
    kind,
    lenderId: idOf(match?.lenderId),
    lender: lenderName,
    term: term ?? null,
    rate: rate ?? null,
    payment: payment ?? null,
    down,
    ltv: ltvVal,
    amountFinanced: num(analysis.amountFinanced),
    approvalOdds: oddsFor(match, { meetsTarget, ltvOk, needsCoSigner: extras.needsCoSigner }),
    gross: grossOf(sale, extras.cost ?? null, num(match?.flat)),
    changed: sentence({
      lender: extras.needsCoSigner ? lenderName || 'Co-signer' : lenderName,
      term: term ?? null,
      rate: rate ?? null,
      payment: payment ?? null,
      down,
      ltv: ltvVal,
      what,
    }),
    needsCoSigner: !!extras.needsCoSigner,
    vehicle: extras.vehicle ?? null,
  };
}

function withDeal(deal: any, patch: { salePrice?: number; downPayment?: number; desiredTerm?: number; vehicle?: any; coBuyer?: any }): any {
  return {
    ...deal,
    vehicle: patch.vehicle ? { ...deal.vehicle, ...patch.vehicle } : deal.vehicle,
    fourSquare: {
      ...deal.fourSquare,
      ...(patch.salePrice != null ? { salePrice: patch.salePrice } : {}),
      ...(patch.downPayment != null ? { downPayment: patch.downPayment } : {}),
      ...(patch.desiredTerm != null ? { desiredTerm: patch.desiredTerm } : {}),
    },
    ...(patch.coBuyer !== undefined ? { coBuyer: patch.coBuyer } : {}),
  };
}

function currentTerm(deal: any, analysis: AnalysisResult): number {
  return num(deal?.fourSquare?.desiredTerm) ?? num(deal?.fourSquare?.term) ?? num(analysis.estTerm) ?? 72;
}

function currentDown(deal: any): number {
  return num(deal?.fourSquare?.downPayment) ?? 0;
}

function salePriceOf(deal: any): number {
  return num(deal?.fourSquare?.salePrice) ?? num(deal?.vehicle?.price) ?? 0;
}

function lenderOption(deal: any, analysis: AnalysisResult): Draft | null {
  const eligible = (analysis.lenderMatches || []).filter((m) => m.fit !== 'fail' && !lenderDoesntQualify(m, analysis.doesntQualify));
  if (eligible.length < 2) return null;
  let best: Draft | null = null;
  for (const match of eligible.slice(1)) {
    const draft = draftFromAnalysis('lender', deal, analysis, match, `Switched to ${match.name}.`, { down: currentDown(deal) });
    if (!draft) continue;
    if (!best || draft.approvalOdds > best.approvalOdds || (draft.approvalOdds === best.approvalOdds && draft.gross > best.gross)) best = draft;
  }
  return best;
}

function termOption(deal: any, analysis: AnalysisResult, lenders: LenderInput[], now: Date): Draft | null {
  const current = currentTerm(deal, analysis);
  const currentPay = num(analysis.estPayment);
  const desired = num(deal?.fourSquare?.desiredPayment);
  let best: Draft | null = null;
  for (const term of TERMS) {
    if (term === current) continue;
    const next = analyzeDeal(withDeal(deal, { desiredTerm: term }), lenders, { now });
    const match = bestEligible(next.lenderMatches, next.doesntQualify);
    if (!match) continue;
    const payment = num(match.payment);
    const improved = currentPay == null || (payment != null && payment < currentPay - 0.5);
    const hitsTarget = desired != null && desired > 0 && payment != null && payment <= desired && (currentPay == null || currentPay > desired);
    if (!improved && !hitsTarget) continue;
    const draft = draftFromAnalysis('term', deal, next, match, `Term ${current} → ${term}.`, { down: currentDown(deal) });
    if (!draft) continue;
    if (!best || draft.approvalOdds > best.approvalOdds || (draft.approvalOdds === best.approvalOdds && draft.gross > best.gross)) best = draft;
  }
  return best;
}

function downCandidates(deal: any, analysis: AnalysisResult, lenders: LenderInput[]): number[] {
  const down = currentDown(deal);
  const amount = num(analysis.amountFinanced) ?? 0;
  const book = num(deal?.vehicle?.bookValue) ?? num(analysis.bookValueUsed);
  const desired = num(deal?.fourSquare?.desiredPayment);
  const targets = new Set<number>();
  const maxes = new Set<number>();
  for (const lender of lenders) {
    const max = num(lender.maxLtv);
    if (max != null && max > 0) maxes.add(max);
  }
  for (const match of analysis.lenderMatches || []) {
    const max = num(match.maxLtv);
    if (max != null && max > 0) maxes.add(max);
  }
  if (book != null && book > 0) {
    for (const max of maxes) targets.add(downToReachAmount(down, amount, round2((book * max) / 100)));
  }
  const rate = num(bestEligible(analysis.lenderMatches, analysis.doesntQualify)?.rate) ?? num(analysis.estRate);
  const term = num(bestEligible(analysis.lenderMatches, analysis.doesntQualify)?.term) ?? currentTerm(deal, analysis);
  if (desired != null && desired > 0 && rate != null && amount > 0) {
    const targetPrincipal = principalForPayment(desired, rate, term);
    targets.add(downToReachAmount(down, amount, targetPrincipal));
  }
  const cap = round2(down + amount);
  return [...targets].filter((value) => value > down + 0.5 && value <= cap + 0.5).map((value) => round2(value));
}

function downOption(deal: any, analysis: AnalysisResult, lenders: LenderInput[], now: Date): Draft | null {
  let best: Draft | null = null;
  for (const down of downCandidates(deal, analysis, lenders)) {
    const next = analyzeDeal(withDeal(deal, { downPayment: down }), lenders, { now });
    const match = bestEligible(next.lenderMatches, next.doesntQualify);
    if (!match) continue;
    const draft = draftFromAnalysis(
      'down_payment',
      deal,
      next,
      match,
      `Down payment ${money(currentDown(deal))} → ${money(down)}.`,
      { down },
    );
    if (!draft) continue;
    if (
      !best ||
      draft.approvalOdds > best.approvalOdds ||
      (draft.approvalOdds === best.approvalOdds && draft.gross > best.gross) ||
      (draft.approvalOdds === best.approvalOdds && draft.gross === best.gross && (draft.down || 0) < (best.down || 0))
    ) {
      best = draft;
    }
  }
  return best;
}

function coSignerSignal(deal: any, analysis: AnalysisResult): boolean {
  if (deal?.coBuyer?.present) return false;
  const blob = [
    ...(analysis.flags || []).map((f) => `${f.code} ${f.message}`),
    ...(analysis.lenderMatches || []).flatMap((m) => m.reasons || []),
  ]
    .join(' ')
    .toLowerCase();
  return /dti|pti|income|co-signer|cosigner|co signer/.test(blob);
}

function coSignerOption(deal: any, analysis: AnalysisResult): Draft | null {
  if (!coSignerSignal(deal, analysis)) return null;
  const match = (analysis.lenderMatches || []).find((m) => m.fit !== 'fail' && !lenderDoesntQualify(m, analysis.doesntQualify));
  const draft = draftFromAnalysis(
    'co_signer',
    deal,
    analysis,
    match,
    'Add a co-signer. The file needs one before this structure is approvable.',
    { down: currentDown(deal), needsCoSigner: true },
  );
  if (!draft) {
    return {
      kind: 'co_signer',
      lenderId: null,
      lender: null,
      term: currentTerm(deal, analysis),
      rate: num(analysis.estRate),
      payment: num(analysis.estPayment),
      down: currentDown(deal),
      ltv: num(analysis.ltv),
      amountFinanced: num(analysis.amountFinanced),
      approvalOdds: 42,
      gross: grossOf(salePriceOf(deal), null, null),
      changed: 'Add a co-signer. The file needs one before this structure is approvable.',
      needsCoSigner: true,
      vehicle: null,
    };
  }
  draft.needsCoSigner = true;
  draft.approvalOdds = 42;
  draft.changed = sentence({
    lender: draft.lender || 'Co-signer',
    term: draft.term,
    rate: draft.rate,
    payment: draft.payment,
    down: draft.down,
    ltv: draft.ltv,
    what: 'Add a co-signer. The file needs one before this structure is approvable.',
  });
  return draft;
}

function inventoryOption(deal: any, analysis: AnalysisResult, lenders: LenderInput[], inventory: InventoryUnit[], now: Date, dealClass?: string): Draft | null {
  const want = (dealClass || vehicleClass(deal?.vehicle) || '').trim().toLowerCase();
  if (!want) return null;
  const price = salePriceOf(deal);
  const stock = String(deal?.vehicle?.stockNumber || '').trim().toLowerCase();
  let best: Draft | null = null;
  for (const unit of inventory) {
    const unitPrice = num(unit.price);
    if (unitPrice == null || !(unitPrice > 0) || unitPrice >= price) continue;
    if (vehicleClass(unit) !== want) continue;
    const unitStock = String(unit.stockNumber || '').trim();
    if (stock && unitStock.toLowerCase() === stock) continue;
    const vehiclePatch = {
      stockNumber: unitStock || undefined,
      year: unit.year ?? undefined,
      make: unit.make || undefined,
      model: unit.model || undefined,
      price: unitPrice,
      mileage: unit.mileage ?? undefined,
      bookValue: unit.bookValue ?? undefined,
      bodyStyle: unit.bodyStyle || unit.vehicleType || undefined,
    };
    const next = analyzeDeal(withDeal(deal, { salePrice: unitPrice, vehicle: vehiclePatch }), lenders, { now });
    const match = bestEligible(next.lenderMatches, next.doesntQualify);
    if (!match) continue;
    const label = [unit.year, unit.make, unit.model].filter(Boolean).join(' ');
    const draft = draftFromAnalysis(
      'inventory',
      deal,
      next,
      match,
      `Similar unit stock ${unitStock || 'n/a'}${label ? `, ${label}` : ''}, ${money(unitPrice)}.`,
      {
        down: currentDown(deal),
        salePrice: unitPrice,
        cost: num(unit.cost),
        vehicle: {
          stockNumber: unitStock || null,
          year: num(unit.year),
          make: unit.make || null,
          model: unit.model || null,
          price: unitPrice,
          bodyStyle: unit.bodyStyle || unit.vehicleType || null,
        },
      },
    );
    if (!draft) continue;
    if (!best || draft.approvalOdds > best.approvalOdds || (draft.approvalOdds === best.approvalOdds && draft.gross > best.gross)) best = draft;
  }
  return best;
}

function contractTermAndDown(deal: any, analysis: AnalysisResult, now: Date): Draft[] {
  void now;
  const rate = num(deal?.fourSquare?.rate);
  if (rate == null || rate < 0) return [];
  const book = num(deal?.vehicle?.bookValue);
  const desired = num(deal?.fourSquare?.desiredPayment);
  const current = currentTerm(deal, analysis);
  const currentPay = num(deal?.fourSquare?.monthlyPayment) ?? num(analysis.estPayment);
  const out: Draft[] = [];
  const priceDeal = (down: number, term: number) => {
    const nextDeal = withDeal(deal, { downPayment: down, desiredTerm: term });
    const next = analyzeDeal(nextDeal, [], { now });
    const amount = num(next.amountFinanced) ?? 0;
    const payment = monthlyPayment(amount, rate, term);
    const ltvVal = book && book > 0 ? Math.round((amount / book) * 10) / 10 : null;
    const meetsTarget = desired == null || desired <= 0 || payment <= desired * 1.01;
    const ltvOk = ltvVal == null || ltvVal <= 130;
    return { next, amount, payment, ltvVal, meetsTarget, ltvOk };
  };
  let bestTerm: Draft | null = null;
  for (const term of TERMS) {
    if (term === current) continue;
    const priced = priceDeal(currentDown(deal), term);
    if (currentPay != null && !(priced.payment < currentPay - 0.5)) continue;
    const draft: Draft = {
      kind: 'term',
      lenderId: null,
      lender: 'In-house',
      term,
      rate,
      payment: priced.payment,
      down: currentDown(deal),
      ltv: priced.ltvVal,
      amountFinanced: priced.amount,
      approvalOdds: (priced.meetsTarget ? 80 : 68) + (priced.ltvOk ? 3 : 0),
      gross: grossOf(salePriceOf(deal), null, null),
      changed: sentence({
        lender: 'In-house',
        term,
        rate,
        payment: priced.payment,
        down: currentDown(deal),
        ltv: priced.ltvVal,
        what: `Term ${current} → ${term}.`,
      }),
      needsCoSigner: false,
      vehicle: null,
    };
    if (!bestTerm || draft.approvalOdds > bestTerm.approvalOdds || (draft.approvalOdds === bestTerm.approvalOdds && draft.gross > bestTerm.gross)) bestTerm = draft;
  }
  if (bestTerm) out.push(bestTerm);
  if (desired != null && desired > 0 && currentPay != null && currentPay > desired) {
    const amount = num(analysis.amountFinanced) ?? 0;
    const target = principalForPayment(desired, rate, current);
    const down = downToReachAmount(currentDown(deal), amount, target);
    if (down > currentDown(deal) + 0.5) {
      const priced = priceDeal(down, current);
      out.push({
        kind: 'down_payment',
        lenderId: null,
        lender: 'In-house',
        term: current,
        rate,
        payment: priced.payment,
        down,
        ltv: priced.ltvVal,
        amountFinanced: priced.amount,
        approvalOdds: priced.payment <= desired * 1.01 ? 84 : 70,
        gross: grossOf(salePriceOf(deal), null, null),
        changed: sentence({
          lender: 'In-house',
          term: current,
          rate,
          payment: priced.payment,
          down,
          ltv: priced.ltvVal,
          what: `Down payment ${money(currentDown(deal))} → ${money(down)}.`,
        }),
        needsCoSigner: false,
        vehicle: null,
      });
    }
  }
  return out;
}

export function fingerprintOptions(options: { kind: string; lender?: string | null; term?: number | null; rate?: number | null; payment?: number | null; down?: number | null; vehicle?: { stockNumber?: string | null } | null; needsCoSigner?: boolean }[]): string {
  return options
    .map((o) =>
      [o.kind, o.lender || '', o.term ?? '', o.rate ?? '', o.payment ?? '', o.down ?? '', o.vehicle?.stockNumber || '', o.needsCoSigner ? 'co' : ''].join('~'),
    )
    .sort()
    .join('|');
}

export function alternativesChanged(previous: string | null | undefined, next: string): boolean {
  return !previous || previous !== next;
}

export function alternativesNotice(dealNumber: number, customer: string, options: { changed: string }[]): string {
  const list = options.map((o, i) => `${i + 1}) ${o.changed}`).join(' ');
  const text = `Deal #${dealNumber} ${customer} doesn't fit as built. Options: ${list}`;
  return text.length > 1000 ? `${text.slice(0, 997)}...` : text;
}

/**
 * Build 1–3 presentable structures, or an empty option list when nothing else works.
 * Returns null when the as-built deal already qualifies (nothing to suggest).
 */
export function buildAlternatives(input: {
  deal: any;
  lenders: LenderInput[];
  inventory?: InventoryUnit[];
  analysis?: AnalysisResult;
  now?: Date;
  dealClass?: string;
}): AlternativesBuild | null {
  const now = input.now || new Date();
  const deal = input.deal || {};
  if (isCashDeal(deal)) return null;
  const analysis = input.analysis || analyzeDeal(deal, input.lenders || [], { now });
  const reasons = qualificationGaps(deal, analysis);
  if (!reasons.length) return null;
  const generatedAt = now.toISOString();
  const snapshot = inputsSnapshot(deal, analysis);
  const drafts: Draft[] = [];
  if (isPurchaseContract(deal)) {
    drafts.push(...contractTermAndDown(deal, analysis, now));
    const co = coSignerOption(deal, analysis);
    if (co) drafts.push(co);
  } else {
    const lender = lenderOption(deal, analysis);
    const term = termOption(deal, analysis, input.lenders || [], now);
    const down = downOption(deal, analysis, input.lenders || [], now);
    const co = coSignerOption(deal, analysis);
    const inventory = inventoryOption(deal, analysis, input.lenders || [], input.inventory || [], now, input.dealClass);
    for (const item of [lender, term, down, co, inventory]) if (item) drafts.push(item);
  }
  drafts.sort((a, b) => b.approvalOdds - a.approvalOdds || b.gross - a.gross || a.kind.localeCompare(b.kind));
  const options: AlternativeOption[] = drafts.slice(0, 3).map((draft, index) => ({
    ...draft,
    rank: index + 1,
    generatedAt,
    inputs: snapshot,
  }));
  return {
    generatedAt,
    reasons,
    inputs: snapshot,
    fingerprint: fingerprintOptions(options),
    options,
  };
}
