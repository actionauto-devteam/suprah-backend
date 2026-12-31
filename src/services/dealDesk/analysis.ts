/**
 * Builds the structured deal: amount financed, LTV / DTI / PTI, lender
 * matches, readiness flags. Pure — takes plain objects, returns plain
 * objects — so it is unit-testable and safe to re-run.
 */
import {
  computeStructure,
  monthlyPayment,
  ltv as calcLtv,
  dti as calcDti,
  pti as calcPti,
  rateForScore,
  resolveLtvBasis,
  round1,
  round2,
  totalMonthlyIncome,
} from './calc';
import { requiredDocsFor, RULES_VERSION } from './constants';
import { dealBuilderRankingV2Enabled, isPurchaseContract, multiTradeEnabled } from './flags';
import { matchLender } from './lenderEngine';
import type { LenderProgram } from './lenderTypes';
import { tradeTotals } from './trades';
import {
  applyLenderEligibility,
  lenderEligibilityEnabled,
  readDealFacts,
  type LenderEligibility,
  type LenderEligibilityRule,
} from './lenderEligibility';
import type { AppliedLenderRule } from './lenderRuleGovernance';
import {
  applyDealBuilderRanking,
  backendTargetFromEnv,
  markOverMaxLtv,
  resolvedMaxLtv,
  structuralDealWarnings,
  type DealWarning,
  type RankingFactor,
} from './rankingV2';
import { enteredNumber } from './completeness';
import { cashTradeConfirmWarning } from './cashDealChecks';
import { applyUnverifiedLenderRanking } from './unverifiedLenders';
import { applyCuMembership, applyCuMembershipRanking, cuMembershipEnabled, readMembershipFacts } from './cuMembership';
import { applyAfcuDtiFallback } from './afcuDtiFallback';
import {
  collectBuilderAssumptions,
  collectBuilderMissing,
  lenderReasonsWhenNoneFit,
  resolveBuilderScore,
  type BuilderAssumption,
  type BuilderLenderReason,
  type BuilderMissingItem,
} from './builderRun';

export interface LenderInput {
  _id?: unknown;
  name: string;
  type?: string;
  active?: boolean;
  minScore?: number;
  maxLtv?: number;
  maxDti?: number;
  maxPti?: number;
  maxTerm?: number;
  minAmount?: number;
  maxAmount?: number;
  maxMileage?: number;
  maxVehicleAge?: number;
  rateTiers?: { minScore: number; rate: number }[];
  /** Rate-sheet program fields — when `tiers` is set the sheet engine prices it. */
  tiers?: LenderProgram['tiers'];
  /** Org-saved eligibility rule. Ignored unless lender rules are on. */
  eligibilityRule?: LenderEligibilityRule | null;
  /** Finance-manager notes copied onto each match when rules are on. */
  fmNotes?: LenderMatch['fmNotes'];
  [k: string]: unknown;
}

export interface DealInput {
  vehicle?: any;
  tradeIn?: any;
  fourSquare?: any;
  creditApp?: any;
  coBuyer?: any;
  documents?: { kind: string }[];
  customer?: any;
  worksheet?: any;
  creditBand?: string;
}

export interface Flag {
  level: 'block' | 'warn' | 'info';
  code: string;
  message: string;
}

