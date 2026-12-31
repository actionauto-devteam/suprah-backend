/**
 * Deal Builder ranking v2.
 *
 * Among eligible lenders that can still hold the backend package (GAP,
 * service contract, theft/registration), the lowest estimated payment wins.
 * A higher max LTV is not a reason to rank a lender first. When fewer than
 * two lenders have that room, the lender with the most dollar headroom is
 * first, and a near-tie breaks toward the lower payment.
 *
 * DTI caps come from the priced tier, the lender, or the saved lender rule.
 * A documented cap from a rate sheet, lender config, or saved rule stays a
 * hard limit. Dillon Turner's 43% credit-union default and the bank score
 * bands are team guidance (unverified): they never exclude a lender. They
 * only rank it lower and add a warning. Finance companies with no cap stay
 * uncapped.
 */

/** Unverified team guidance, not a rate-sheet cap. */
export const TEAM_GUIDANCE_SOURCE = 'team guidance (unverified)';
/** Credit-union default used only when the sheet and the rule have no cap. */
export const CREDIT_UNION_DTI_DEFAULT = 43;
/** Banks have no fixed cap. Above this guide, rank lower and ask for strong credit. */
export const BANK_DTI_GUIDE = 43;
/** Credit-union exceptions sort after every lender with no DTI demotion. */
export const CU_DTI_EXCEPTION_PENALTY = 100;
import { round2 } from './calc';

export const DEFAULT_BACKEND_TARGET = 4750;
/**
 * Same limits as approvalAccuracy.ts (sample of 5, nudge of 5 points,
 * 0.25 APR). Kept here so this file does not import the tracker.
 */
const TRACK_MIN_SAMPLE = 5;
const TRACK_MAX_POINTS = 5;
const TRACK_MAX_APR = 0.25;
/** Dollar gap treated as the same backend room, so payment can win. */
export const NEAR_TIE_HEADROOM = 250;

export const BOOK_VALUE_MISSING_CODE = 'book_value_missing';
export const BOOK_VALUE_MISSING_MESSAGE = 'Book value missing, LTV estimated from selling price';
export const BOOK_VALUE_MISSING_NO_PRICE_MESSAGE =
  "No book value on this vehicle, so LTV can't be calculated. Add a KBB/NADA/JD Power value.";
export const DTI_UNKNOWN_CODE = 'dti_unknown';
export const DTI_UNKNOWN_MESSAGE = 'DTI unknown, income/debt missing';
export const DTI_CAP_UNKNOWN_CODE = 'dti_cap_unknown';

export interface DealWarning {
  code: string;
  message: string;
}

export interface RankingFactor {
  factor: 'eligibility' | 'headroom' | 'payment' | 'rate' | 'track record nudge' | 'fit';
  value: string | number | null;
  effect: string;
}

export interface RankingMatch {
  name: string;
  fit: string;
  score: number;
  rate?: number;
  payment?: number;
  term?: number;
  dti?: number | null;
  maxLtv?: number | null;
  maxDti?: number | null;
  ltv?: number | null;
  reasons?: string[];
  estimateOnly?: boolean;
  lenderId?: unknown;
  partnerKey?: string;
  tierLabel?: string;
  eligibility?: { status?: string; reasons?: string[]; rankingAdjustment?: number; info?: string[] } | null;
  trackRecord?: { approvedAsIs: number; partial: number; miss: number; sampleSize: number } | null;
  backendHeadroom?: number | null;
  hasBackendRoom?: boolean;
  rankingVersion?: 2;
  rankingRoomMode?: boolean;
  backendTarget?: number;
  rankingExplain?: RankingFactor[];
  /** Higher sorts later. 0 means DTI did not demote this lender. */
  dtiPenalty?: number;
  dtiCapSource?: 'rate_sheet' | 'team guidance (unverified)' | null;
}

