/**
 * Deal Desk approval accuracy. Pure: no database and no DealersCloud.
 *
 * A prediction freezes when a deal is approved for F&I (into ready_for_fi
 * from anywhere except the offer rotation and an FM release). The latest
 * prediction is current. Predictions are insert-only.
 *
 * Hit: approved as-is, same lender as predicted, payment within
 * PAYMENT_SAME_DOLLARS (a missing payment does not contradict).
 * Countered, or approved as-is that misses that bar: partial.
 * Declined: miss. Customer walked: excluded from the rates, counted apart.
 */
import { approvalTrackingEnabled, dealBuilderRankingV2Enabled } from './flags';
import { compareRankingV2, refreshRankingExplain, type RankingMatch } from './rankingV2';

export const PAYMENT_SAME_DOLLARS = 25;
export const TRACK_RECORD_MIN_SAMPLE = 5;
export const TRACK_RECORD_MAX_NUDGE = 5;
/** Full nudge may move a lender by at most this many APR points. */
export const TRACK_RECORD_RATE_NUDGE = 0.25;
export const TOP_MISS_REASONS = 5;
export const RECENT_MISSES_LIMIT = 20;
export const DENVER_TIMEZONE = 'America/Denver';

export const OUTCOME_RESULTS = ['approved_as_is', 'countered', 'declined', 'customer_walked'] as const;
export type OutcomeResult = (typeof OUTCOME_RESULTS)[number];