export interface LenderMatch {
  lenderId?: unknown;
  name: string;
  type?: string;
  fit: 'strong' | 'good' | 'stretch' | 'fail';
  score: number;
  rate?: number;
  rateMax?: number;
  term?: number;
  payment?: number;
  dti?: number;
  pti?: number;
  reasons: string[];
  partnerKey?: string;
  tierLabel?: string;
  baseRate?: number;
  rateSteps?: { label: string; value: number }[];
  maxLtv?: number;
  /** This deal's LTV. Null when book value is missing — never 0. */
  ltv?: number | null;
  /** Lender DTI cap. Null when the sheet and the rule do not document one. */
  maxDti?: number | null;
  /** Dollars of advance left for backend products. Null when LTV cannot be priced. */
  backendHeadroom?: number | null;
  hasBackendRoom?: boolean;
  /** In-memory sort marker. Not stored. */
  rankingVersion?: 2;
  rankingRoomMode?: boolean;
  backendTarget?: number;
  rankingExplain?: RankingFactor[];
  flat?: number;
  flatPct?: number;
  processingFee?: number;
  estimateOnly?: boolean;
  effectiveDate?: string;
  rateSheetStale?: boolean;
  rateSheetLabel?: string;
  warrantyCap?: number | null;
  warrantyCapPct?: number | null;
  gapCap?: number | null;
  backendCap?: number | null;
  backendNote?: string | null;
  tierMaxLtv?: number | null;
  notes?: string[];
  poiRequirement?: {
    lenderKey: string;
    lenderName: string;
    partnerKey?: string;
    source: string;
    sheet?: string;
    rule: string;
    threshold: number;
    score: number;
    amountFinanced?: number | null;
    selfEmployed?: boolean;
    waivedByScore: boolean;
    likelyRequired: boolean;
    message: string;
  } | null;
  /** True when this lender is on the unverified-rates list. */
  ratesUnverified?: boolean;
  /** Set when Cyprus is suggested after America First cuts the deal back for DTI. */
  fallbackFor?: string;
  /** Present only when DEAL_BUILDER_LENDER_RULES is on. */
  eligibility?: LenderEligibility;
  membership?: import('./cuMembership').LenderMembership;
  /** The in-force rule used for this lender, including source and last verification. */
  appliedRules?: AppliedLenderRule[];
  /** Finance-manager notes. Present only when lender rules are on. */
  fmNotes?: { id?: string; author?: { id?: string; name?: string }; authorName?: string; text: string; createdAt?: Date | string; tags?: string[] }[];
}

export interface AnalysisResult {
  computedAt: Date;
  rulesVersion: string;
  taxAmount: number;
  netTrade: number;
  amountFinanced: number;
  bookValueUsed?: number;
  /** Denominator used for LTV: book value, or selling price when book is missing. */
  ltvBasis?: number;
  ltvBasisSource?: 'book' | 'selling_price';
  ltv?: number;
  dti?: number;
  pti?: number;
  estRate?: number;
  estTerm?: number;
  estPayment?: number;
  readiness: number;
  flags: Flag[];
  /** Selected-lender proof-of-income score note. Present only when a lender and score exist. */
  lenderPoiNote?: {
    lenderKey: string;
    lenderName: string;
    partnerKey?: string;
    source: string;
    sheet?: string;
    rule: string;
    threshold: number;
    score: number;
    amountFinanced?: number | null;
    selfEmployed?: boolean;
    waivedByScore: boolean;
    likelyRequired: boolean;
    message: string;
  } | null;
  lenderMatches: LenderMatch[];
  /**
   * Lenders removed from the ranking because they hard-fail an eligibility
   * rule. The Deal Builder UI labels this group "Doesn't qualify".
   * Omitted when lender rules are off.
   */
  doesntQualify?: LenderMatch[];
  /** Book value, unknown DTI, and lenders with no documented DTI cap. Present when ranking v2 is on. */
  warnings?: DealWarning[];
  /** Package room the ranker tried to protect, in dollars. */
  backendTarget?: number;
  /** Amount financed with backend products removed. */
  amountFinancedBeforeBackend?: number;
  /** Pricing inputs the builder could not read. Empty when nothing is missing. */
  missing?: BuilderMissingItem[];
  /** Labeled estimates used so the deal could still be priced. */
  assumptions?: BuilderAssumption[];
  /** Per-lender reasons when no lender fits. Omitted when at least one lender prices. */
  lenderReasons?: BuilderLenderReason[];
}

