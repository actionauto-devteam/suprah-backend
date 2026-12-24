import { ApiError } from '../../utils/ApiError';
import {
  FinanceScoringWeights,
  RuleMetaItem,
  SalesScoringWeights,
  ScoringWeights,
  TrackingStatus,
} from './performanceTypes';

export const STANDINGS_NOTE = 'Pay period resets 1st & 16th · Daily, Weekly & Monthly standings at 3 PM MT';

export const DEFAULT_SALES_WEIGHTS: SalesScoringWeights = {
  inStoreRetailSale: 15,
  onlineApptSet: 2,
  onlineApptSold: 13,
  speedToLeadUnder10Min: 3,
  apptShow: 2,
  doubleConfirmAppt: 2,
  agedUnit60To89: 3,
  agedUnit90Plus: 5,
  review5Star: 5,
  review5StarNamedBonus: 3,
  review4Star: 2,
  dailyHustleCap: 80,
  hustleCall: 1,
  hustleText: 1,
  hustleConversion: 1,
  carUnwind: -20,
  negativeReview1Star: -10,
  negativeReview2Star: -5,
  negativeReviewNamedExtra: -5,
  unworkedLeadPenalty: -15,
};

export const DEFAULT_FINANCE_WEIGHTS: FinanceScoringWeights = {
  retailDealClosed: 5,
  financedThroughUs: 4,
  cashDeal: 2,
  cashPlusBackendBonus: 5,
  outOfStateFinancedBonus: 5,
  backendNetPer1000: 3,
  avgBackendPer100Pvr: 1,
  dealDeskCloseRatePerPct: 1,
  dealDeskCloseRateCap: 30,
  fastDeskTurnaround: 10,
  hireAndRetain60Days: 10,
  frontEndDiscount: -2,
  weOweWritten: -2,
  carUnwind: -20,
  negativeReview1Star: -10,
  negativeReview2Star: -5,
  negativeReviewNamedExtra: -5,
};

export const DEFAULT_SCORING_WEIGHTS: ScoringWeights = {
  sales: { ...DEFAULT_SALES_WEIGHTS },
  finance: { ...DEFAULT_FINANCE_WEIGHTS },
  dealDeskPenaltiesPaused: true,
};

const SALES_POSITIVE: Array<keyof SalesScoringWeights> = [
  'inStoreRetailSale', 'onlineApptSet', 'onlineApptSold', 'speedToLeadUnder10Min', 'apptShow',
  'doubleConfirmAppt', 'agedUnit60To89', 'agedUnit90Plus', 'review5Star', 'review5StarNamedBonus',
  'review4Star', 'dailyHustleCap', 'hustleCall', 'hustleText', 'hustleConversion',
];
const SALES_NEGATIVE: Array<keyof SalesScoringWeights> = [
  'carUnwind', 'negativeReview1Star', 'negativeReview2Star', 'negativeReviewNamedExtra', 'unworkedLeadPenalty',
];
const FINANCE_POSITIVE: Array<keyof FinanceScoringWeights> = [
  'retailDealClosed', 'financedThroughUs', 'cashDeal', 'cashPlusBackendBonus', 'outOfStateFinancedBonus',
  'backendNetPer1000', 'avgBackendPer100Pvr', 'dealDeskCloseRatePerPct', 'dealDeskCloseRateCap',
  'fastDeskTurnaround', 'hireAndRetain60Days',
];
const FINANCE_NEGATIVE: Array<keyof FinanceScoringWeights> = [
  'frontEndDiscount', 'weOweWritten', 'carUnwind', 'negativeReview1Star', 'negativeReview2Star', 'negativeReviewNamedExtra',
];

const SALES_MAX: Record<keyof SalesScoringWeights, number> = {
  inStoreRetailSale: 100, onlineApptSet: 50, onlineApptSold: 100, speedToLeadUnder10Min: 50,
  apptShow: 50, doubleConfirmAppt: 50, agedUnit60To89: 50, agedUnit90Plus: 50, review5Star: 50,
  review5StarNamedBonus: 50, review4Star: 50, dailyHustleCap: 200, hustleCall: 20, hustleText: 20,
  hustleConversion: 20, carUnwind: 0, negativeReview1Star: 0, negativeReview2Star: 0,
  negativeReviewNamedExtra: 0, unworkedLeadPenalty: 0,
};
const SALES_MIN: Partial<Record<keyof SalesScoringWeights, number>> = {
  carUnwind: -100, negativeReview1Star: -100, negativeReview2Star: -100,
  negativeReviewNamedExtra: -100, unworkedLeadPenalty: -25,
};
const FINANCE_MAX: Record<keyof FinanceScoringWeights, number> = {
  retailDealClosed: 100, financedThroughUs: 100, cashDeal: 100, cashPlusBackendBonus: 100,
  outOfStateFinancedBonus: 100, backendNetPer1000: 50, avgBackendPer100Pvr: 50,
  dealDeskCloseRatePerPct: 10, dealDeskCloseRateCap: 100, fastDeskTurnaround: 100,
  hireAndRetain60Days: 100, frontEndDiscount: 0, weOweWritten: 0, carUnwind: 0,
  negativeReview1Star: 0, negativeReview2Star: 0, negativeReviewNamedExtra: 0,
};
const FINANCE_MIN: Partial<Record<keyof FinanceScoringWeights, number>> = {
  frontEndDiscount: -50, weOweWritten: -50, carUnwind: -100, negativeReview1Star: -100,
  negativeReview2Star: -100, negativeReviewNamedExtra: -100,
};