export const REASON_CODES = [
  'rate_higher',
  'ltv_too_high',
  'pti_dti',
  'income_verification',
  'credit_score',
  'time_on_job',
  'stips',
  'out_of_state',
  'customer_declined_terms',
  'other',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const APPROVER_TYPES = ['desk', 'auto', 'manual'] as const;
export type ApproverType = (typeof APPROVER_TYPES)[number];

export type Classification = 'hit' | 'partial' | 'miss' | 'walked';

/** Stages that return a deal to the F&I queue without a new desk approval. */
const ROTATION_FROM = new Set(['offered', 'working', 'in_fi']);

export const RULE_BODY_KEYS = [
  'shortName',
  'membershipRequired',
  'membershipHow',
  'membershipRequirement',
  'geographicEligibility',
  'states',
  'residencyStates',
  'employerEligibility',
  'employers',
  'requirement',
  'outOfState',
  'establishedCreditRequired',
  'rankingAdjustments',
  'firstTimeBuyer',
  'minEmploymentMonths',
  'minResidenceMonths',
  'minCreditHistoryMonths',
  'minScore',
  'maxTerm',
  'maxLtv',
  'maxDti',
  'maxMileage',
  'minModelYear',
  'version',
  'status',
  'active',
] as const;

export interface LenderRef {
  id: string | null;
  name: string | null;
}

export interface AppliedRuleRef {
  id: string;
  version: number | null;
}

export interface PersonRef {
  id: string;
  name: string;
}

export interface PredictionSnapshot {
  id?: string;
  dealId: string;
  dealNumber: number;
  predictedAt: string;
  predictedBy: PersonRef | 'auto';
  approverType: ApproverType;
  lender: LenderRef;
  rate: number | null;
  term: number | null;
  payment: number | null;
  down: number | null;
  amountFinanced: number | null;
  ltv: number | null;
  bookValue: number | null;
  bookSource: string | null;
  readiness: number | null;
  appliedRules: AppliedRuleRef[];
}

export interface OutcomeSnapshot {
  result: OutcomeResult;
  lender: LenderRef | null;
  rate: number | null;
  term: number | null;
  payment: number | null;
  amountFinanced: number | null;
  backendProducts: { name: string; price: number }[];
  reason: string | null;
  reasonCode: ReasonCode | null;
  source: 'fm' | 'dc';
  recordedAt: string;
  recordedBy: PersonRef;
  predictionId: string | null;
  financeManager: PersonRef | null;
}

export interface AccuracyRow {
  dealId: string;
  dealNumber: number;
  prediction: PredictionSnapshot | null;
  outcome: OutcomeSnapshot;
}

export interface TrackRecord {
  approvedAsIs: number;
  total: number;
  partial: number;
  miss: number;
  avgDeltaDollars: number | null;
  bucket: string;
  sampleSize: number;
}

export interface RankableMatch {
  lenderId?: unknown;
  name?: string;
  fit: string;
  score: number;
  rate?: number;
  estimateOnly?: boolean;
  eligibility?: { rankingAdjustment?: number } | null;
  appliedRules?: { id?: unknown; version?: number | null }[];
  trackRecord?: TrackRecord;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

function finite(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function text(value: unknown): string | null {
  if (value == null) return null;
  const s = String(value).trim();
  return s || null;
}

export function assertPredictionOp(op: 'insert' | 'update' | 'delete'): void {
  if (op !== 'insert') throw new Error('Approval predictions are immutable once written');
}

export function freezeDeep<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as object)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

export function shouldFreezePrediction(from: string, to: string): boolean {
  return to === 'ready_for_fi' && !ROTATION_FROM.has(from);
}

export function shouldRequestOutcome(input: { to?: string | null; dead?: boolean }): boolean {
  if (input.dead) return true;
  return input.to === 'signed' || input.to === 'funded';
}

/** No person, or the auto-advance actor, is an automatic approval. */
export function approverTypeFor(actor: { id?: string } | null | undefined, override: boolean): ApproverType {
  if (!actor?.id || actor.id === 'auto') return 'auto';
  return override ? 'manual' : 'desk';
}

export function ltvBand(ltv: number | null | undefined): string {
  if (ltv == null || !Number.isFinite(ltv)) return 'unknown';
  if (ltv <= 100) return '<=100';
  if (ltv <= 115) return '100-115';
  if (ltv <= 125) return '115-125';
  if (ltv <= 135) return '125-135';
  return '>135';
}

/** Same applied lender-rule ids when the deal used rules; otherwise the LTV band. */
export function similarityBucket(ruleIds: Array<string | null | undefined>, ltv: number | null | undefined): { key: string; label: string } {
  const ids = [...new Set(ruleIds.map((id) => (id ? String(id) : '')).filter(Boolean))].sort();
  if (ids.length) {
    const label = `rule:${ids.join('+')}`;
    return { key: label, label };
  }
  const band = ltvBand(ltv);
  return { key: `ltv:${band}`, label: band };
}

function normName(name: string | null | undefined): string {
  return (name || '').trim().toLowerCase();
}

export function lendersMatch(predicted: LenderRef | null | undefined, actual: LenderRef | null | undefined): boolean {
  if (!predicted || (!predicted.id && !predicted.name)) return !actual?.id && !normName(actual?.name);
  if (predicted.id && actual?.id) return String(predicted.id) === String(actual.id);
  const predictedName = normName(predicted.name);
  const actualName = normName(actual?.name);
  if (predictedName && actualName) return predictedName === actualName;
  return !actual?.id && !actualName;
}

export function paymentCountsAsSame(predicted: number | null | undefined, actual: number | null | undefined): boolean {
  if (predicted == null || actual == null || !Number.isFinite(predicted) || !Number.isFinite(actual)) return true;
  return Math.abs(actual - predicted) <= PAYMENT_SAME_DOLLARS;
}

/**
 * Null when an approved-as-is outcome has no desk prediction to compare.
 * Those rows are left out of the hit rate.
 */
export function classifyOutcome(prediction: PredictionSnapshot | null | undefined, outcome: Pick<OutcomeSnapshot, 'result' | 'lender' | 'payment'>): Classification | null {
  if (outcome.result === 'customer_walked') return 'walked';
  if (outcome.result === 'declined') return 'miss';
  if (outcome.result === 'countered') return 'partial';
  if (!prediction) return null;
  return lendersMatch(prediction.lender, outcome.lender) && paymentCountsAsSame(prediction.payment, outcome.payment) ? 'hit' : 'partial';
}

export function outcomeDiff(prediction: PredictionSnapshot | null | undefined, outcome: Pick<OutcomeSnapshot, 'lender' | 'payment' | 'rate'>) {
  if (!prediction) return { paymentGap: null, rateGap: null, lenderMatched: null as boolean | null };
  const paymentGap = prediction.payment != null && outcome.payment != null ? round2(outcome.payment - prediction.payment) : null;
  const rateGap = prediction.rate != null && outcome.rate != null ? round2(outcome.rate - prediction.rate) : null;
  return { paymentGap, rateGap, lenderMatched: lendersMatch(prediction.lender, outcome.lender) };
}

/** Actual minus predicted. Payment when both exist, otherwise amount financed. */
export function dollarDelta(prediction: PredictionSnapshot | null | undefined, outcome: Pick<OutcomeSnapshot, 'payment' | 'amountFinanced'>): number | null {
  if (!prediction) return null;
  if (prediction.payment != null && outcome.payment != null) return round2(outcome.payment - prediction.payment);
  if (prediction.amountFinanced != null && outcome.amountFinanced != null) return round2(outcome.amountFinanced - prediction.amountFinanced);
  return null;
}

function chosenMatch(deal: any) {
  const selected = deal?.selectedLender;
  const matches: any[] = Array.isArray(deal?.lenderMatches) ? deal.lenderMatches : [];
  const same = (m: any) =>
    !!selected &&
    ((selected.lenderId && m.lenderId && String(selected.lenderId) === String(m.lenderId)) ||
      (selected.partnerKey && m.partnerKey && selected.partnerKey === m.partnerKey) ||
      (selected.name && m.name === selected.name));
  const live = selected ? matches.find(same) : matches.find((m) => m.fit !== 'fail');
  const base = selected || live;
  if (!base) return null;
  const rules = Array.isArray(base.appliedRules) && base.appliedRules.length ? base.appliedRules : live?.appliedRules;
  return { ...base, appliedRules: Array.isArray(rules) ? rules : [] };
}

export function buildPrediction(deal: any, actor: { id?: string; name?: string } | null | undefined, override: boolean, now = new Date()): PredictionSnapshot {
  const match = chosenMatch(deal);
  const analysis = deal?.analysis || {};
  const vehicle = deal?.vehicle || {};
  const bookFromVehicle = finite(vehicle.bookValue);
  const prediction: PredictionSnapshot = {
    dealId: String(deal?._id || deal?.id || ''),
    dealNumber: Number(deal?.dealNumber) || 0,
    predictedAt: now.toISOString(),
    predictedBy: actor?.id && actor.id !== 'auto' ? { id: String(actor.id), name: actor.name || 'User' } : 'auto',
    approverType: approverTypeFor(actor, override),
    lender: {
      id: match?.lenderId ? String(match.lenderId) : null,
      name: text(match?.name),
    },
    rate: finite(match?.rate ?? analysis.estRate),
    term: finite(match?.term ?? analysis.estTerm),
    payment: finite(match?.payment ?? analysis.estPayment),
    down: finite(deal?.fourSquare?.downPayment),
    amountFinanced: finite(analysis.amountFinanced),
    ltv: finite(analysis.ltv),
    bookValue: bookFromVehicle ?? finite(analysis.bookValueUsed),
    bookSource: bookFromVehicle != null ? text(vehicle.bookSource) : null,
    readiness: finite(analysis.readiness),
    appliedRules: (match?.appliedRules || [])
      .map((rule: any) => ({
        id: rule?.id ? String(rule.id) : rule?._id ? String(rule._id) : '',
        version: finite(rule?.version),
      }))
      .filter((rule: AppliedRuleRef) => rule.id),
  };
  return freezeDeep(prediction);
}

export function appendOutcomeVersion<T>(versions: readonly T[], next: T): T[] {
  return freezeDeep([...versions.map((version) => ({ ...(version as object) })), { ...(next as object) }]) as T[];
}

function emptyRates() {
  return { hits: 0, partials: 0, misses: 0, walked: 0, scored: 0, hitRate: null as number | null, partialRate: null as number | null, missRate: null as number | null };
}

function fillRates(bucket: { hits: number; partials: number; misses: number; walked: number }) {
  const scored = bucket.hits + bucket.partials + bucket.misses;
  return {
    ...bucket,
    scored,
    hitRate: scored ? round4(bucket.hits / scored) : null,
    partialRate: scored ? round4(bucket.partials / scored) : null,
    missRate: scored ? round4(bucket.misses / scored) : null,
  };
}

function bump(bucket: { hits: number; partials: number; misses: number; walked: number }, classification: Classification | null) {
  if (classification === 'hit') bucket.hits += 1;
  else if (classification === 'partial') bucket.partials += 1;
  else if (classification === 'miss') bucket.misses += 1;
  else if (classification === 'walked') bucket.walked += 1;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return round2(sorted[mid]);
  return round2((sorted[mid - 1] + sorted[mid]) / 2);
}

export interface AccuracyQuery {
  from?: Date | null;
  to?: Date | null;
  lenderId?: string | null;
}

export function aggregateAccuracy(rows: AccuracyRow[], query: AccuracyQuery = {}) {
  const from = query.from ?? null;
  const to = query.to ?? null;
  const lenderId = query.lenderId || null;
  const selected = rows.filter((row) => {
    const at = new Date(row.outcome.recordedAt).getTime();
    if (from && at < from.getTime()) return false;
    if (to && at > to.getTime()) return false;
    if (lenderId && row.prediction?.lender.id !== lenderId) return false;
    return true;
  });

  const totals = { outcomes: selected.length, ...emptyRates(), unscored: 0 };
  const lenders = new Map<string, { lenderId: string | null; lenderName: string | null; hits: number; partials: number; misses: number; walked: number }>();
  const rules = new Map<string, { ruleId: string; version: number | null; hits: number; partials: number; misses: number; walked: number }>();
  const fms = new Map<string, { fmId: string | null; fmName: string | null; hits: number; partials: number; misses: number; walked: number }>();
  const approvers = new Map<string, { type: ApproverType; userId: string | null; userName: string | null; hits: number; partials: number; misses: number; walked: number }>();
  const gaps: number[] = [];
  const missReasons = new Map<string, number>();
  const misses: { at: number; item: Record<string, unknown> }[] = [];

  for (const row of selected) {
    const classification = classifyOutcome(row.prediction, row.outcome);
    if (classification == null) {
      totals.unscored += 1;
      continue;
    }
    bump(totals, classification);
    const lenderKey = row.prediction?.lender.id || row.prediction?.lender.name || 'none';
    const lender = lenders.get(lenderKey) || {
      lenderId: row.prediction?.lender.id ?? null,
      lenderName: row.prediction?.lender.name ?? null,
      hits: 0,
      partials: 0,
      misses: 0,
      walked: 0,
    };
    bump(lender, classification);
    lenders.set(lenderKey, lender);

    for (const rule of row.prediction?.appliedRules || []) {
      const key = `${rule.id}@${rule.version ?? ''}`;
      const bucket = rules.get(key) || { ruleId: rule.id, version: rule.version, hits: 0, partials: 0, misses: 0, walked: 0 };
      bump(bucket, classification);
      rules.set(key, bucket);
    }

    const fm = row.outcome.financeManager;
    const fmKey = fm?.id || '';
    const fmBucket = fms.get(fmKey) || { fmId: fm?.id ?? null, fmName: fm?.name ?? null, hits: 0, partials: 0, misses: 0, walked: 0 };
    bump(fmBucket, classification);
    fms.set(fmKey, fmBucket);

    const approver = row.prediction?.approverType || 'auto';
    const user = row.prediction?.predictedBy && row.prediction.predictedBy !== 'auto' ? row.prediction.predictedBy : null;
    const approverKey = `${approver}:${user?.id || ''}`;
    const approverBucket = approvers.get(approverKey) || {
      type: approver,
      userId: user?.id ?? null,
      userName: user?.name ?? null,
      hits: 0,
      partials: 0,
      misses: 0,
      walked: 0,
    };
    bump(approverBucket, classification);
    approvers.set(approverKey, approverBucket);

    if (classification !== 'walked') {
      const gap = dollarDelta(row.prediction, row.outcome);
      if (gap != null && row.prediction?.payment != null && row.outcome.payment != null) gaps.push(gap);
    }
    if (classification === 'miss' && row.outcome.reasonCode) missReasons.set(row.outcome.reasonCode, (missReasons.get(row.outcome.reasonCode) || 0) + 1);
    if (classification === 'miss') {
      const diff = outcomeDiff(row.prediction, row.outcome);
      misses.push({
        at: new Date(row.outcome.recordedAt).getTime(),
        item: {
          dealId: row.dealId,
          dealNumber: row.dealNumber,
          href: `/api/crm/deal-desk/deals/${row.dealId}`,
          lenderId: row.prediction?.lender.id ?? null,
          lenderName: row.prediction?.lender.name ?? null,
          reasonCode: row.outcome.reasonCode,
          reason: row.outcome.reason,
          paymentGap: diff.paymentGap,
          predictedAt: row.prediction?.predictedAt ?? null,
          recordedAt: row.outcome.recordedAt,
        },
      });
    }
  }

  const rated = fillRates(totals);
  const byCount = (a: { scored: number; hits: number }, b: { scored: number; hits: number }) => b.scored - a.scored || b.hits - a.hits;
  return {
    from: from ? from.toISOString() : null,
    to: to ? to.toISOString() : null,
    lenderId,
    totals: { outcomes: totals.outcomes, scored: rated.scored, hits: rated.hits, partials: rated.partials, misses: rated.misses, walked: rated.walked, unscored: totals.unscored },
    hitRate: rated.hitRate,
    partialRate: rated.partialRate,
    missRate: rated.missRate,
    walkedCount: rated.walked,
    byLender: [...lenders.values()].map(fillRates).sort(byCount),
    byRule: [...rules.values()].map(fillRates).sort(byCount),
    byFm: [...fms.values()].map(fillRates).sort(byCount),
    byApprover: [...approvers.values()].map(fillRates).sort(byCount),
    paymentGap: {
      average: gaps.length ? round2(gaps.reduce((sum, n) => sum + n, 0) / gaps.length) : null,
      median: median(gaps),
      count: gaps.length,
    },
    topMissReasons: [...missReasons.entries()]
      .map(([reasonCode, count]) => ({ reasonCode, count }))
      .sort((a, b) => b.count - a.count || a.reasonCode.localeCompare(b.reasonCode))
      .slice(0, TOP_MISS_REASONS),
    recentMisses: misses
      .sort((a, b) => b.at - a.at)
      .slice(0, RECENT_MISSES_LIMIT)
      .map((entry) => entry.item),
  };
}

function emptyTrack(bucket: string): TrackRecord {
  return { approvedAsIs: 0, total: 0, partial: 0, miss: 0, avgDeltaDollars: null, bucket, sampleSize: 0 };
}

export function buildTrackIndex(rows: AccuracyRow[]): Map<string, TrackRecord & { lenderId: string | null; lenderName: string | null }> {
  const groups = new Map<string, { lenderId: string | null; lenderName: string | null; bucket: string; approvedAsIs: number; partial: number; miss: number; walked: number; deltas: number[] }>();
  for (const row of rows) {
    if (!row.prediction?.lender || (!row.prediction.lender.id && !row.prediction.lender.name)) continue;
    if (row.outcome.result !== 'approved_as_is' && row.outcome.result !== 'countered' && row.outcome.result !== 'declined' && row.outcome.result !== 'customer_walked') continue;
    const bucket = similarityBucket(row.prediction.appliedRules.map((rule) => rule.id), row.prediction.ltv);
    const lenderId = row.prediction.lender.id;
    const key = `${lenderId || row.prediction.lender.name}|${bucket.key}`;
    const group = groups.get(key) || {
      lenderId,
      lenderName: row.prediction.lender.name,
      bucket: bucket.label,
      approvedAsIs: 0,
      partial: 0,
      miss: 0,
      walked: 0,
      deltas: [],
    };
    if (row.outcome.result === 'approved_as_is') group.approvedAsIs += 1;
    else if (row.outcome.result === 'countered') group.partial += 1;
    else if (row.outcome.result === 'declined') group.miss += 1;
    else group.walked += 1;
    if (row.outcome.result !== 'customer_walked') {
      const delta = dollarDelta(row.prediction, row.outcome);
      if (delta != null) group.deltas.push(delta);
    }
    groups.set(key, group);
  }
  const index = new Map<string, TrackRecord & { lenderId: string | null; lenderName: string | null }>();
  for (const [key, group] of groups) {
    const sampleSize = group.approvedAsIs + group.partial + group.miss;
    index.set(key, {
      lenderId: group.lenderId,
      lenderName: group.lenderName,
      approvedAsIs: group.approvedAsIs,
      partial: group.partial,
      miss: group.miss,
      total: sampleSize + group.walked,
      sampleSize,
      avgDeltaDollars: group.deltas.length ? round2(group.deltas.reduce((sum, n) => sum + n, 0) / group.deltas.length) : null,
      bucket: group.bucket,
    });
  }
  return index;
}

export function trackRecordForMatch(match: RankableMatch, index: Map<string, TrackRecord>, ltv: number | null | undefined): TrackRecord {
  const ids = (match.appliedRules || []).map((rule) => (rule?.id ? String(rule.id) : ''));
  const bucket = similarityBucket(ids, ltv);
  const lenderId = match.lenderId ? String(match.lenderId) : '';
  const found = index.get(`${lenderId}|${bucket.key}`) || (match.name ? index.get(`${match.name}|${bucket.key}`) : undefined);
  if (!found) return emptyTrack(bucket.label);
  return {
    approvedAsIs: found.approvedAsIs,
    total: found.total,
    partial: found.partial,
    miss: found.miss,
    avgDeltaDollars: found.avgDeltaDollars,
    bucket: found.bucket,
    sampleSize: found.sampleSize,
  };
}

/** -MAX..+MAX. Below the sample floor the nudge is zero, so ranking is unchanged. */
export function trackRecordNudge(record: TrackRecord | null | undefined): number {
  if (!record || record.sampleSize < TRACK_RECORD_MIN_SAMPLE) return 0;
  const scored = record.approvedAsIs + record.partial + record.miss;
  if (scored < TRACK_RECORD_MIN_SAMPLE) return 0;
  const hitRate = record.approvedAsIs / scored;
  const raw = Math.round((hitRate - 0.5) * 2 * TRACK_RECORD_MAX_NUDGE);
  return Math.max(-TRACK_RECORD_MAX_NUDGE, Math.min(TRACK_RECORD_MAX_NUDGE, raw));
}

export function effectiveRate(match: RankableMatch): number {
  const rate = match.rate ?? 99;
  const nudge = trackRecordNudge(match.trackRecord);
  return rate - (nudge / TRACK_RECORD_MAX_NUDGE) * TRACK_RECORD_RATE_NUDGE;
}

/**
 * Same order as the Deal Builder (fit, estimate-only, eligibility adjustment,
 * rate, score) with the track-record nudge folded into rate by at most
 * TRACK_RECORD_RATE_NUDGE. A fail stays a fail.
 */
export function compareRanked(a: RankableMatch, b: RankableMatch): number {
  const left = a as RankableMatch & RankingMatch;
  const right = b as RankableMatch & RankingMatch;
  if (dealBuilderRankingV2Enabled() && left.rankingVersion === 2 && right.rankingVersion === 2) {
    return compareRankingV2(left, right);
  }
  if ((a.fit === 'fail') !== (b.fit === 'fail')) return a.fit === 'fail' ? 1 : -1;
  if (!!a.estimateOnly !== !!b.estimateOnly) return a.estimateOnly ? 1 : -1;
  const adjustment = (b.eligibility?.rankingAdjustment || 0) - (a.eligibility?.rankingAdjustment || 0);
  if (adjustment) return adjustment;
  const rate = effectiveRate(a) - effectiveRate(b);
  if (rate) return rate;
  const nudge = trackRecordNudge(b.trackRecord) - trackRecordNudge(a.trackRecord);
  if (nudge) return nudge;
  return (b.score || 0) - (a.score || 0);
}

export function applyTrackRecords<T extends RankableMatch>(matches: T[], index: Map<string, TrackRecord>, ltv: number | null | undefined, rank = true): T[] {
  const next = matches.map((match) => {
    const copy = { ...match, trackRecord: trackRecordForMatch(match, index, ltv) };
    return copy;
  });
  if (!rank) return refreshRankingExplain(next);
  return refreshRankingExplain(next.sort(compareRanked));
}

export function decorateMatchesIfEnabled<T extends RankableMatch>(matches: T[], index: Map<string, TrackRecord>, ltv: number | null | undefined, enabled = approvalTrackingEnabled(), rank = true): T[] {
  if (!enabled) return matches;
  return applyTrackRecords(matches, index, ltv, rank);
}

function denverOffsetMinutes(instant: Date): number {
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone: DENVER_TIMEZONE, timeZoneName: 'shortOffset', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(instant)
      .find((part) => part.type === 'timeZoneName')?.value || '';
  const match = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!match) return -7 * 60;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3] || 0));
}