interface CapLender {
  _id?: unknown;
  name?: string;
  type?: string;
  partnerKey?: string;
  maxLtv?: number | null;
  maxDti?: number | null;
  dtiCapMode?: 'hard' | 'soft' | 'guide' | 'none' | null;
  tiers?: { label?: string; minScore?: number | null; maxScore?: number | null; maxLtv?: number | null; maxDti?: number | null }[];
  eligibilityRule?: { maxDti?: number | null; dtiCapMode?: 'hard' | 'soft' | 'guide' | 'none' | null } | null;
}

export type LenderKind = 'credit_union' | 'bank' | 'finance_company' | 'other';

/** Stored type wins. A missing type is read from the lender name. */
export function classifyLender(lender: { type?: string | null; name?: string | null } | null | undefined): LenderKind {
  const type = String(lender?.type || '').trim().toLowerCase();
  if (type === 'credit_union') return 'credit_union';
  if (type === 'bank') return 'bank';
  if (type === 'subprime' || type === 'captive' || type === 'finance_company') return 'finance_company';
  const name = String(lender?.name || '').toLowerCase();
  if (/\buccu\b|credit union|\bfcu\b|\bccu\b|\bcu\b/.test(name)) return 'credit_union';
  if (/capital one|\bbank\b/.test(name)) return 'bank';
  if (/portfolio|lending services|finance company|financial/.test(name)) return 'finance_company';
  return 'other';
}

/**
 * Bank guide penalty when DTI is over 43% and the bank has no fixed cap.
 * 760+ : 1, 720–759 : 2, 660–719 : 4, under 660 or no score : 8.
 */
export function bankDtiPenalty(score: number | null | undefined): number {
  if (score == null || !Number.isFinite(score)) return 8;
  if (score >= 760) return 1;
  if (score >= 720) return 2;
  if (score >= 660) return 4;
  return 8;
}

export interface DtiPolicy {
  cap: number | null;
  mode: 'hard' | 'soft' | 'guide' | 'none';
  source: 'rate_sheet' | 'team guidance (unverified)' | null;
}

export function resolveDtiPolicy(lender: CapLender | null | undefined, tierLabel?: string, useRule = true): DtiPolicy {
  const documented = resolveMaxDti(lender, tierLabel, useRule);
  const kind = classifyLender(lender);
  const modeOverride = (useRule ? lender?.eligibilityRule?.dtiCapMode : undefined) || lender?.dtiCapMode || undefined;
  if (modeOverride === 'none') return { cap: null, mode: 'none', source: null };
  if (documented != null) {
    // A cap written on the sheet, the lender, or the rule is a hard limit.
    // The unverified 43% guide never replaces it and never excludes anyone.
    const mode = modeOverride === 'hard' || modeOverride === 'soft' || modeOverride === 'guide' ? modeOverride : 'hard';
    return { cap: documented, mode, source: 'rate_sheet' };
  }
  if (modeOverride === 'guide' || (kind === 'bank' && modeOverride !== 'hard' && modeOverride !== 'soft')) {
    return { cap: null, mode: 'guide', source: TEAM_GUIDANCE_SOURCE };
  }
  if (kind === 'credit_union' || modeOverride === 'soft') {
    return { cap: CREDIT_UNION_DTI_DEFAULT, mode: 'soft', source: TEAM_GUIDANCE_SOURCE };
  }
  return { cap: null, mode: 'none', source: null };
}

export function cuDtiExceptionReason(cap: number): string {
  return `DTI above ${formatPct(cap)}% — case-by-case exception (${TEAM_GUIDANCE_SOURCE})`;
}

export const BANK_DTI_WARNING = `DTI above 43% — needs strong credit (${TEAM_GUIDANCE_SOURCE})`;

const finite = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export function backendTargetFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DEAL_BUILDER_BACKEND_TARGET;
  if (raw == null || String(raw).trim() === '') return DEFAULT_BACKEND_TARGET;
  const parsed = Number(String(raw).replace(/[$,]/g, '').trim());
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_BACKEND_TARGET;
  return round2(parsed);
}

