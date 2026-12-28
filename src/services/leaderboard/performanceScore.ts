import { leadSoldCreditShares } from '../../utils/soldCredit';
import {
  BiggestClimber,
  FinanceScoringWeights,
  LeaderboardBreakdownItem,
  LeaderboardRepRow,
  PerformanceLane,
  PerformanceLeaderboardResponse,
  SalesScoringWeights,
  ScoreBreakdownResult,
  TrackingStatus,
} from './performanceTypes';

export const ONLINE_STORE = { code: 'online', label: 'Online' };
export const ALL_STORES = { code: 'all', label: 'All Stores' };
export const UNASSIGNED_STORE = { code: 'unassigned', label: 'Unassigned' };
export const FI_STAGES = ['ready_for_fi', 'offered', 'working', 'in_fi', 'signed', 'funded'] as const;
export const FI_CLOSED_STAGES = ['signed', 'funded'] as const;
export const FAST_TURN_MINUTES = 120;
export const SPEED_TO_LEAD_MINUTES = 10;

// SalesAndFinance is the in-person sales floor (Orem / Lehi). OnlineTeam is
// the Online Sales roster. Only a dedicated Finance/Funding department, a
// Finance title, Deal Desk FM assignment, or period F&I deals put someone
// on the F&I roster.
const FINANCE_DEPARTMENTS = new Set(['fundingteam', 'finance', 'fi', 'f&i']);
const ONLINE_DEPARTMENTS = new Set(['onlineteam']);
const IN_PERSON_SALES_DEPARTMENTS = new Set(['salesandfinance']);

