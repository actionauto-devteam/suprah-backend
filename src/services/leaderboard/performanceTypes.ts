export type PerformanceLane = 'sales' | 'online' | 'finance';
export type PreferredLane = 'auto' | 'sales' | 'online' | 'finance';

export type TrackingStatus = 'live' | 'manual' | 'paused' | 'unavailable';

export type PerformancePeriodKey =
  | 'today'
  | 'week_to_date'
  | 'month_to_date'
  | 'last_month'
  | 'last_7_days'
  | 'pay_period'
  | 'last_pay_period'
  | 'custom';

export interface SalesScoringWeights {
  inStoreRetailSale: number;
  onlineApptSet: number;
  onlineApptSold: number;
  speedToLeadUnder10Min: number;
  apptShow: number;
  doubleConfirmAppt: number;
  agedUnit60To89: number;
  agedUnit90Plus: number;
  review5Star: number;
  review5StarNamedBonus: number;
  review4Star: number;
  dailyHustleCap: number;
  hustleCall: number;
  hustleText: number;
  hustleConversion: number;
  carUnwind: number;
  negativeReview1Star: number;
  negativeReview2Star: number;
  negativeReviewNamedExtra: number;
  unworkedLeadPenalty: number;
}

export interface FinanceScoringWeights {
  retailDealClosed: number;
  financedThroughUs: number;
  cashDeal: number;
  cashPlusBackendBonus: number;
  outOfStateFinancedBonus: number;
  backendNetPer1000: number;
  avgBackendPer100Pvr: number;
  dealDeskCloseRatePerPct: number;
  dealDeskCloseRateCap: number;
  fastDeskTurnaround: number;
  hireAndRetain60Days: number;
  frontEndDiscount: number;
  weOweWritten: number;
  carUnwind: number;
  negativeReview1Star: number;
  negativeReview2Star: number;
  negativeReviewNamedExtra: number;
}

export interface ScoringWeights {
  sales: SalesScoringWeights;
  finance: FinanceScoringWeights;
  dealDeskPenaltiesPaused: boolean;
}

export interface RuleMetaItem {
  key: string;
  lane: PerformanceLane | 'shared';
  label: string;
  weight: number | boolean;
  trackingStatus: TrackingStatus;
  detail?: string;
}

export interface PerformancePeriodView {
  key: string;
  label: string;
  from: string;
  to: string;
  timezone: string;
}

export interface ResolvedPerformancePeriod extends PerformancePeriodView {
  start: Date;
  end: Date;
  days: number;
}

export interface LeaderboardBreakdownItem {
  key: string;
  label: string;
  count: number;
  points: number;
  trackingStatus: TrackingStatus;
  detail?: string;
}

export interface LeaderboardRepStore {
  code: string;
  label: string;
  units: number;
  revenue: number | null;
}

export interface LeaderboardRepRow {
  personKey: string;
  name: string;
  avatarUrl: string | null;
  roleLabel: 'Sales' | 'Online' | 'Finance';
  department: string | null;
  stores: LeaderboardRepStore[];
  primaryMetric: number;
  units: number;
  rawDeals: number;
  revenue: number | null;
  backendTotal: number | null;
  avgBackendPerDeal: number | null;
  contractedDeals?: number;
  backendProfit?: number | null;
  pvr?: number | null;
  missingBackendCount?: number;
  backendSource?: { dc: number; desk: number; missing: number };
  dcAftermarketRetail?: number | null;
  salesRank: number;
  performanceRank: number;
  score: number;
  isLagging: boolean;
  breakdown: LeaderboardBreakdownItem[];
}

export interface PerformanceStoreRow {
  code: string;
  label: string;
  units: number;
  dealCount: number;
  revenue: number | null;
  backendTotal: number | null;
  avgBackendPerDeal: number | null;
}

export interface BiggestClimber {
  personKey: string;
  name: string;
  previousRank: number;
  currentRank: number;
  rankDelta: number;
  previousScore: number;
  currentScore: number;
  scoreDelta: number;
}

export interface PerformanceLeaderboardResponse {
  lane: PerformanceLane;
  preferredLane: PreferredLane;
  defaultLane: PerformanceLane;
  period: PerformancePeriodView;
  standingsNote: string;
  storeFilter: string;
  stores: PerformanceStoreRow[];
  totals: {
    units: number;
    revenue: number | null;
    backendTotal: number | null;
    avgBackendPerDeal: number | null;
    contractedDeals?: number;
    backendProfit?: number | null;
    pvr?: number | null;
    missingBackendCount?: number;
    backendSource?: { dc: number; desk: number; missing: number };
    activeRepCount: number;
    dealDeskLinkedCount: number;
    dataNotes: string[];
  };
  weights: ScoringWeights;
  ruleMeta: RuleMetaItem[];
  dealDeskPenaltiesPaused: boolean;
  canViewBottom: boolean;
  canEditWeights: boolean;
  salesTop: LeaderboardRepRow[];
  salesBottom: LeaderboardRepRow[];
  performanceTop: LeaderboardRepRow[];
  performanceBottom: LeaderboardRepRow[];
  rows: LeaderboardRepRow[];
  self: LeaderboardRepRow | null;
  biggestClimber: BiggestClimber | null;
}

export interface ScoreBreakdownResult {
  score: number;
  breakdown: LeaderboardBreakdownItem[];
}