export interface AnalysisOptions {
  defaultTaxRate?: number;
  defaultDocFee?: number;
  maxRateMarkup?: number;
  now?: Date;
  /**
   * Override DEAL_BUILDER_LENDER_RULES. Omit to follow the environment.
   * `false` keeps the historical ranking even if the flag is on.
   */
  lenderRules?: boolean;
  /**
   * Override DEAL_BUILDER_RANKING_V2. Omit to follow the environment.
   * `false` keeps rate-then-score ranking and the previous payload.
   */
  rankingV2?: boolean;
  /** Override DEAL_BUILDER_BACKEND_TARGET for this run. */
  backendTarget?: number;
  /** Home state for out-of-state rules. Defaults to Utah. */
  dealershipState?: string;
  /** Days since lastVerifiedAt before a rule is flagged stale. Default 90. */
  staleDays?: number;
}

const has = (v: unknown) => v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && Number.isNaN(v));

export function analyzeDeal(deal: DealInput, lenders: LenderInput[], opts: AnalysisOptions = {}): AnalysisResult {
  const v = deal.vehicle || {};
  const t = deal.tradeIn || {};
  const fs = deal.fourSquare || {};
  const ca = deal.creditApp || {};
  const co = deal.coBuyer || {};
  const now = opts.now || new Date();
  const markup = opts.maxRateMarkup ?? 2;

  const salePrice = enteredNumber(fs.salePrice) ?? enteredNumber(v.price) ?? (has(fs.salePrice) ? fs.salePrice : v.price);
  // Flag off: the single tradeIn, and only when it is marked present.
  // Flag on: the sum of every trade (legacy tradeIn is one trade when no array is stored).
  const multi = multiTradeEnabled();
  const totals = multi ? tradeTotals(deal) : null;
  const purchaseContract = isPurchaseContract(deal);
  const cash = fs.purchaseType === 'cash';
  const structure = computeStructure({
    salePrice,
    docFee: has(fs.docFee) ? fs.docFee : opts.defaultDocFee,
    otherFees: fs.otherFees,
    taxRate: has(fs.taxRate) ? fs.taxRate : opts.defaultTaxRate,
    downPayment: fs.downPayment,
    backendProducts: fs.backendProducts,
    tradeAllowance: totals ? totals.allowance : t.present ? t.allowance : 0,
    tradePayoff: totals ? totals.payoff : t.present ? t.payoff : 0,
  });

  const bookValueRaw = enteredNumber(v.bookValue);
  const bookValue = bookValueRaw != null && bookValueRaw > 0 ? bookValueRaw : undefined;
  const sellingPrice = enteredNumber(salePrice) ?? (typeof salePrice === 'number' && salePrice > 0 ? salePrice : undefined);
  const ltvBasis = resolveLtvBasis(bookValue, sellingPrice);
  const ltvEstimatedFromSellingPrice = ltvBasis.source === 'selling_price';
  const ltvVal = calcLtv(structure.amountFinanced, ltvBasis.value);
  const desiredTermEntered = enteredNumber(fs.desiredTerm);
  const desiredTerm = desiredTermEntered != null && desiredTermEntered >= 1 ? desiredTermEntered : 72;
  const resolvedScore = resolveBuilderScore(deal);
  const enteredScore = resolvedScore.entered ? resolvedScore.score : undefined;
  // Rate sheets need a score. Use the entered score, else a labeled band estimate.
  const score: number | undefined = cash || purchaseContract ? enteredScore : resolvedScore.score;
  const scoreAssumed = !cash && !purchaseContract && resolvedScore.assumed;
  const income = {
    grossMonthlyIncome: enteredNumber(ca.grossMonthlyIncome) ?? ca.grossMonthlyIncome,
    otherMonthlyIncome: enteredNumber(ca.otherMonthlyIncome) ?? ca.otherMonthlyIncome,
    coBuyerIncome: co.present ? (enteredNumber(co.grossMonthlyIncome) ?? co.grossMonthlyIncome) : 0,
    monthlyDebt: enteredNumber(ca.monthlyDebt) ?? ca.monthlyDebt,
    housingPayment: enteredNumber(ca.housingPayment) ?? ca.housingPayment,
  };
  const vehicleYear = enteredNumber(v.year);
  const vehicleAge = vehicleYear != null ? now.getFullYear() - vehicleYear : undefined;
  const backendProducts = Math.max(0, enteredNumber(fs.backendProducts) ?? 0);
  const amountBeforeBackend = round2(Math.max(0, structure.amountFinanced - backendProducts));
  const debtKnown = has(ca.monthlyDebt) || has(ca.housingPayment);
  const dtiInputsKnown = totalMonthlyIncome(income) > 0 && debtKnown;
  const rankingV2 = opts.rankingV2 ?? dealBuilderRankingV2Enabled();
  let rankingWarnings: DealWarning[] | undefined;
  let backendTarget: number | undefined;
  let afcuFallbackWarning: { code: string; message: string } | null = null;

  /* ── lender matching ── */
  let matches: LenderMatch[];
  let best: LenderMatch | undefined;
  let doesntQualify: LenderMatch[] | undefined;
  let estRate: number | undefined;
  let estTerm: number | undefined;
  let estPayment: number | undefined;
  let dtiVal: number | undefined;
  let ptiVal: number | undefined;

  if (purchaseContract) {
    // The contract terms are what the desk recorded. There is no lender matrix.
    matches = [];
    best = undefined;
    estRate = has(fs.rate) ? round2(Number(fs.rate)) : undefined;
    estTerm = has(fs.term) && Number(fs.term) >= 1 ? Math.round(Number(fs.term)) : undefined;
    estPayment = has(fs.monthlyPayment) && Number(fs.monthlyPayment) > 0 ? round2(Number(fs.monthlyPayment)) : undefined;
    dtiVal = estPayment != null && (!rankingV2 || dtiInputsKnown) ? calcDti(income, estPayment) : undefined;
    ptiVal = estPayment != null ? calcPti(income, estPayment) : undefined;
    if (rankingV2) {
      rankingWarnings = structuralDealWarnings({ bookKnown: !!bookValue, dtiInputsKnown, ltvEstimatedFromSellingPrice });
      backendTarget = opts.backendTarget ?? backendTargetFromEnv();
    }
  } else if (cash) {
    // Cash is not a loan. Lender matches and credit ratios are not blocking.
    matches = [];
    best = undefined;
    estRate = undefined;
    estTerm = undefined;
    estPayment = undefined;
    dtiVal = undefined;
    ptiVal = undefined;
  } else {
  const sheetInput = {
    score,
    scoreAssumed,
    vehicleYear: enteredNumber(v.year) ?? (has(v.year) ? Number(v.year) : undefined),
    mileage: enteredNumber(v.mileage) ?? (has(v.mileage) ? Number(v.mileage) : undefined),
    condition: v.condition,
    amountFinanced: structure.amountFinanced,
    ltv: ltvVal,
    term: desiredTerm,
    income: totalMonthlyIncome(income) || undefined,
    monthlyDebt: has(ca.monthlyDebt) ? Number(ca.monthlyDebt) : 0,
    housingPayment: has(ca.housingPayment) ? Number(ca.housingPayment) : 0,
    firstTimeBuyer: !!(fs.firstTimeBuyer || fs.isFirstTimeBuyer || ca.isFirstTimeBuyer),
    now,
  };
  const asText = (value: unknown) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());
  const buyerState = asText((deal as { customer?: { address?: { state?: string } } }).customer?.address?.state).toUpperCase();
  const outsideStates = (lender: LenderInput): string | null => {
    const states = Array.isArray(lender.states) ? lender.states.map((s) => asText(s).toUpperCase()).filter(Boolean) : [];
    if (!states.length || !buyerState || states.includes(buyerState)) return null;
    return states.length === 1 ? `${states[0]} only` : `Only lends in ${states.join(', ')}`;
  };
  matches = lenders
    .filter((l) => l.active !== false)
    .map((l): LenderMatch => {
      const stateReason = outsideStates(l);
      if (stateReason) {
        return {
          lenderId: l._id,
          partnerKey: typeof l.partnerKey === 'string' ? l.partnerKey : undefined,
          name: l.name,
          type: typeof l.type === 'string' ? l.type : undefined,
          fit: 'fail',
          score: 0,
          reasons: [stateReason],
        };
      }
      if (Array.isArray(l.tiers) && l.tiers.length) {
        const m = matchLender(l as unknown as LenderProgram & { _id?: unknown }, sheetInput, markup);
        return { ...m, lenderId: l._id };
      }
      const reasons: string[] = [];
      const fails: string[] = [];
      const term = Math.min(desiredTerm, l.maxTerm || desiredTerm);
      const rate = rateForScore(score, l.rateTiers && l.rateTiers.length ? l.rateTiers : undefined);
      const payment = rate != null ? monthlyPayment(structure.amountFinanced, rate, term) : undefined;
      const lDti = payment != null ? calcDti(income, payment) : undefined;
      const lPti = payment != null ? calcPti(income, payment) : undefined;
      const headroom: number[] = [];

      if (has(l.minScore)) {
        if (score == null) reasons.push('Credit score unknown');
        else if (score < (l.minScore as number)) {
          if (scoreAssumed) reasons.push(`Estimated score ${score} is below ${l.minScore} minimum — confirm the real score`);
          else fails.push(`Score ${score} below ${l.minScore} minimum`);
        } else headroom.push(Math.min(1, (score - (l.minScore as number)) / 100));
      }
      if (scoreAssumed) reasons.push(`Priced with an estimated ${score} score because no credit score was entered`);
      if (has(l.maxLtv)) {
        if (ltvVal == null) reasons.push('LTV unknown (no book value)');
        else if (ltvVal > (l.maxLtv as number)) fails.push(`LTV ${ltvVal}% over ${l.maxLtv}% max`);
        else headroom.push(((l.maxLtv as number) - ltvVal) / (l.maxLtv as number));
      }
      if (has(l.maxDti)) {
        if (lDti == null) reasons.push('DTI unknown (no income)');
        else if (lDti > (l.maxDti as number)) fails.push(`DTI ${lDti}% over ${l.maxDti}% max`);
        else headroom.push(((l.maxDti as number) - lDti) / (l.maxDti as number));
      }
      if (has(l.maxPti) && lPti != null) {
        if (lPti > (l.maxPti as number)) fails.push(`PTI ${lPti}% over ${l.maxPti}% max`);
        else headroom.push(((l.maxPti as number) - lPti) / (l.maxPti as number));
      }
      if (has(l.maxAmount) && structure.amountFinanced > (l.maxAmount as number))
        fails.push(`Amount $${Math.round(structure.amountFinanced).toLocaleString()} over $${(l.maxAmount as number).toLocaleString()} max`);
      if (has(l.minAmount) && structure.amountFinanced < (l.minAmount as number))
        fails.push(`Amount under $${(l.minAmount as number).toLocaleString()} minimum`);
      if (has(l.maxMileage) && has(v.mileage) && v.mileage > (l.maxMileage as number))
        fails.push(`Mileage ${Number(v.mileage).toLocaleString()} over ${(l.maxMileage as number).toLocaleString()} max`);
      if (has(l.maxVehicleAge) && vehicleAge != null && vehicleAge > (l.maxVehicleAge as number))
        fails.push(`Vehicle ${vehicleAge} yrs old, max ${l.maxVehicleAge}`);
      if (l.maxTerm && desiredTerm > l.maxTerm) reasons.push(`Term capped at ${l.maxTerm} mo`);

      const score100 = headroom.length
        ? Math.round((headroom.reduce((a, b) => a + b, 0) / headroom.length) * 100)
        : 40;
      const fit: LenderMatch['fit'] = fails.length
        ? 'fail'
        : scoreAssumed
          ? 'stretch'
          : score100 >= 30
            ? 'strong'
            : score100 >= 12
              ? 'good'
              : 'stretch';

      return {
        lenderId: l._id,
        name: l.name,
        type: l.type,
        fit,
        score: fails.length ? 0 : score100,
        rate,
        rateMax: rate != null ? round2(rate + markup) : undefined,
        term,
        payment,
        dti: lDti,
        pti: lPti,
        reasons: [...fails, ...reasons],
      };
    });

  const useLenderRules = opts.lenderRules ?? lenderEligibilityEnabled();
  if (useLenderRules) {
    const facts = readDealFacts(deal, {
      ltv: ltvVal,
      term: has(fs.desiredTerm) ? Number(fs.desiredTerm) : undefined,
    });
    const split = applyLenderEligibility(matches, lenders, facts, { dealershipState: opts.dealershipState, now, staleDays: opts.staleDays });
    matches = split.kept;
    doesntQualify = split.doesntQualify;
  }
  if (ltvVal != null) {
    const gate = (match: LenderMatch): LenderMatch => {
      const lender = lenders.find((row) => (match.lenderId != null && row._id != null && String(row._id) === String(match.lenderId)) || (match.partnerKey && row.partnerKey === match.partnerKey) || row.name === match.name);
      const maxLtv = resolvedMaxLtv(match, lender as any, score);
      if (maxLtv == null || !(maxLtv > 0) || ltvVal <= maxLtv) return match;
      return markOverMaxLtv(match, ltvVal, maxLtv);
    };
    matches = matches.map(gate);
    if (doesntQualify) doesntQualify = doesntQualify.map(gate);
  }
  if (cuMembershipEnabled()) {
    const membership = applyCuMembership(matches, doesntQualify, readMembershipFacts(deal));
    matches = membership.kept;
    doesntQualify = membership.doesntQualify.length || doesntQualify ? membership.doesntQualify : undefined;
  }
  if (rankingV2) {
    const applied = applyDealBuilderRanking({
      matches,
      doesntQualify,
      lenders,
      bookValue,
      ltvBasis: ltvBasis.value,
      dealLtv: ltvVal ?? null,
      amountBeforeBackend,
      dtiInputsKnown,
      useLenderRules,
      target: opts.backendTarget,
      creditScore: enteredScore ?? null,
      ltvEstimatedFromSellingPrice,
    });
    matches = applied.matches;
    doesntQualify = useLenderRules || applied.doesntQualify.length ? applied.doesntQualify : undefined;
    rankingWarnings = applied.warnings;
    backendTarget = applied.backendTarget;
  } else {
    sortLenderMatches(matches, useLenderRules);
  }

  matches = applyUnverifiedLenderRanking(matches);
  matches = applyCuMembershipRanking(matches);
  const previewPayment = matches.find((m) => m.fit !== 'fail')?.payment;
  const previewDti = previewPayment != null && dtiInputsKnown ? calcDti(income, previewPayment) : dtiVal;
  const afcuFallback = applyAfcuDtiFallback({ matches, doesntQualify, dealDti: previewDti ?? null });
  matches = afcuFallback.matches;
  afcuFallbackWarning = afcuFallback.warning;
  if (afcuFallback.warning) {
    rankingWarnings = [...(rankingWarnings || []), afcuFallback.warning];
  }

  best = matches.find((m) => m.fit !== 'fail');
  estRate = best?.rate ?? rateForScore(score);
  estTerm = best?.term ?? desiredTerm;
  estPayment = estRate != null ? monthlyPayment(structure.amountFinanced, estRate, estTerm) : undefined;
  dtiVal = estPayment != null && (!rankingV2 || dtiInputsKnown) ? calcDti(income, estPayment) : undefined;
  ptiVal = estPayment != null ? calcPti(income, estPayment) : undefined;
  }

  /* ── flags ── */
  const flags: Flag[] = [];
  const docKinds = new Set((deal.documents || []).map((d) => d.kind));

  if (!purchaseContract && !cash && !ca.consent?.granted) flags.push({ level: 'block', code: 'no_consent', message: 'Credit authorization not captured' });
  const salePriceNum = enteredNumber(salePrice);
  if (salePriceNum == null || !(salePriceNum > 0)) flags.push({ level: 'block', code: 'no_price', message: 'Sale price missing' });
  if (!cash && totalMonthlyIncome(income) <= 0) flags.push({ level: 'block', code: 'no_income', message: 'Gross monthly income missing' });
  if (!cash && !rankingV2 && !bookValue) {
    flags.push({
      level: 'warn',
      code: 'no_book',
      message: ltvEstimatedFromSellingPrice
        ? 'Book value missing, LTV estimated from selling price'
        : 'Book value missing — LTV cannot be calculated',
    });
  }
  if (!cash) {
    for (const warning of rankingWarnings || []) {
      if (warning.code === 'book_value_missing' || warning.code === 'dti_unknown') flags.push({ level: 'warn', code: warning.code, message: warning.message });
      else if (warning.code === 'dti_cap_unknown') flags.push({ level: 'info', code: warning.code, message: 'Some suggested lenders have no DTI cap on file, so DTI was not used to block them' });
    }
  }
  if (!purchaseContract && !cash && enteredScore == null) flags.push({ level: 'warn', code: 'no_score', message: scoreAssumed ? `Credit score missing — priced with an estimated ${score} from the ${resolvedScore.band} band` : 'Credit score missing' });
  else if (!purchaseContract && !cash && ca.creditScoreSource !== 'bureau') flags.push({ level: 'info', code: 'score_unverified', message: 'Credit score is self-reported, not from a bureau pull' });
  if (ltvVal != null && ltvVal > 130) flags.push({ level: 'warn', code: 'ltv_high', message: `LTV ${ltvVal}% is high for most lenders` });
  if (dtiVal != null && dtiVal > 50) flags.push({ level: 'warn', code: 'dti_high', message: `DTI ${dtiVal}% is above 50%` });
  if (ptiVal != null && ptiVal > 20) flags.push({ level: 'warn', code: 'pti_high', message: `PTI ${ptiVal}% is above 20%` });
  if (structure.netTrade < 0) flags.push({ level: 'info', code: 'negative_equity', message: `Negative equity of $${Math.abs(Math.round(structure.netTrade)).toLocaleString()} rolled in` });
  if (has(ca.employmentMonths) && ca.employmentMonths < 6) flags.push({ level: 'info', code: 'short_job', message: 'Less than 6 months at current job' });
  if (has(ca.residenceMonths) && ca.residenceMonths < 6) flags.push({ level: 'info', code: 'short_residence', message: 'Less than 6 months at current address' });
  if (!docKinds.has('proof_income')) flags.push({ level: 'info', code: 'income_unverified', message: 'No proof of income uploaded' });
  for (const kind of requiredDocsFor(deal)) {
    if (!docKinds.has(kind)) flags.push({ level: 'warn', code: `missing_${kind}`, message: `Missing document: ${kind.replace(/_/g, ' ')}` });
  }
  if (!purchaseContract && !cash && !lenders.length) {
    flags.push({ level: 'warn', code: 'no_lender', message: 'No active lenders are set up for this store' });
  } else if (!purchaseContract && !cash && lenders.length && !best) {
    flags.push({
      level: 'warn',
      code: 'no_lender',
      message: doesntQualify?.length
        ? 'No lender in the matrix qualifies for this deal as structured'
        : 'No lender in the matrix fits this deal as structured',
    });
  }
  if (purchaseContract) {
    flags.push({ level: 'info', code: 'purchase_contract', message: 'In-house purchase contract — rate, term, and payment are the contract, not a lender match' });
    if (!has(fs.rate) || Number(fs.rate) < 0) flags.push({ level: 'warn', code: 'no_rate', message: 'Contract rate missing' });
    if (!has(fs.term) || Number(fs.term) < 1) flags.push({ level: 'warn', code: 'no_term', message: 'Contract term missing' });
    if (!has(fs.monthlyPayment) || !(Number(fs.monthlyPayment) > 0)) flags.push({ level: 'warn', code: 'no_payment', message: 'Contract monthly payment missing' });
  }
  if (fs.firstTimeBuyer || fs.isFirstTimeBuyer || ca.isFirstTimeBuyer)
    flags.push({ level: 'info', code: 'first_time_buyer', message: 'First-time buyer — collect paystubs (some lenders pay no flat)' });
  if (fs.downPaymentMethod === 'card' && has(fs.downPayment) && fs.downPayment > 0)
    flags.push({ level: 'info', code: 'card_fee', message: `Card down payment — 4% fee ≈ $${Math.round(fs.downPayment * 0.04).toLocaleString()}` });
  if (fs.purchaseType === 'cash') flags.push({ level: 'info', code: 'cash_deal', message: 'Marked as a cash deal — lender matches shown for reference' });
  const cashTrade = cashTradeConfirmWarning(deal);
  if (cashTrade) flags.push({ level: 'warn', code: cashTrade.code, message: cashTrade.message });
  if (afcuFallbackWarning) flags.push({ level: 'warn', code: afcuFallbackWarning.code, message: afcuFallbackWarning.message });
  if ((deal as { worksheet?: { outOfState?: boolean } }).worksheet?.outOfState) flags.push({ level: 'info', code: 'out_of_state', message: 'Buyer is out of state' });
  if (has(fs.desiredPayment) && estPayment != null && estPayment > Number(fs.desiredPayment) * 1.1)
    flags.push({ level: 'info', code: 'over_target', message: `Estimated payment $${Math.round(estPayment)} is over the customer's $${fs.desiredPayment} target` });

  const penalty = flags.reduce((s, f) => s + (f.level === 'block' ? 35 : f.level === 'warn' ? 10 : 3), 0);
  const readiness = Math.max(0, Math.min(100, 100 - penalty));
  const missing = collectBuilderMissing(deal, { lenderCount: cash || purchaseContract ? undefined : lenders.filter((l) => l.active !== false).length });
  const assumptions = collectBuilderAssumptions(deal, { defaultTaxRate: opts.defaultTaxRate, defaultDocFee: opts.defaultDocFee });
  const lenderReasons = !purchaseContract && !cash && !best ? lenderReasonsWhenNoneFit(matches, doesntQualify) : undefined;

  return {
    computedAt: now,
    rulesVersion: RULES_VERSION,
    taxAmount: structure.taxAmount,
    netTrade: structure.netTrade,
    amountFinanced: structure.amountFinanced,
    bookValueUsed: bookValue,
    ltvBasis: ltvBasis.value,
    ltvBasisSource: ltvBasis.source,
    ltv: ltvVal,
    dti: dtiVal,
    pti: ptiVal,
    estRate: estRate != null ? round2(estRate) : undefined,
    estTerm,
    estPayment,
    readiness,
    flags,
    lenderMatches: matches,
    missing,
    assumptions,
    ...(lenderReasons?.length ? { lenderReasons } : {}),
    ...(doesntQualify ? { doesntQualify } : {}),
    ...(rankingV2
      ? {
          warnings: rankingWarnings || [],
          backendTarget: backendTarget ?? backendTargetFromEnv(),
          amountFinancedBeforeBackend: amountBeforeBackend,
        }
      : {}),
  };
}

/**
 * Fits first, then lowest rate, then rate-sheet fails.
 * Ranking adjustments apply only while lender rules are on, and only among
 * lenders that were not removed for a hard fail.
 */
function sortLenderMatches(matches: LenderMatch[], useAdjustments = false): LenderMatch[] {
  return matches.sort((a, b) => {
    if ((a.fit === 'fail') !== (b.fit === 'fail')) return a.fit === 'fail' ? 1 : -1;
    // "as low as" programs (CPS, GLS) after lenders with exact sheet pricing
    if (!!a.estimateOnly !== !!b.estimateOnly) return a.estimateOnly ? 1 : -1;
    if (useAdjustments) {
      const adj = (b.eligibility?.rankingAdjustment || 0) - (a.eligibility?.rankingAdjustment || 0);
      if (adj) return adj;
    }
    const ra = a.rate ?? 99;
    const rb = b.rate ?? 99;
    if (ra !== rb) return ra - rb;
    return b.score - a.score;
  });
}

export function hasBlockingFlags(flags?: Flag[]): boolean {
  return !!flags?.some((f) => f.level === 'block');
}

export { round1 };
