/**
 * Lender matching engine — finds the exact rate a lender's rate sheet gives
 * for this deal. Pure function: same inputs → same answer, so every rate
 * shown to a Finance Manager (and printed on the summary PDF) can be
 * traced back to one row of one sheet.
 *
 * Steps per lender:
 *  1. hard limits (score, mileage, vehicle age, amount, DTI/PTI, term caps)
 *  2. tier for the customer's score
 *  3. rate rows that fit vehicle year, condition, amount, mileage and term
 *     (if the asked term is too long, the longest allowed term is used)
 *  4. LTV check per row (or overage add, where the sheet allows it)
 *  5. rate adds (vehicle age / mileage / LTV), capped at the sheet max rate
 *  6. lowest resulting rate wins; payment, ratios and dealer flat computed
 */
import { CREDIT_BANDS, monthlyPayment, round2, round1 } from './calc';
import type { FlatRule, LenderProgram, LenderTier, RateRow } from './lenderTypes';

export interface MatchInput {
  score?: number;
  vehicleYear?: number;
  mileage?: number;
  condition?: 'new' | 'used' | 'cpo';
  amountFinanced: number;
  ltv?: number;
  term: number;
  /** First-time buyer, used only by flat rules that name that condition. */
  firstTimeBuyer?: boolean;
  /** Monthly income + debts for DTI/PTI (all optional). */
  income?: number;
  monthlyDebt?: number;
  housingPayment?: number;
  now?: Date;
  /** True when `score` is an estimated band, not a score entered on the deal. */
  scoreAssumed?: boolean;
}

export interface RateStep {
  label: string;
  value: number;
}

export interface EngineMatch {
  lenderId?: unknown;
  partnerKey?: string;
  name: string;
  type?: string;
  fit: 'strong' | 'good' | 'stretch' | 'fail';
  score: number;
  tierLabel?: string;
  baseRate?: number;
  rateSteps: RateStep[];
  rate?: number;
  rateMax?: number;
  term?: number;
  payment?: number;
  maxLtv?: number;
  dti?: number;
  pti?: number;
  flat?: number;
  flatPct?: number;
  processingFee?: number;
  estimateOnly?: boolean;
  /** Effective date of the rate sheet used to price this match. */
  effectiveDate?: string;
  /** True when that sheet is about 6 months old or older. */
  rateSheetStale?: boolean;
  /** Shown when rateSheetStale is true. */
  rateSheetLabel?: string;
  warrantyCap?: number | null;
  warrantyCapPct?: number | null;
  gapCap?: number | null;
  backendCap?: number | null;
  backendNote?: string | null;
  /** Highest front-end LTV printed for the priced tier, when the sheet has more than one column. */
  tierMaxLtv?: number | null;
  reasons: string[];
  notes: string[];
}

/** Jul 1, 2026 is 171 days before Dec 19, 2026 — the cutoff used for "about 6 months". */
export const RATE_SHEET_STALE_DAYS = 171;
export const RATE_SHEET_STALE_LABEL = 'rate sheet may be stale';

export function rateSheetMayBeStale(effectiveDate: string | undefined, now: Date): boolean {
  if (!effectiveDate || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) return false;
  const effective = Date.parse(`${effectiveDate}T00:00:00Z`);
  if (!Number.isFinite(effective)) return false;
  return (now.getTime() - effective) / 86400000 >= RATE_SHEET_STALE_DAYS;
}

const has = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function scoreInTier(score: number, t: LenderTier) {
  return score >= t.minScore && (t.maxScore == null || score <= t.maxScore);
}

function rowFits(r: RateRow, ctx: { year?: number; amount: number; mileage?: number; isNew: boolean }) {
  if (r.rate == null) return 'na';
  if (has(ctx.year)) {
    if (r.minYear != null && ctx.year < r.minYear) return 'year';
    if (r.maxYear != null && ctx.year > r.maxYear) return 'year';
  }
  if (r.condition === 'new' && !ctx.isNew) return 'condition';
  if (r.condition === 'used' && ctx.isNew) return 'condition';
  if (r.minAmount != null && ctx.amount < r.minAmount) return 'amount';
  if (r.maxMileage != null && has(ctx.mileage) && ctx.mileage > r.maxMileage) return 'mileage';
  return 'ok';
}