function departmentKey(department: unknown): string {
  return String(department || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

export interface SoldLeadCreditInput {
  assignedTo?: unknown;
  splitRep?: { userId?: unknown } | null;
  soldCredit?: { sellerId?: unknown; partnerId?: unknown } | null;
  onlineRep?: unknown;
}

export interface EligibilityPerson {
  personKey: string;
  assistant: boolean;
  bot: boolean;
  system: boolean;
  active: boolean;
  offboarded: boolean;
  suspendedByOffboard: boolean;
  department: string | null;
  scheduledShiftDays: number | null;
  roleHasScheduleData: boolean;
}

export interface ReviewScoreInput {
  rating: number;
  named: boolean;
}

export interface SalesScoreInput {
  inStoreCredits: number[];
  onlineApptSet: number;
  onlineApptSold: number;
  speedToLeadUnder10Min: number;
  apptShow: number;
  doubleConfirmAppt: number;
  agedUnit60To89: number;
  agedUnit90Plus: number;
  reviews: ReviewScoreInput[];
  hustleByDay: Record<string, { calls: number; texts: number; conversions: number }>;
  carUnwinds: number;
  unworkedLeads: number;
  tracking: Partial<Record<string, TrackingStatus>>;
}

export interface FinanceDealScoreInput {
  closed: boolean;
  purchaseType: 'cash' | 'finance' | 'purchase_contract' | null;
  backendProducts: number | null;
  outOfState: boolean;
  readyForFiAt: Date | null;
  signedAt: Date | null;
  unwound: boolean;
}

export interface FinanceScoreInput {
  deals: FinanceDealScoreInput[];
  fiDealsTouched: number;
  reviews: ReviewScoreInput[];
  hireAndRetain: number;
  tracking: Partial<Record<string, TrackingStatus>>;
}

export function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

export function moneyOrNull(values: Array<number | null | undefined>): number | null {
  const present = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (!present.length) return null;
  return roundScore(present.reduce((sum, value) => sum + value, 0));
}

export function avgOrNull(total: number | null, count: number): number | null {
  if (total == null || count <= 0) return null;
  return roundScore(total / count);
}

export function soldCreditSharesForLead(lead: SoldLeadCreditInput): Array<{ userId: string; credit: number }> {
  return leadSoldCreditShares(lead);
}

export function isOnlineDepartment(department: unknown): boolean {
  return ONLINE_DEPARTMENTS.has(departmentKey(department));
}

export function isInPersonSalesDepartment(department: unknown): boolean {
  return IN_PERSON_SALES_DEPARTMENTS.has(departmentKey(department));
}

export function isSalesDepartment(department: unknown): boolean {
  return isInPersonSalesDepartment(department);
}

export function isFinanceDepartment(department: unknown): boolean {
  const value = String(department || '').trim().toLowerCase();
  if (!value) return false;
  if (FINANCE_DEPARTMENTS.has(value) || FINANCE_DEPARTMENTS.has(departmentKey(department))) return true;
  return /\b(finance|f\s*&\s*i|f and i|funding)\b/.test(value) && !/\bsales\b/.test(value);
}

export function isFinanceTitle(title: unknown): boolean {
  const value = String(title || '').trim().toLowerCase();
  if (!value) return false;
  return /\b(finance|f\s*&\s*i|f and i|funding)\b/.test(value);
}

export function isNonStaffOrTestAccount(person: {
  name?: unknown;
  email?: unknown;
  assistant?: boolean;
  bot?: boolean;
  system?: boolean;
}): boolean {
  if (person.assistant || person.bot || person.system) return true;
  const name = String(person.name || '').trim().toLowerCase();
  const email = String(person.email || '').trim().toLowerCase();
  if (/\b(customer\s+test|test\s+customer|test\s+user|test\s+account|demo\s+account|sample\s+user)\b/.test(name)) return true;
  if (/^(test|testing|demo|sample)(\s+account|\s+user)?$/.test(name)) return true;
  if (email && !email.endsWith('@example.test') && /(^|[.+_-])(test|demo)([.+_-]|@)/.test(email)) return true;
  return false;
}

export function isOnFinanceRoster(input: {
  department?: unknown;
  title?: unknown;
  assignedFinanceDeal?: boolean;
  listedFinanceManager?: boolean;
}): boolean {
  if (input.assignedFinanceDeal || input.listedFinanceManager) return true;
  return isFinanceDepartment(input.department) || isFinanceTitle(input.title);
}

export function isOnDepartmentRoster(input: {
  lane: PerformanceLane;
  name?: unknown;
  email?: unknown;
  department?: unknown;
  title?: unknown;
  assistant?: boolean;
  bot?: boolean;
  system?: boolean;
  hasLaneActivity?: boolean;
  listedForLane?: boolean;
}): boolean {
  if (isNonStaffOrTestAccount(input)) return false;
  if (input.lane === 'finance') {
    return isOnFinanceRoster({
      department: input.department,
      title: input.title,
      assignedFinanceDeal: input.hasLaneActivity,
      listedFinanceManager: input.listedForLane,
    });
  }
  // Sales and Online boards are department rosters only. Period deals,
  // calls, texts, or other attributed activity never admit a non-salesperson.
  if (isFinanceDepartment(input.department) || isFinanceTitle(input.title)) return false;
  if (input.lane === 'online') return isOnlineDepartment(input.department);
  return isInPersonSalesDepartment(input.department);
}

export function defaultLaneFromProfile(input: { department?: unknown; title?: unknown } | null | undefined): PerformanceLane {
  try {
    if (isFinanceTitle(input?.title)) return 'finance';
    const department = String(input?.department || '').trim().toLowerCase();
    if (!department) return 'sales';
    if (department === 'fundingteam' || department === 'finance' || department === 'fi' || department === 'f&i') return 'finance';
    if (/\b(finance|f\s*&\s*i|f and i|funding)\b/.test(department) && !/\bsales\b/.test(department)) return 'finance';
    if (isOnlineDepartment(input?.department)) return 'online';
    return 'sales';
  } catch {
    return 'sales';
  }
}

export function saleIsOnline(input: {
  onlineRep?: unknown;
  sellerDepartments?: Array<string | null | undefined>;
}): boolean {
  if (input.onlineRep) return true;
  return (input.sellerDepartments || []).some((department) => isOnlineDepartment(department));
}

export function lotStoreCodeForSale(input: { online: boolean; locationStoreCode: string | null }): string {
  if (input.online) return ONLINE_STORE.code;
  return input.locationStoreCode || UNASSIGNED_STORE.code;
}

export function minutesBetween(start: Date | null, end: Date | null): number | null {
  if (!start || !end) return null;
  const ms = end.getTime() - start.getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms / 60000;
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function reviewMentionsName(comment: unknown, name: string): boolean {
  const haystack = String(comment || '').toLowerCase();
  const parts = String(name || '').trim().toLowerCase().split(/\s+/).filter((part) => part.length >= 3);
  if (!haystack || !parts.length) return false;
  return parts.some((part) => haystack.includes(part));
}

export function agedUnitBucket(daysOnLot: number | null): '60to89' | '90plus' | null {
  if (daysOnLot == null || !Number.isFinite(daysOnLot)) return null;
  if (daysOnLot >= 90) return '90plus';
  if (daysOnLot >= 60) return '60to89';
  return null;
}

export function daysOnLotAt(input: { daysOnLot?: number | null; dateAdded?: Date | null; soldAt?: Date | null }): number | null {
  if (typeof input.daysOnLot === 'number' && Number.isFinite(input.daysOnLot) && input.daysOnLot > 0) {
    return input.daysOnLot;
  }
  if (input.dateAdded && input.soldAt) {
    const days = (input.soldAt.getTime() - input.dateAdded.getTime()) / 86400000;
    return Number.isFinite(days) && days >= 0 ? days : null;
  }
  return null;
}

function item(
  key: string,
  label: string,
  count: number,
  points: number,
  trackingStatus: TrackingStatus,
  detail?: string,
): LeaderboardBreakdownItem {
  return { key, label, count: roundScore(count), points: roundScore(points), trackingStatus, detail };
}

function statusOf(tracking: Partial<Record<string, TrackingStatus>>, key: string, fallback: TrackingStatus = 'live'): TrackingStatus {
  return tracking[key] || fallback;
}

export function hustlePoints(
  hustleByDay: SalesScoreInput['hustleByDay'],
  weights: Pick<SalesScoringWeights, 'dailyHustleCap' | 'hustleCall' | 'hustleText' | 'hustleConversion'>,
): { calls: number; texts: number; conversions: number; points: number; cappedDays: number } {
  let calls = 0;
  let texts = 0;
  let conversions = 0;
  let points = 0;
  let cappedDays = 0;
  for (const day of Object.values(hustleByDay)) {
    calls += day.calls;
    texts += day.texts;
    conversions += day.conversions;
    const raw = day.calls * weights.hustleCall + day.texts * weights.hustleText + day.conversions * weights.hustleConversion;
    const capped = Math.min(raw, weights.dailyHustleCap);
    if (raw > weights.dailyHustleCap) cappedDays += 1;
    points += capped;
  }
  return { calls, texts, conversions, points: roundScore(points), cappedDays };
}

export function scoreSalesRep(input: SalesScoreInput, weights: SalesScoringWeights): ScoreBreakdownResult {
  const inStoreCredit = input.inStoreCredits.reduce((sum, credit) => sum + credit, 0);
  const review5 = input.reviews.filter((review) => review.rating >= 5);
  const review5Named = review5.filter((review) => review.named);
  const review4 = input.reviews.filter((review) => review.rating >= 4 && review.rating < 5);
  const review1 = input.reviews.filter((review) => review.rating > 0 && review.rating <= 1);
  const review2 = input.reviews.filter((review) => review.rating > 1 && review.rating <= 2);
  const namedNeg = [...review1, ...review2].filter((review) => review.named);
  const hustle = hustlePoints(input.hustleByDay, weights);
  const breakdown: LeaderboardBreakdownItem[] = [
    item('inStoreRetailSale', 'In-store retail sale', inStoreCredit, inStoreCredit * weights.inStoreRetailSale, statusOf(input.tracking, 'inStoreRetailSale'), 'Split deals score half'),
    item('onlineApptSet', 'Online appointment set', input.onlineApptSet, input.onlineApptSet * weights.onlineApptSet, statusOf(input.tracking, 'onlineApptSet')),
    item('onlineApptSold', 'Online appointment sold', input.onlineApptSold, input.onlineApptSold * weights.onlineApptSold, statusOf(input.tracking, 'onlineApptSold')),
    item('speedToLeadUnder10Min', 'Speed to lead under 10 min', input.speedToLeadUnder10Min, input.speedToLeadUnder10Min * weights.speedToLeadUnder10Min, statusOf(input.tracking, 'speedToLeadUnder10Min')),
    item('apptShow', 'Appointment show', input.apptShow, input.apptShow * weights.apptShow, statusOf(input.tracking, 'apptShow')),
    item('doubleConfirmAppt', 'Double-confirm appointment', input.doubleConfirmAppt, input.doubleConfirmAppt * weights.doubleConfirmAppt, statusOf(input.tracking, 'doubleConfirmAppt')),
    item('agedUnit60To89', 'Aged unit 60-89 days', input.agedUnit60To89, input.agedUnit60To89 * weights.agedUnit60To89, statusOf(input.tracking, 'agedUnit60To89')),
    item('agedUnit90Plus', 'Aged unit 90+ days', input.agedUnit90Plus, input.agedUnit90Plus * weights.agedUnit90Plus, statusOf(input.tracking, 'agedUnit90Plus')),
    item('review5Star', '5-star review', review5.length, review5.length * weights.review5Star, statusOf(input.tracking, 'review5Star')),
    item('review5StarNamedBonus', '5-star named bonus', review5Named.length, review5Named.length * weights.review5StarNamedBonus, statusOf(input.tracking, 'review5StarNamedBonus')),
    item('review4Star', '4-star review', review4.length, review4.length * weights.review4Star, statusOf(input.tracking, 'review4Star')),
    item('dailyHustle', 'Daily hustle', hustle.calls + hustle.texts + hustle.conversions, hustle.points, statusOf(input.tracking, 'dailyHustle'), hustle.cappedDays ? `Daily cap applied on ${hustle.cappedDays} day(s)` : `Cap ${weights.dailyHustleCap} per day`),
    item('carUnwind', 'Car unwind', input.carUnwinds, input.carUnwinds * weights.carUnwind, statusOf(input.tracking, 'carUnwind')),
    item('negativeReview1Star', '1-star review', review1.length, review1.length * weights.negativeReview1Star, statusOf(input.tracking, 'negativeReview1Star')),
    item('negativeReview2Star', '2-star review', review2.length, review2.length * weights.negativeReview2Star, statusOf(input.tracking, 'negativeReview2Star')),
    item('negativeReviewNamedExtra', 'Named negative review extra', namedNeg.length, namedNeg.length * weights.negativeReviewNamedExtra, statusOf(input.tracking, 'negativeReviewNamedExtra')),
    item('unworkedLeadPenalty', 'Unworked lead penalty', input.unworkedLeads, input.unworkedLeads * weights.unworkedLeadPenalty, statusOf(input.tracking, 'unworkedLeadPenalty')),
  ];
  return { score: roundScore(breakdown.reduce((sum, row) => sum + row.points, 0)), breakdown };
}

export function scoreFinanceRep(
  input: FinanceScoreInput,
  weights: FinanceScoringWeights,
  penaltiesPaused: boolean,
): ScoreBreakdownResult {
  const closed = input.deals.filter((deal) => deal.closed);
  const financed = closed.filter((deal) => deal.purchaseType === 'finance');
  const cash = closed.filter((deal) => deal.purchaseType === 'cash');
  const cashBackend = cash.filter((deal) => (deal.backendProducts || 0) > 0);
  const outOfState = financed.filter((deal) => deal.outOfState);
  const backendTotal = closed.reduce((sum, deal) => sum + Math.max(0, deal.backendProducts || 0), 0);
  const avgBackend = closed.length ? backendTotal / closed.length : 0;
  const closeRatePct = input.fiDealsTouched > 0 ? (closed.length / input.fiDealsTouched) * 100 : 0;
  const closeRatePoints = Math.min(weights.dealDeskCloseRateCap, closeRatePct * weights.dealDeskCloseRatePerPct);
  const turns = closed
    .map((deal) => minutesBetween(deal.readyForFiAt, deal.signedAt))
    .filter((value): value is number => value != null);
  const medianTurn = median(turns);
  const fastTurn = medianTurn != null && medianTurn <= FAST_TURN_MINUTES ? 1 : 0;
  const unwinds = input.deals.filter((deal) => deal.unwound).length;
  const review1 = input.reviews.filter((review) => review.rating > 0 && review.rating <= 1);
  const review2 = input.reviews.filter((review) => review.rating > 1 && review.rating <= 2);
  const namedNeg = [...review1, ...review2].filter((review) => review.named);
  const pausedStatus: TrackingStatus = penaltiesPaused ? 'paused' : 'unavailable';
  const breakdown: LeaderboardBreakdownItem[] = [
    item('retailDealClosed', 'Retail deal closed', closed.length, closed.length * weights.retailDealClosed, statusOf(input.tracking, 'retailDealClosed')),
    item('financedThroughUs', 'Financed through us', financed.length, financed.length * weights.financedThroughUs, statusOf(input.tracking, 'financedThroughUs')),
    item('cashDeal', 'Cash deal', cash.length, cash.length * weights.cashDeal, statusOf(input.tracking, 'cashDeal')),
    item('cashPlusBackendBonus', 'Cash + backend bonus', cashBackend.length, cashBackend.length * weights.cashPlusBackendBonus, statusOf(input.tracking, 'cashPlusBackendBonus')),
    item('outOfStateFinancedBonus', 'Out-of-state financed', outOfState.length, outOfState.length * weights.outOfStateFinancedBonus, statusOf(input.tracking, 'outOfStateFinancedBonus')),
    item('backendNetPer1000', 'Backend per $1,000', roundScore(backendTotal), (backendTotal / 1000) * weights.backendNetPer1000, statusOf(input.tracking, 'backendNetPer1000')),
    item('avgBackendPer100Pvr', 'Average backend PVR', roundScore(avgBackend), (avgBackend / 100) * weights.avgBackendPer100Pvr, statusOf(input.tracking, 'avgBackendPer100Pvr')),
    item('dealDeskCloseRatePerPct', 'Deal Desk close rate', roundScore(closeRatePct), closeRatePoints, statusOf(input.tracking, 'dealDeskCloseRatePerPct'), `Cap ${weights.dealDeskCloseRateCap}`),
    item('fastDeskTurnaround', 'Fast desk turnaround', fastTurn, fastTurn * weights.fastDeskTurnaround, turns.length ? 'live' : 'unavailable', medianTurn == null ? 'Missing ready_for_fi or signed timestamps' : `Median ${Math.round(medianTurn)} min`),
    item('hireAndRetain60Days', 'Hire and retain 60+ days', input.hireAndRetain, input.hireAndRetain * weights.hireAndRetain60Days, 'manual', 'No hire/retain event is stored'),
    item('frontEndDiscount', 'Front-end discount', 0, 0, pausedStatus, penaltiesPaused ? 'Deal Desk Penalties: PAUSED while system is being upgraded.' : 'No reliable sold-discount amount is stored'),
    item('weOweWritten', 'We Owe written', 0, 0, 'unavailable', 'Deal Desk has no We Owe field'),
    item('carUnwind', 'Car unwind', unwinds, unwinds * weights.carUnwind, statusOf(input.tracking, 'carUnwind')),
    item('negativeReview1Star', '1-star review', review1.length, review1.length * weights.negativeReview1Star, statusOf(input.tracking, 'negativeReview1Star')),
    item('negativeReview2Star', '2-star review', review2.length, review2.length * weights.negativeReview2Star, statusOf(input.tracking, 'negativeReview2Star')),
    item('negativeReviewNamedExtra', 'Named negative review extra', namedNeg.length, namedNeg.length * weights.negativeReviewNamedExtra, statusOf(input.tracking, 'negativeReviewNamedExtra')),
  ];
  return { score: roundScore(breakdown.reduce((sum, row) => sum + row.points, 0)), breakdown };
}

export function isEligibleForBottom(person: EligibilityPerson): boolean {
  if (person.assistant || person.bot || person.system) return false;
  if (!person.active || person.offboarded || person.suspendedByOffboard) return false;
  if (person.scheduledShiftDays === 0 && person.roleHasScheduleData) return false;
  return true;
}

function moneyRankValue(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : -1;
}

export function compareSalesRank(a: LeaderboardRepRow, b: LeaderboardRepRow): number {
  return b.primaryMetric - a.primaryMetric
    || (b.revenue ?? -1) - (a.revenue ?? -1)
    || b.score - a.score
    || a.name.localeCompare(b.name);
}

// F&I Deals & PVR: deal count and PVR both feed total back-end gross
// (gross ≈ deals × PVR). Winners are decided by that gross, then PVR,
// then closed deals. Raw deal count alone cannot outrank higher gross/PVR.
export function compareFinanceDealsPvrRank(a: LeaderboardRepRow, b: LeaderboardRepRow): number {
  return moneyRankValue(b.backendTotal) - moneyRankValue(a.backendTotal)
    || moneyRankValue(b.avgBackendPerDeal) - moneyRankValue(a.avgBackendPerDeal)
    || b.primaryMetric - a.primaryMetric
    || b.score - a.score
    || a.name.localeCompare(b.name);
}

export function compareLaneDealsRank(lane: PerformanceLane, a: LeaderboardRepRow, b: LeaderboardRepRow): number {
  return lane === 'finance' ? compareFinanceDealsPvrRank(a, b) : compareSalesRank(a, b);
}

export function comparePerformanceRank(a: LeaderboardRepRow, b: LeaderboardRepRow): number {
  return b.score - a.score
    || b.primaryMetric - a.primaryMetric
    || a.name.localeCompare(b.name);
}

export function assignRanks(rows: LeaderboardRepRow[], lane: PerformanceLane = 'sales'): LeaderboardRepRow[] {
  const bySales = [...rows].sort((a, b) => compareLaneDealsRank(lane, a, b));
  const salesRank = new Map(bySales.map((row, index) => [row.personKey, index + 1]));
  const byScore = [...rows].sort(comparePerformanceRank);
  return byScore.map((row, index) => ({
    ...row,
    salesRank: salesRank.get(row.personKey) || index + 1,
    performanceRank: index + 1,
  }));
}

export function topRows(rows: LeaderboardRepRow[], compare: (a: LeaderboardRepRow, b: LeaderboardRepRow) => number, limit = 3): LeaderboardRepRow[] {
  return [...rows].sort(compare).slice(0, limit);
}

export function bottomRows(
  rows: LeaderboardRepRow[],
  eligibleKeys: Set<string>,
  compareDesc: (a: LeaderboardRepRow, b: LeaderboardRepRow) => number,
  limit = 3,
): LeaderboardRepRow[] {
  return [...rows]
    .filter((row) => eligibleKeys.has(row.personKey))
    .sort((a, b) => compareDesc(b, a) || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function markLagging(rows: LeaderboardRepRow[], laggingKeys: Set<string>): LeaderboardRepRow[] {
  return rows.map((row) => ({ ...row, isLagging: laggingKeys.has(row.personKey) }));
}

export function findBiggestClimber(current: LeaderboardRepRow[], previous: LeaderboardRepRow[]): BiggestClimber | null {
  if (!current.length || !previous.length) return null;
  const prev = new Map(previous.map((row) => [row.personKey, row]));
  let best: BiggestClimber | null = null;
  for (const row of current) {
    const before = prev.get(row.personKey);
    if (!before) continue;
    const rankDelta = before.performanceRank - row.performanceRank;
    const scoreDelta = roundScore(row.score - before.score);
    if (rankDelta <= 0 && scoreDelta <= 0) continue;
    const candidate: BiggestClimber = {
      personKey: row.personKey,
      name: row.name,
      previousRank: before.performanceRank,
      currentRank: row.performanceRank,
      rankDelta,
      previousScore: before.score,
      currentScore: row.score,
      scoreDelta,
    };
    if (!best || candidate.rankDelta > best.rankDelta || (candidate.rankDelta === best.rankDelta && candidate.scoreDelta > best.scoreDelta)) {
      best = candidate;
    }
  }
  return best;
}

export function redactPerformanceResponse(
  payload: PerformanceLeaderboardResponse,
  viewer: { canViewBottom: boolean; selfKey: string | null },
): PerformanceLeaderboardResponse {
  if (viewer.canViewBottom) return payload;
  const self = viewer.selfKey
    ? payload.rows.find((row) => row.personKey === viewer.selfKey) || payload.self
    : payload.self;
  return {
    ...payload,
    canViewBottom: false,
    salesBottom: [],
    performanceBottom: [],
    rows: [],
    self: self || null,
    biggestClimber: payload.biggestClimber,
  };
}

export function roleLabelFor(lane: PerformanceLane, department: string | null, online: boolean): 'Sales' | 'Online' | 'Finance' {
  if (lane === 'finance') return 'Finance';
  if (lane === 'online' || online || isOnlineDepartment(department)) return 'Online';
  return 'Sales';
}