function parseFinite(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError(400, `${key} must be a finite number`);
  }
  return Math.round(value * 1000) / 1000;
}

function parseBounded(value: unknown, key: string, min: number, max: number): number {
  const parsed = parseFinite(value, key);
  if (parsed < min) throw new ApiError(400, `${key} cannot be less than ${min}`);
  if (parsed > max) throw new ApiError(400, `${key} cannot be greater than ${max}`);
  return parsed;
}

function mergeLane<T extends { [K in keyof T]: number }>(
  defaults: T,
  input: unknown,
  lane: string,
  positive: Array<keyof T>,
  negative: Array<keyof T>,
  maxMap: Record<keyof T, number>,
  minMap: Partial<Record<keyof T, number>>,
): T {
  if (input === undefined) return { ...defaults };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, `${lane} weights must be an object`);
  }
  const source = input as Record<string, unknown>;
  const next = { ...defaults };
  for (const extra of Object.keys(source)) {
    if (!(extra in defaults)) throw new ApiError(400, `Unknown ${lane} weight: ${extra}`);
  }
  for (const key of Object.keys(defaults) as Array<keyof T>) {
    if (source[key as string] === undefined) continue;
    const min = negative.includes(key) ? (minMap[key] ?? -100) : 0;
    const max = positive.includes(key) ? maxMap[key] : 0;
    next[key] = parseBounded(source[key as string], `${lane}.${String(key)}`, min, max) as T[keyof T];
  }
  const salesPenalty = (next as { unworkedLeadPenalty?: number }).unworkedLeadPenalty;
  if (lane === 'sales' && typeof salesPenalty === 'number' && salesPenalty < -25) {
    throw new ApiError(400, 'sales.unworkedLeadPenalty cannot be less than -25');
  }
  if (lane === 'sales' && typeof salesPenalty === 'number' && salesPenalty > -15 && salesPenalty !== 0) {
    throw new ApiError(400, 'sales.unworkedLeadPenalty must be 0 or between -15 and -25');
  }
  return next;
}

export function normalizeScoringWeights(input: unknown): ScoringWeights {
  if (input === undefined || input === null) {
    return {
      sales: { ...DEFAULT_SALES_WEIGHTS },
      finance: { ...DEFAULT_FINANCE_WEIGHTS },
      dealDeskPenaltiesPaused: true,
    };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, 'scoringWeights must be an object');
  }
  const source = input as Record<string, unknown>;
  for (const extra of Object.keys(source)) {
    if (!['sales', 'finance', 'dealDeskPenaltiesPaused'].includes(extra)) {
      throw new ApiError(400, `Unknown scoringWeights field: ${extra}`);
    }
  }
  let paused = true;
  if (source.dealDeskPenaltiesPaused !== undefined) {
    if (typeof source.dealDeskPenaltiesPaused !== 'boolean') {
      throw new ApiError(400, 'dealDeskPenaltiesPaused must be true or false');
    }
    paused = source.dealDeskPenaltiesPaused;
  }
  return {
    sales: mergeLane(DEFAULT_SALES_WEIGHTS, source.sales, 'sales', SALES_POSITIVE, SALES_NEGATIVE, SALES_MAX, SALES_MIN),
    finance: mergeLane(DEFAULT_FINANCE_WEIGHTS, source.finance, 'finance', FINANCE_POSITIVE, FINANCE_NEGATIVE, FINANCE_MAX, FINANCE_MIN),
    dealDeskPenaltiesPaused: paused,
  };
}

export function mergeStoredScoringWeights(stored: unknown): ScoringWeights {
  try {
    return normalizeScoringWeights(stored ?? {});
  } catch {
    return {
      sales: { ...DEFAULT_SALES_WEIGHTS },
      finance: { ...DEFAULT_FINANCE_WEIGHTS },
      dealDeskPenaltiesPaused: true,
    };
  }
}