function flatFor(lender: LenderProgram, input: MatchInput, amount: number, term: number): { flat?: number; pct?: number } {
  const rules = lender.flats || [];
  if (!rules.length) return {};
  if (lender.flatMinAmount && amount < lender.flatMinAmount) return { flat: 0, pct: 0 };
  const s = input.score;
  const y = input.vehicleYear;
  const m = input.mileage;
  const rule = rules.find((r: FlatRule) => {
    if (r.minScore != null && !(has(s) && s >= r.minScore)) return false;
    if (r.maxScore != null && !(has(s) && s <= r.maxScore)) return false;
    if (r.minYear != null && !(has(y) && y >= r.minYear)) return false;
    if (r.maxYear != null && !(has(y) && y <= r.maxYear)) return false;
    if (r.minAmount != null && amount < r.minAmount) return false;
    if (r.maxMileage != null && has(m) && m > r.maxMileage) return false;
    if (r.minMileage != null && !(has(m) && m >= r.minMileage)) return false;
    if (r.minTerm != null && term < r.minTerm) return false;
    if (r.firstTimeBuyer != null && input.firstTimeBuyer !== r.firstTimeBuyer) return false;
    return true;
  });
  if (!rule) return { flat: 0, pct: 0 };
  let flat = rule.fixed != null ? rule.fixed : ((rule.pct || 0) / 100) * amount;
  const cap = rule.cap ?? lender.flatMax;
  if (cap != null) flat = Math.min(flat, cap);
  return { flat: round2(flat), pct: rule.pct };
}