function denverCalendar(instant: Date) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: DENVER_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')),
  };
}

function shiftCalendar(year: number, month: number, day: number, days: number) {
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() };
}

function denverLocalToUtc(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number): Date {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const adjusted = asUtc - denverOffsetMinutes(new Date(asUtc)) * 60_000;
  return new Date(asUtc - denverOffsetMinutes(new Date(adjusted)) * 60_000);
}

/** Monday 00:00 through Sunday 23:59:59.999 in America/Denver. */
export function denverWeekRange(now = new Date()): { from: Date; to: Date } {
  const cal = denverCalendar(now);
  const back = cal.weekday === 0 ? 6 : cal.weekday - 1;
  const monday = shiftCalendar(cal.year, cal.month, cal.day, -back);
  const sunday = shiftCalendar(monday.year, monday.month, monday.day, 6);
  return {
    from: denverLocalToUtc(monday.year, monday.month, monday.day, 0, 0, 0, 0),
    to: denverLocalToUtc(sunday.year, sunday.month, sunday.day, 23, 59, 59, 999),
  };
}

export function weekSummary(rows: AccuracyRow[], now = new Date()) {
  const range = denverWeekRange(now);
  const report = aggregateAccuracy(rows, range);
  return {
    range: 'week' as const,
    timezone: DENVER_TIMEZONE,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    hits: report.totals.hits,
    partials: report.totals.partials,
    misses: report.totals.misses,
    walked: report.totals.walked,
    scored: report.totals.scored,
    hitRate: report.hitRate,
    partialRate: report.partialRate,
    missRate: report.missRate,
  };
}