const SALES_RULES: Array<{ key: keyof SalesScoringWeights; label: string; trackingStatus: TrackingStatus; detail?: string }> = [
  { key: 'inStoreRetailSale', label: 'In-store retail sale', trackingStatus: 'live' },
  { key: 'onlineApptSet', label: 'Online appointment set', trackingStatus: 'live' },
  { key: 'onlineApptSold', label: 'Online appointment sold', trackingStatus: 'live' },
  { key: 'speedToLeadUnder10Min', label: 'Speed to lead under 10 min', trackingStatus: 'live' },
  { key: 'apptShow', label: 'Appointment show', trackingStatus: 'live' },
  { key: 'doubleConfirmAppt', label: 'Double-confirm appointment', trackingStatus: 'live' },
  { key: 'agedUnit60To89', label: 'Aged unit 60-89 days', trackingStatus: 'live' },
  { key: 'agedUnit90Plus', label: 'Aged unit 90+ days', trackingStatus: 'live' },
  { key: 'review5Star', label: '5-star review', trackingStatus: 'live' },
  { key: 'review5StarNamedBonus', label: '5-star named bonus', trackingStatus: 'live' },
  { key: 'review4Star', label: '4-star review', trackingStatus: 'live' },
  { key: 'dailyHustleCap', label: 'Daily hustle cap', trackingStatus: 'live' },
  { key: 'hustleCall', label: 'Hustle call', trackingStatus: 'live' },
  { key: 'hustleText', label: 'Hustle text', trackingStatus: 'live' },
  { key: 'hustleConversion', label: 'Hustle conversion', trackingStatus: 'live' },
  { key: 'carUnwind', label: 'Car unwind', trackingStatus: 'live', detail: 'Counted when a sold-group lead later leaves the sold group' },
  { key: 'negativeReview1Star', label: '1-star review', trackingStatus: 'live' },
  { key: 'negativeReview2Star', label: '2-star review', trackingStatus: 'live' },
  { key: 'negativeReviewNamedExtra', label: 'Named negative review extra', trackingStatus: 'live' },
  { key: 'unworkedLeadPenalty', label: 'Unworked lead penalty', trackingStatus: 'live', detail: 'Applied only when assignment, age, and zero contact are all present' },
];

const FINANCE_RULES: Array<{ key: keyof FinanceScoringWeights; label: string; trackingStatus: TrackingStatus; detail?: string }> = [
  { key: 'retailDealClosed', label: 'Retail deal closed', trackingStatus: 'live' },
  { key: 'financedThroughUs', label: 'Financed through us', trackingStatus: 'live' },
  { key: 'cashDeal', label: 'Cash deal', trackingStatus: 'live' },
  { key: 'cashPlusBackendBonus', label: 'Cash + backend bonus', trackingStatus: 'live' },
  { key: 'outOfStateFinancedBonus', label: 'Out-of-state financed', trackingStatus: 'live' },
  { key: 'backendNetPer1000', label: 'Backend per $1,000', trackingStatus: 'live' },
  { key: 'avgBackendPer100Pvr', label: 'Average backend PVR', trackingStatus: 'live' },
  { key: 'dealDeskCloseRatePerPct', label: 'Deal Desk close rate', trackingStatus: 'live' },
  { key: 'dealDeskCloseRateCap', label: 'Deal Desk close rate cap', trackingStatus: 'live' },
  { key: 'fastDeskTurnaround', label: 'Fast desk turnaround', trackingStatus: 'live' },
  { key: 'hireAndRetain60Days', label: 'Hire and retain 60+ days', trackingStatus: 'manual', detail: 'No hire/retain event is stored; stays 0 unless a later manual adjustment is added' },
  { key: 'frontEndDiscount', label: 'Front-end discount', trackingStatus: 'paused' },
  { key: 'weOweWritten', label: 'We Owe written', trackingStatus: 'unavailable', detail: 'Deal Desk has no We Owe field' },
  { key: 'carUnwind', label: 'Car unwind', trackingStatus: 'live' },
  { key: 'negativeReview1Star', label: '1-star review', trackingStatus: 'live' },
  { key: 'negativeReview2Star', label: '2-star review', trackingStatus: 'live' },
  { key: 'negativeReviewNamedExtra', label: 'Named negative review extra', trackingStatus: 'live' },
];

export function buildRuleMeta(weights: ScoringWeights): RuleMetaItem[] {
  const sales = SALES_RULES.map((rule) => ({
    key: rule.key,
    lane: 'sales' as const,
    label: rule.label,
    weight: weights.sales[rule.key],
    trackingStatus: rule.trackingStatus,
    detail: rule.detail,
  }));
  const finance = FINANCE_RULES.map((rule) => ({
    key: rule.key,
    lane: 'finance' as const,
    label: rule.label,
    weight: weights.finance[rule.key],
    trackingStatus: (rule.key === 'frontEndDiscount' && weights.dealDeskPenaltiesPaused) ? 'paused' as const : rule.trackingStatus,
    detail: rule.key === 'frontEndDiscount' && weights.dealDeskPenaltiesPaused
      ? 'Deal Desk Penalties: PAUSED while system is being upgraded.'
      : rule.detail,
  }));
  return [
    ...sales,
    ...finance,
    {
      key: 'dealDeskPenaltiesPaused',
      lane: 'shared',
      label: 'Deal Desk penalties paused',
      weight: weights.dealDeskPenaltiesPaused,
      trackingStatus: weights.dealDeskPenaltiesPaused ? 'paused' : 'live',
      detail: 'Playbook default is paused while the Deal Desk is being upgraded.',
    },
  ];
}