/** Dollars of advance left after the amount financed before backend products. */
export function dollarBackendHeadroom(maxLtv: number | null | undefined, bookValue: number | null | undefined, amountBeforeBackend: number): number | null {
  const cap = finite(maxLtv);
  const book = finite(bookValue);
  if (cap == null || cap <= 0 || book == null || book <= 0 || !Number.isFinite(amountBeforeBackend)) return null;
  return round2((cap / 100) * book - amountBeforeBackend);
}

export function programHasDtiCap(program: CapLender | null | undefined): boolean {
  if (!program) return false;
  if (finite(program.maxDti) != null && (program.maxDti as number) > 0) return true;
  return (program.tiers || []).some((tier) => finite(tier.maxDti) != null && (tier.maxDti as number) > 0);
}

/**
 * Strictest documented cap. Tier, lender config, then the saved rule.
 * A missing number stays null — it is not filled with 50 or any other default.
 */
export function resolveMaxDti(lender: CapLender | null | undefined, tierLabel?: string, useRule = true): number | null {
  if (!lender) return null;
  const tier = tierLabel ? (lender.tiers || []).find((row) => row.label === tierLabel) : undefined;
  const caps = [tier?.maxDti, lender.maxDti, useRule ? lender.eligibilityRule?.maxDti : undefined]
    .map(finite)
    .filter((value): value is number => value != null && value > 0);
  if (!caps.length) return null;
  return Math.min(...caps);
}

export function lendersMissingDtiCaps<T extends CapLender & { name: string }>(programs: T[]): string[] {
  return programs.filter((program) => !programHasDtiCap(program)).map((program) => program.name);
}

export function dtiOverCapReason(dti: number, lenderName: string, cap: number): string {
  return `DTI ${formatPct(dti)}% over ${lenderName} cap ${formatPct(cap)}%`;
}

function nudgePoints(record: RankingMatch['trackRecord']): number {
  if (!record || record.sampleSize < TRACK_MIN_SAMPLE) return 0;
  const scored = record.approvedAsIs + record.partial + record.miss;
  if (scored < TRACK_MIN_SAMPLE) return 0;
  const hitRate = record.approvedAsIs / scored;
  const raw = Math.round((hitRate - 0.5) * 2 * TRACK_MAX_POINTS);
  return Math.max(-TRACK_MAX_POINTS, Math.min(TRACK_MAX_POINTS, raw));
}

/** APR points subtracted from the sheet rate. Full nudge is 0.25, and only at sample size >= 5. */
export function trackRecordRateDelta(record: RankingMatch['trackRecord']): number {
  const points = nudgePoints(record);
  if (!points) return 0;
  return round2((points / TRACK_MAX_POINTS) * TRACK_MAX_APR);
}

export function effectiveRankRate(match: Pick<RankingMatch, 'rate' | 'trackRecord'>): number {
  return round2((match.rate ?? 99) - trackRecordRateDelta(match.trackRecord));
}

export function structuralDealWarnings(input: {
  bookKnown: boolean;
  dtiInputsKnown: boolean;
  /** True when LTV was computed from selling price because book value was blank. */
  ltvEstimatedFromSellingPrice?: boolean;
}): DealWarning[] {
  const warnings: DealWarning[] = [];
  if (!input.bookKnown) {
    warnings.push({
      code: BOOK_VALUE_MISSING_CODE,
      message: input.ltvEstimatedFromSellingPrice ? BOOK_VALUE_MISSING_MESSAGE : BOOK_VALUE_MISSING_NO_PRICE_MESSAGE,
    });
  }
  if (!input.dtiInputsKnown) warnings.push({ code: DTI_UNKNOWN_CODE, message: DTI_UNKNOWN_MESSAGE });
  return warnings;
}

export function ltvOverMaxReason(ltv: number, maxLtv: number, lenderName: string): string {
  return `${lenderName}'s max LTV is ${formatPct(maxLtv)}% (this deal is ${formatPct(ltv)}%)`;
}