export function ruleBody(rule: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!rule) return out;
  for (const key of RULE_BODY_KEYS) if (rule[key] !== undefined) out[key] = rule[key];
  return out;
}

export function flagRuleForOutcome(
  rule: Record<string, any>,
  input: { ruleIds: string[]; dealId: string; dealNumber: number; result: OutcomeResult; reasonCode?: string | null; reason?: string | null; now?: Date },
): { rule: Record<string, any>; changed: boolean } {
  const id = String(rule._id || rule.id || '');
  if (!input.ruleIds.includes(id)) return { rule, changed: false };
  if (input.result !== 'declined' && input.result !== 'countered') return { rule, changed: false };
  if (rule.needsReview === true && String(rule.reviewDealId || '') === input.dealId) return { rule, changed: false };
  const now = input.now || new Date();
  const reviewReason = `Deal #${input.dealNumber} ${input.result === 'declined' ? 'missed' : 'was countered'}${input.reasonCode ? ` (${input.reasonCode})` : ''}${input.reason ? `: ${input.reason}` : ''}`;
  const next = {
    ...rule,
    needsReview: true,
    reviewReason,
    reviewDealId: input.dealId,
    history: [
      ...(rule.history || []),
      {
        at: now,
        actorId: null,
        actorName: 'Deal Desk',
        action: 'needs_review',
        reason: reviewReason,
        before: { needsReview: rule.needsReview === true, reviewReason: rule.reviewReason ?? null, reviewDealId: rule.reviewDealId ?? null },
        after: { needsReview: true, reviewReason, reviewDealId: input.dealId },
      },
    ],
  };
  return { rule: next, changed: true };
}