export function matchLender(lender: LenderProgram & { _id?: unknown }, input: MatchInput, markup = 2): EngineMatch {
  const now = input.now || new Date();
  const year = input.vehicleYear;
  const age = has(year) ? now.getFullYear() - year : undefined;
  const isNew = input.condition === 'new';
  const amount = input.amountFinanced;
  const assumed = !has(input.score);
  const score = has(input.score) ? input.score : CREDIT_BANDS.unsure;
  const scoreAssumed = assumed || !!input.scoreAssumed;
  const fails: string[] = [];
  const reasons: string[] = [];
  if (scoreAssumed) reasons.push(`Priced with an estimated ${score} score because no credit score was entered`);
  const stale = rateSheetMayBeStale(lender.effectiveDate, now);
  const notes = [...(stale ? [RATE_SHEET_STALE_LABEL] : []), ...(lender.notes || [])].slice(0, 6);

  const base: EngineMatch = {
    lenderId: lender._id,
    partnerKey: lender.partnerKey,
    name: lender.name,
    type: lender.type,
    fit: 'fail',
    score: 0,
    rateSteps: [],
    reasons,
    notes,
    processingFee: lender.processingFee,
    estimateOnly: lender.estimateOnly,
    effectiveDate: lender.effectiveDate,
    ...(stale ? { rateSheetStale: true, rateSheetLabel: RATE_SHEET_STALE_LABEL } : {}),
  };

  /* 1 — lender-wide hard limits */
  if (lender.firstTimeBuyerAllowed === false && input.firstTimeBuyer) fails.push('First-time buyers are not accepted on this rate sheet');
  if (lender.minScore != null && score < lender.minScore) {
    if (scoreAssumed) reasons.push(`Estimated score ${score} is below ${lender.minScore} minimum — confirm the real score`);
    else fails.push(`Score ${score} below ${lender.minScore} minimum`);
  }
  if (lender.maxMileage != null && has(input.mileage) && input.mileage > lender.maxMileage)
    fails.push(`${input.mileage.toLocaleString()} mi over ${lender.maxMileage.toLocaleString()} mi limit`);
  if (lender.maxVehicleAge != null && has(age) && age > lender.maxVehicleAge) fails.push(`Vehicle is ${age} yrs old (max ${lender.maxVehicleAge})`);
  if (lender.minYear != null && has(year) && year < lender.minYear) fails.push(`Model year ${year} older than ${lender.minYear}`);
  if (lender.minAmount != null && amount < lender.minAmount) fails.push(`Amount under $${lender.minAmount.toLocaleString()} minimum`);
  if (lender.maxAmount != null && amount > lender.maxAmount) fails.push(`Amount over $${lender.maxAmount.toLocaleString()} maximum`);
  if (fails.length) return { ...base, reasons: [...fails, ...reasons] };

  /* 2 — tier */
  const tiers = (lender.tiers || []).filter((t) => scoreInTier(score, t));
  if (!tiers.length) return { ...base, reasons: [`No tier on this sheet for a ${score} score`] };

  /* term cap from mileage table / lender max term */
  let termLimit = lender.maxTerm ?? 999;
  if (lender.termMileageCaps?.length && has(input.mileage)) {
    const caps = [...lender.termMileageCaps].sort((a, b) => a.maxMileage - b.maxMileage);
    const cap = caps.find((c) => input.mileage! <= c.maxMileage);
    if (!cap) return { ...base, reasons: [`${input.mileage.toLocaleString()} mi is over this lender's mileage table`] };
    termLimit = Math.min(termLimit, cap.maxTerm);
  }

  /* 3–5 — every (tier, row) candidate */
  type Cand = { tier: LenderTier; row: RateRow; term: number; baseRate: number; steps: RateStep[]; rate: number; maxLtv?: number; overLtv: boolean };
  const cands: Cand[] = [];
  const why = new Set<string>();
  const ctx = { year, amount, mileage: input.mileage, isNew };

  for (const tier of tiers) {
    const tierTermLimit = Math.min(termLimit, tier.maxTerm ?? 999);
    if (tier.maxAmount != null && amount > tier.maxAmount) {
      why.add(`${tier.label}: amount over $${tier.maxAmount.toLocaleString()}`);
      continue;
    }
    const rows = tier.rates.filter((r) => {
      const f = rowFits(r, ctx);
      if (f === 'amount') why.add(`Longer terms need $${r.minAmount!.toLocaleString()}+ financed`);
      if (f === 'mileage') why.add(`Mileage over ${r.maxMileage!.toLocaleString()} for some terms`);
      if (f === 'year') why.add(`No ${tier.label} rate for a ${year} model year at some terms`);
      return f === 'ok';
    });
    if (!rows.length) continue;

    // term: the row covering the asked term, else the longest allowed one
    const wanted = Math.min(input.term, tierTermLimit);
    let pick = rows.filter((r) => (r.minTerm ?? 1) <= wanted && r.maxTerm >= wanted);
    let term = wanted;
    if (!pick.length) {
      const shorter = rows.filter((r) => (r.minTerm ?? 1) <= wanted).sort((a, b) => b.maxTerm - a.maxTerm);
      if (!shorter.length) continue;
      term = Math.min(shorter[0].maxTerm, wanted);
      pick = shorter.filter((r) => r.maxTerm === shorter[0].maxTerm);
    }

    for (const row of pick) {
      const maxLtv = row.maxLtv ?? tier.maxLtv;
      const years = row.minYear && row.maxYear ? `${row.minYear}–${row.maxYear}` : row.minYear ? `${row.minYear}+` : row.maxYear ? `${row.maxYear} & older` : '';
      const ltvTxt = row.maxLtv ? `, LTV to ${row.maxLtv}%` : '';
      const steps: RateStep[] = [{ label: `${tier.label} · ${row.minTerm && row.minTerm > 1 ? `${row.minTerm}–` : 'up to '}${row.maxTerm} mo${years ? ` · ${years} models` : ''}${ltvTxt}${row.condition ? ` · ${row.condition}` : ''}`, value: row.rate! }];
      let rate = row.rate!;
      let overLtv = false;
      if (has(input.ltv) && maxLtv != null && input.ltv > maxLtv) {
        const over = input.ltv - maxLtv;
        const add = (lender.ltvOverageAdds || []).sort((a, b) => a.upTo - b.upTo).find((o) => over <= o.upTo);
        if (!add) {
          why.add(`LTV ${input.ltv}% over ${tier.label} max ${maxLtv}%`);
          continue;
        }
        overLtv = true;
        rate += add.add;
        steps.push({ label: `LTV ${round1(over)} pts over ${maxLtv}%`, value: add.add });
      }
      // rate adds: largest per group (ladders are alternatives; separate groups stack)
      const adds = (lender.rateAdds || []).filter(
        (a) =>
          (a.maxYear == null || (has(year) && year <= a.maxYear)) &&
          (a.minAge == null || (has(age) && age >= a.minAge)) &&
          (a.minMileage == null || (has(input.mileage) && input.mileage >= a.minMileage)) &&
          (a.minLtv == null || (has(input.ltv) && input.ltv > a.minLtv)) &&
          (a.minTerm == null || term >= a.minTerm) &&
          (a.maxTerm == null || term <= a.maxTerm),
      );
      const byGroup = new Map<string, (typeof adds)[number]>();
      for (const a of adds) {
        const g = a.group || 'default';
        const cur = byGroup.get(g);
        if (!cur || a.add > cur.add) byGroup.set(g, a);
      }
      for (const top of byGroup.values()) {
        rate += top.add;
        steps.push({ label: top.label, value: top.add });
      }
      if (lender.maxRate != null && rate > lender.maxRate) {
        steps.push({ label: `Capped at sheet max ${lender.maxRate}%`, value: round2(lender.maxRate - rate) });
        rate = lender.maxRate;
      }
      cands.push({ tier, row, term, baseRate: row.rate!, steps, rate: round2(rate), maxLtv, overLtv });
    }
  }

  if (!cands.length) {
    const r = [...why];
    if (!r.length) r.push(`No rate on the sheet for a ${year ?? 'this'} vehicle at ${input.term} months`);
    return { ...base, reasons: r };
  }

  cands.sort((a, b) => a.rate - b.rate || b.term - a.term);
  const best = cands[0];
  const payment = monthlyPayment(amount, best.rate, best.term);

  /* DTI / PTI */
  let dti: number | undefined;
  let pti: number | undefined;
  if (has(input.income) && input.income > 0) {
    dti = round1((((input.monthlyDebt || 0) + (input.housingPayment || 0) + payment) / input.income) * 100);
    pti = round1((payment / input.income) * 100);
    const maxDti = best.tier.maxDti ?? lender.maxDti;
    if (maxDti != null && dti > maxDti) return { ...base, tierLabel: best.tier.label, rate: best.rate, term: best.term, payment, dti, pti, reasons: [`DTI ${dti}% over ${maxDti}% max`] };
    if (lender.maxPti != null && pti > lender.maxPti) return { ...base, tierLabel: best.tier.label, rate: best.rate, term: best.term, payment, dti, pti, reasons: [`PTI ${pti}% over ${lender.maxPti}% max`] };
  } else {
    reasons.push('DTI not checked (no income)');
  }

  if (best.term < input.term) reasons.push(`Term capped at ${best.term} mo`);
  if (best.overLtv) reasons.push(`Priced with an LTV overage add`);
  if (!has(input.ltv)) reasons.push('LTV not checked (no book value)');
  if (lender.estimateOnly) reasons.push('“As low as” rate — lender prices at approval');
  if (best.tier.note) reasons.push(best.tier.note);

  /* fit: how much room under the limits */
  const headroom: number[] = [];
  if (has(input.ltv) && best.maxLtv) headroom.push((best.maxLtv - input.ltv) / best.maxLtv);
  // An unknown DTI cap is not 50%. Inventing one made lenders with no
  // published cap look tighter or looser than the sheet and moved the fit score.
  const maxDti = best.tier.maxDti ?? lender.maxDti;
  if (maxDti != null && dti != null) headroom.push((maxDti - dti) / maxDti);
  const room = headroom.length ? headroom.reduce((a, b) => a + b, 0) / headroom.length : 0.15;
  const score100 = Math.max(1, Math.round(room * 100) - (best.overLtv ? 10 : 0) - (lender.estimateOnly ? 15 : 0));
  const fit: EngineMatch['fit'] = lender.estimateOnly || best.overLtv || scoreAssumed ? 'stretch' : score100 >= 25 ? 'strong' : score100 >= 10 ? 'good' : 'stretch';

  const { flat, pct } = flatFor(lender, input, amount, best.term);

  return {
    ...base,
    fit,
    score: score100,
    tierLabel: best.tier.label,
    baseRate: best.baseRate,
    rateSteps: best.steps,
    rate: best.rate,
    rateMax: round2(best.rate + markup),
    term: best.term,
    payment,
    maxLtv: best.maxLtv,
    warrantyCap: best.tier.warrantyCap ?? null,
    warrantyCapPct: best.tier.warrantyCapPct ?? null,
    gapCap: best.tier.gapCap ?? null,
    backendCap: best.tier.backendCap ?? null,
    backendNote: best.tier.backendNote ?? null,
    tierMaxLtv: best.tier.maxLtv ?? best.maxLtv ?? null,
    dti,
    pti,
    flat,
    flatPct: pct,
    reasons,
  };
}

/** Rank many lenders: fits first (best fit, then lowest rate), then fails. */
export function rankLenders(lenders: (LenderProgram & { _id?: unknown })[], input: MatchInput, markup = 2): EngineMatch[] {
  return lenders
    .filter((l) => l.active !== false)
    .map((l) => matchLender(l, input, markup))
    .sort((a, b) => {
      if ((a.fit === 'fail') !== (b.fit === 'fail')) return a.fit === 'fail' ? 1 : -1;
      if (!!a.estimateOnly !== !!b.estimateOnly) return a.estimateOnly ? 1 : -1;
      return (a.rate ?? 99) - (b.rate ?? 99) || b.score - a.score;
    });
}