/** Mark a match ineligible when this deal's LTV is over the lender/tier cap. */
export function markOverMaxLtv<T extends RankingMatch>(match: T, dealLtv: number, maxLtv: number): T {
  const reason = ltvOverMaxReason(dealLtv, maxLtv, match.name);
  const reasons = [reason, ...(match.reasons || []).filter((line) => line !== reason && !/max LTV is /.test(line) && !/^LTV .+ over /.test(line))];
  const prev = match.eligibility;
  const priorReasons = (prev?.reasons || []).filter((line) => line !== reason);
  return {
    ...match,
    fit: 'fail',
    score: 0,
    reasons,
    eligibility: {
      status: 'ineligible',
      reasons: [reason, ...priorReasons],
      ...(prev?.rankingAdjustment != null ? { rankingAdjustment: prev.rankingAdjustment } : {}),
      ...(prev?.info?.length ? { info: prev.info } : {}),
    },
  };
}

function formatPct(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function findLender(lenders: CapLender[], match: RankingMatch): CapLender | undefined {
  if (match.lenderId != null) {
    const byId = lenders.find((lender) => lender._id != null && String(lender._id) === String(match.lenderId));
    if (byId) return byId;
  }
  if (match.partnerKey) {
    const byKey = lenders.find((lender) => lender.partnerKey && lender.partnerKey === match.partnerKey);
    if (byKey) return byKey;
  }
  return lenders.find((lender) => lender.name === match.name);
}

function tierForScore(lender: CapLender | undefined, score: number | null | undefined) {
  if (score == null || !Number.isFinite(score)) return undefined;
  return (lender?.tiers || []).find((row) => {
    const min = finite(row.minScore);
    const max = finite(row.maxScore);
    if (min != null && score < min) return false;
    if (max != null && score > max) return false;
    return true;
  });
}

export function resolvedMaxLtv(match: RankingMatch, lender: CapLender | undefined, score?: number | null): number | null {
  const onMatch = finite(match.maxLtv);
  if (onMatch != null && onMatch > 0) return onMatch;
  const labeled = match.tierLabel ? (lender?.tiers || []).find((row) => row.label === match.tierLabel) : undefined;
  const fromLabeled = finite(labeled?.maxLtv);
  if (fromLabeled != null && fromLabeled > 0) return fromLabeled;
  const scored = tierForScore(lender, score);
  const fromScore = finite(scored?.maxLtv);
  if (fromScore != null && fromScore > 0) return fromScore;
  const fromLender = finite(lender?.maxLtv);
  if (fromLender != null && fromLender > 0) return fromLender;
  const caps = (lender?.tiers || []).map((row) => finite(row.maxLtv)).filter((value): value is number => value != null && value > 0);
  return caps.length ? Math.min(...caps) : null;
}

function dtiOnlyFail(match: RankingMatch): boolean {
  if (match.fit !== 'fail') return false;
  const reasons = match.reasons || [];
  return reasons.length > 0 && reasons.every((line) => /^DTI /.test(line) || /case-by-case exception|needs strong credit/.test(line));
}

function softenCreditUnionDti<T extends RankingMatch>(match: T, cap: number): T {
  const reason = cuDtiExceptionReason(cap);
  const reasons = [reason, ...(match.reasons || []).filter((line) => line !== reason && !/^DTI /.test(line))];
  const fit = match.fit === 'fail' && !dtiOnlyFail(match) ? 'fail' : 'stretch';
  return { ...match, fit, reasons, maxDti: cap, dtiPenalty: CU_DTI_EXCEPTION_PENALTY };
}

function markBankDti<T extends RankingMatch>(match: T, score: number | null | undefined): T {
  const reasons = [BANK_DTI_WARNING, ...(match.reasons || []).filter((line) => line !== BANK_DTI_WARNING)];
  return { ...match, reasons, dtiPenalty: bankDtiPenalty(score), dtiCapSource: TEAM_GUIDANCE_SOURCE };
}

function blockForDti<T extends RankingMatch>(match: T, reason: string): T {
  const reasons = [reason, ...(match.reasons || []).filter((line) => line !== reason && !/^DTI [\d.]+% over /.test(line))];
  const prev = match.eligibility;
  const priorReasons = (prev?.reasons || []).filter((line) => line !== reason && !/^DTI [\d.]+% over /.test(line));
  return {
    ...match,
    fit: 'fail',
    score: 0,
    reasons,
    eligibility: {
      status: 'ineligible',
      reasons: [reason, ...priorReasons],
      ...(prev?.rankingAdjustment != null ? { rankingAdjustment: prev.rankingAdjustment } : {}),
      ...(prev?.info?.length ? { info: prev.info } : {}),
    },
  };
}

export function buildRankingExplain(match: RankingMatch, ctx: { target: number; roomMode: boolean }): RankingFactor[] {
  const headroom = finite(match.backendHeadroom) ?? null;
  const delta = trackRecordRateDelta(match.trackRecord);
  const sample = match.trackRecord?.sampleSize ?? 0;
  const status = match.eligibility?.status || (match.fit === 'fail' ? 'fail' : 'eligible');
  const eligibilityEffect =
    match.fit === 'fail' && match.reasons?.[0]
      ? match.reasons[0]
      : match.maxDti == null
        ? 'DTI cap unknown — not blocked on DTI'
        : `DTI cap ${formatPct(match.maxDti)}%`;
  let headroomEffect: string;
  if (headroom == null) headroomEffect = 'LTV unknown, so this lender was not treated as having backend room';
  else if (headroom >= ctx.target)
    headroomEffect = ctx.roomMode
      ? `$${Math.round(headroom).toLocaleString('en-US')} of room — ranked with lenders that can hold the $${ctx.target.toLocaleString('en-US')} package, by payment`
      : `$${Math.round(headroom).toLocaleString('en-US')} of room covers the $${ctx.target.toLocaleString('en-US')} package`;
  else headroomEffect = `$${Math.round(headroom).toLocaleString('en-US')} of room is short of the $${ctx.target.toLocaleString('en-US')} package`;
  const paymentEffect =
    ctx.roomMode && match.hasBackendRoom
      ? 'lower payment ranks first among lenders with backend room'
      : 'lower payment wins a near-tie in backend room';
  const nudgeEffect = !match.trackRecord
    ? 'no approval track record on this match'
    : sample < TRACK_MIN_SAMPLE
      ? `no nudge (sample ${sample} is under ${TRACK_MIN_SAMPLE})`
      : delta === 0
        ? 'sample is large enough and the record is neutral'
        : `${delta > 0 ? 'lowers' : 'raises'} the compared rate by ${Math.abs(delta)} APR (cap ${TRACK_MAX_APR})`;
  return [
    { factor: 'eligibility', value: status, effect: eligibilityEffect },
    { factor: 'headroom', value: headroom, effect: headroomEffect },
    { factor: 'payment', value: finite(match.payment) ?? null, effect: paymentEffect },
    { factor: 'rate', value: finite(match.rate) ?? null, effect: 'tie-break after payment; a track record can move it by at most 0.25 APR' },
    { factor: 'track record nudge', value: match.trackRecord ? (delta === 0 ? 0 : -delta) : 0, effect: nudgeEffect },
    { factor: 'fit', value: match.fit, effect: match.fit === 'fail' ? 'fails sort after lenders that qualify' : 'qualifying fit stays in the ranking' },
  ];
}

function comparePaymentThenRate(a: RankingMatch, b: RankingMatch): number {
  const pay = (a.payment ?? Number.POSITIVE_INFINITY) - (b.payment ?? Number.POSITIVE_INFINITY);
  if (pay) return pay;
  const rate = effectiveRankRate(a) - effectiveRankRate(b);
  if (rate) return rate;
  const adj = (b.eligibility?.rankingAdjustment || 0) - (a.eligibility?.rankingAdjustment || 0);
  if (adj) return adj;
  const score = (b.score || 0) - (a.score || 0);
  if (score) return score;
  return a.name.localeCompare(b.name);
}

function compareHeadroomFallback(a: RankingMatch, b: RankingMatch): number {
  const left = finite(a.backendHeadroom);
  const right = finite(b.backendHeadroom);
  if (left == null && right == null) return comparePaymentThenRate(a, b);
  if (left == null) return 1;
  if (right == null) return -1;
  if (Math.abs(left - right) <= NEAR_TIE_HEADROOM) return comparePaymentThenRate(a, b);
  if (left !== right) return right - left;
  return comparePaymentThenRate(a, b);
}

/** Pairwise order. Both matches must already carry rankingRoomMode / hasBackendRoom. */
export function compareRankingV2(a: RankingMatch, b: RankingMatch): number {
  if ((a.fit === 'fail') !== (b.fit === 'fail')) return a.fit === 'fail' ? 1 : -1;
  if (!!a.estimateOnly !== !!b.estimateOnly) return a.estimateOnly ? 1 : -1;
  const dtiOrder = (a.dtiPenalty || 0) - (b.dtiPenalty || 0);
  if (dtiOrder) return dtiOrder;
  const roomMode = !!(a.rankingRoomMode || b.rankingRoomMode);
  if (roomMode) {
    const leftRoom = !!a.hasBackendRoom;
    const rightRoom = !!b.hasBackendRoom;
    if (leftRoom !== rightRoom) return leftRoom ? -1 : 1;
    if (leftRoom && rightRoom) return comparePaymentThenRate(a, b);
  }
  return compareHeadroomFallback(a, b);
}

export function refreshRankingExplain<T>(matches: T[]): T[] {
  if (!matches.length) return matches;
  const first = matches[0] as RankingMatch;
  if (first.rankingVersion !== 2) return matches;
  const target = (matches as RankingMatch[]).find((match) => finite(match.backendTarget) != null)?.backendTarget ?? DEFAULT_BACKEND_TARGET;
  const roomMode = (matches as RankingMatch[]).some((match) => match.rankingRoomMode);
  return matches.map((match) => ({ ...match, rankingExplain: buildRankingExplain(match as unknown as RankingMatch, { target, roomMode }) }));
}

export interface RankingInput<T extends RankingMatch> {
  matches: T[];
  doesntQualify?: T[];
  lenders: CapLender[];
  bookValue?: number;
  /** Value used as the LTV denominator. Book value when known, otherwise selling price. */
  ltvBasis?: number;
  dealLtv: number | null;
  amountBeforeBackend: number;
  dtiInputsKnown: boolean;
  ltvEstimatedFromSellingPrice?: boolean;
  /** When false, a cap stored only on the eligibility rule is ignored. */
  useLenderRules?: boolean;
  target?: number;
  creditScore?: number | null;
}

/**
 * Stamp headroom and DTI, move over-cap lenders to doesntQualify, then sort.
 * Callers turn this on with DEAL_BUILDER_RANKING_V2.
 */
export function applyDealBuilderRanking<T extends RankingMatch>(input: RankingInput<T>): {
  matches: T[];
  doesntQualify: T[];
  warnings: DealWarning[];
  backendTarget: number;
} {
  const target = input.target ?? backendTargetFromEnv();
  const bookKnown = finite(input.bookValue) != null && (input.bookValue as number) > 0;
  const basisKnown = finite(input.ltvBasis) != null && (input.ltvBasis as number) > 0;
  const ltvBasis = basisKnown ? (input.ltvBasis as number) : bookKnown ? (input.bookValue as number) : undefined;
  const ltvKnown = finite(input.dealLtv) != null;
  const warnings = structuralDealWarnings({
    bookKnown,
    dtiInputsKnown: input.dtiInputsKnown,
    ltvEstimatedFromSellingPrice: input.ltvEstimatedFromSellingPrice === true || (!bookKnown && !!ltvBasis),
  });
  const useRules = input.useLenderRules !== false;

  const stamp = (match: T): T => {
    const lender = findLender(input.lenders, match);
    const maxLtv = resolvedMaxLtv(match, lender, input.creditScore);
    const policy = resolveDtiPolicy(lender, match.tierLabel, useRules);
    const maxDti = policy.cap;
    const ltv = ltvKnown ? input.dealLtv : null;
    const backendHeadroom = dollarBackendHeadroom(maxLtv, ltvBasis, input.amountBeforeBackend);
    const reasons = [...(match.reasons || [])];
    if (!ltvKnown && !reasons.some((line) => /book value|LTV unknown|LTV not checked/i.test(line))) {
      reasons.push('LTV unknown (no book value)');
    }
    const dti = input.dtiInputsKnown && finite(match.dti) != null ? (match.dti as number) : null;
    return { ...match, reasons, maxLtv, maxDti, ltv, dti, backendHeadroom, dtiCapSource: policy.source, dtiPenalty: 0, dtiPolicy: policy };
  };

  const kept: T[] = [];
  const blocked: T[] = [];
  const applyDti = (match: T, alreadyBlocked: boolean): { match: T; blocked: boolean } => {
    const policy = (match as T & { dtiPolicy?: DtiPolicy }).dtiPolicy || resolveDtiPolicy(findLender(input.lenders, match), match.tierLabel, useRules);
    const dti = match.dti;
    if (!input.dtiInputsKnown || dti == null) return { match, blocked: alreadyBlocked };
    if (policy.mode === 'hard' && policy.cap != null && dti > policy.cap) {
      return { match: blockForDti(match, dtiOverCapReason(dti, match.name, policy.cap)), blocked: true };
    }
    if (policy.mode === 'soft' && policy.cap != null && dti > policy.cap) {
      return { match: softenCreditUnionDti(match, policy.cap), blocked: alreadyBlocked };
    }
    if (policy.mode === 'guide' && dti > BANK_DTI_GUIDE) {
      return { match: markBankDti(match, input.creditScore), blocked: alreadyBlocked };
    }
    return { match, blocked: alreadyBlocked };
  };
  const applyLtv = (match: T, alreadyBlocked: boolean): { match: T; blocked: boolean } => {
    const ltv = finite(match.ltv);
    const maxLtv = finite(match.maxLtv);
    if (ltv == null || maxLtv == null || maxLtv <= 0 || ltv <= maxLtv) return { match, blocked: alreadyBlocked };
    return { match: markOverMaxLtv(match, ltv, maxLtv), blocked: true };
  };
  for (const match of input.matches) {
    const stamped = stamp(match);
    const ltvDecided = applyLtv(stamped, false);
    const decided = applyDti(ltvDecided.match, ltvDecided.blocked);
    if (decided.blocked) blocked.push(decided.match);
    else kept.push(decided.match);
  }
  for (const match of input.doesntQualify || []) {
    const stamped = stamp(match);
    const ltvDecided = applyLtv(stamped, true);
    const decided = applyDti(ltvDecided.match, true);
    blocked.push(decided.match);
  }

  const pool = kept.filter((match) => match.fit !== 'fail' && !match.estimateOnly);
  const roomMode = pool.filter((match) => finite(match.backendHeadroom) != null && (match.backendHeadroom as number) >= target).length >= 2;
  const mark = (match: T): T => {
    const hasBackendRoom = match.fit !== 'fail' && !match.estimateOnly && finite(match.backendHeadroom) != null && (match.backendHeadroom as number) >= target;
    return { ...match, rankingVersion: 2, rankingRoomMode: roomMode, hasBackendRoom, backendTarget: target };
  };
  const ranked = kept.map(mark).sort(compareRankingV2);
  const explained = ranked.map((match) => ({ ...match, rankingExplain: buildRankingExplain(match, { target, roomMode }) }));
  const blockedExplained = blocked
    .map(mark)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((match) => ({ ...match, rankingExplain: buildRankingExplain(match, { target, roomMode }) }));

  const missing = explained
    .filter((match) => match.fit !== 'fail' && match.maxDti == null && match.dtiCapSource !== TEAM_GUIDANCE_SOURCE)
    .map((match) => match.name);
  if (missing.length) {
    warnings.push({
      code: DTI_CAP_UNKNOWN_CODE,
      message: `DTI cap unknown for ${missing.join(', ')} — not blocked on DTI`,
    });
  }
  return { matches: explained, doesntQualify: blockedExplained, warnings, backendTarget: target };
}