export function clearRuleReview(rule: Record<string, any>, actor: { id?: string | null; name?: string | null } | null, reason?: string | null, now = new Date()): { rule: Record<string, any>; changed: boolean } {
  if (rule.needsReview !== true) return { rule, changed: false };
  const note = reason && reason.trim() ? reason.trim() : 'Review cleared';
  return {
    changed: true,
    rule: {
      ...rule,
      needsReview: false,
      reviewReason: null,
      reviewDealId: null,
      history: [
        ...(rule.history || []),
        {
          at: now,
          actorId: actor?.id ?? null,
          actorName: actor?.name ?? null,
          action: 'review_cleared',
          reason: note,
          before: { needsReview: true, reviewReason: rule.reviewReason ?? null, reviewDealId: rule.reviewDealId ?? null },
          after: { needsReview: false },
        },
      ],
    },
  };
}

/** Verify keeps its own history. This only clears the accuracy flag, and only while tracking is on. */
export function reviewedRuleAfterVerify(rule: Record<string, any>, actor: { id?: string | null; name?: string | null } | null, reason?: string | null, now = new Date()): Record<string, any> {
  if (!approvalTrackingEnabled()) return rule;
  return clearRuleReview(rule, actor, reason || 'Verified', now).rule;
}

export function lenderRuleListFields(rule: any): Record<string, unknown> {
  if (!approvalTrackingEnabled()) return {};
  return {
    needsReview: rule?.needsReview === true,
    ...(rule?.reviewReason ? { reviewReason: rule.reviewReason } : {}),
    ...(rule?.reviewDealId ? { reviewDealId: String(rule.reviewDealId) } : {}),
  };
}

export function outcomeSummary(prediction: PredictionSnapshot | null, outcome: OutcomeSnapshot | null) {
  if (!outcome) return null;
  const diff = outcomeDiff(prediction, outcome);
  return {
    result: outcome.result,
    classification: classifyOutcome(prediction, outcome),
    lenderMatched: diff.lenderMatched,
    paymentGap: diff.paymentGap,
    rateGap: diff.rateGap,
    reasonCode: outcome.reasonCode,
    source: outcome.source,
    recordedAt: outcome.recordedAt,
    predictionId: outcome.predictionId,
  };
}
