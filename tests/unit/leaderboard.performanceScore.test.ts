import { ApiError } from '../../src/utils/ApiError';
import { resolvePerformancePeriod } from '../../src/services/leaderboard/performancePeriod';
import {
  agedUnitBucket,
  assignRanks,
  bottomRows,
  compareFinanceDealsPvrRank,
  comparePerformanceRank,
  compareSalesRank,
  hustlePoints,
  isEligibleForBottom,
  lotStoreCodeForSale,
  defaultLaneFromProfile,
  isFinanceDepartment,
  isFinanceTitle,
  isNonStaffOrTestAccount,
  isOnDepartmentRoster,
  isOnFinanceRoster,
  redactPerformanceResponse,
  saleIsOnline,
  scoreFinanceRep,
  scoreSalesRep,
  soldCreditSharesForLead,
} from '../../src/services/leaderboard/performanceScore';
import {
  DEFAULT_FINANCE_WEIGHTS,
  DEFAULT_SALES_WEIGHTS,
  normalizeScoringWeights,
} from '../../src/services/leaderboard/performanceWeights';
import { LeaderboardRepRow, PerformanceLeaderboardResponse } from '../../src/services/leaderboard/performanceTypes';
import { parsePreferredLaneInput, resolveOpeningLane } from '../../src/services/leaderboard/performancePreference';
import mongoose from 'mongoose';

const seller = new mongoose.Types.ObjectId();
const partner = new mongoose.Types.ObjectId();

function emptySales(overrides: Partial<Parameters<typeof scoreSalesRep>[0]> = {}) {
  return {
    inStoreCredits: [],
    onlineApptSet: 0,
    onlineApptSold: 0,
    speedToLeadUnder10Min: 0,
    apptShow: 0,
    doubleConfirmAppt: 0,
    agedUnit60To89: 0,
    agedUnit90Plus: 0,
    reviews: [],
    hustleByDay: {},
    carUnwinds: 0,
    unworkedLeads: 0,
    tracking: {},
    ...overrides,
  };
}

function row(partial: Partial<LeaderboardRepRow> & { personKey: string; name: string }): LeaderboardRepRow {
  return {
    avatarUrl: null,
    roleLabel: 'Sales',
    department: 'SalesAndFinance',
    stores: [],
    primaryMetric: 0,
    units: 0,
    rawDeals: 0,
    revenue: null,
    backendTotal: null,
    avgBackendPerDeal: null,
    salesRank: 0,
    performanceRank: 0,
    score: 0,
    isLagging: false,
    breakdown: [],
    ...partial,
  };
}

describe('playbook sales scoring', () => {
  it('scores a solo in-store sale at 15 and a split at 7.5 each', () => {
    expect(soldCreditSharesForLead({ assignedTo: seller })).toEqual([{ userId: String(seller), credit: 1 }]);
    expect(soldCreditSharesForLead({ assignedTo: seller, splitRep: { userId: partner } })).toEqual([
      { userId: String(seller), credit: 0.5 },
      { userId: String(partner), credit: 0.5 },
    ]);
    expect(scoreSalesRep(emptySales({ inStoreCredits: [1] }), DEFAULT_SALES_WEIGHTS).score).toBe(15);
    expect(scoreSalesRep(emptySales({ inStoreCredits: [0.5] }), DEFAULT_SALES_WEIGHTS).score).toBe(7.5);
  });

  it('gives online setters +2 to set and +13 when that appointment sells', () => {
    const scored = scoreSalesRep(emptySales({ onlineApptSet: 1, onlineApptSold: 1 }), DEFAULT_SALES_WEIGHTS);
    expect(scored.score).toBe(15);
    expect(scored.breakdown.find((item) => item.key === 'onlineApptSet')?.points).toBe(2);
    expect(scored.breakdown.find((item) => item.key === 'onlineApptSold')?.points).toBe(13);
  });

  it('keeps online sales out of lot store totals', () => {
    expect(saleIsOnline({ onlineRep: seller })).toBe(true);
    expect(saleIsOnline({ sellerDepartments: ['OnlineTeam'] })).toBe(true);
    expect(lotStoreCodeForSale({ online: true, locationStoreCode: 'lehi' })).toBe('online');
    expect(lotStoreCodeForSale({ online: false, locationStoreCode: 'lehi' })).toBe('lehi');
    expect(lotStoreCodeForSale({ online: false, locationStoreCode: null })).toBe('unassigned');
  });

  it('caps daily hustle at 80 points per day', () => {
    const hustle = hustlePoints(
      { '2026-12-01': { calls: 0, texts: 200, conversions: 0 } },
      DEFAULT_SALES_WEIGHTS,
    );
    expect(hustle.points).toBe(80);
    const texter = scoreSalesRep(emptySales({ hustleByDay: { '2026-12-01': { calls: 0, texts: 200, conversions: 0 } } }), DEFAULT_SALES_WEIGHTS);
    expect(texter.score).toBe(80);
    const twoDayTexter = scoreSalesRep(emptySales({
      hustleByDay: {
        '2026-12-01': { calls: 0, texts: 200, conversions: 0 },
        '2026-12-02': { calls: 0, texts: 200, conversions: 0 },
      },
    }), DEFAULT_SALES_WEIGHTS);
    expect(twoDayTexter.score).toBe(160);
  });

  it('applies unwind and unworked penalties only from counted events', () => {
    const scored = scoreSalesRep(emptySales({ carUnwinds: 1, unworkedLeads: 1 }), DEFAULT_SALES_WEIGHTS);
    expect(scored.breakdown.find((item) => item.key === 'carUnwind')?.points).toBe(-20);
    expect(scored.breakdown.find((item) => item.key === 'unworkedLeadPenalty')?.points).toBe(-15);
  });

  it('buckets aged units from days on lot', () => {
    expect(agedUnitBucket(59)).toBeNull();
    expect(agedUnitBucket(60)).toBe('60to89');
    expect(agedUnitBucket(90)).toBe('90plus');
  });
});

describe('playbook finance scoring', () => {
  it('scores retail, finance, cash, cash+backend, and out-of-state financed deals', () => {
    const scored = scoreFinanceRep({
      deals: [
        { closed: true, purchaseType: 'finance', backendProducts: 2000, outOfState: true, readyForFiAt: new Date('2026-12-01T16:00:00Z'), signedAt: new Date('2026-12-01T17:00:00Z'), unwound: false },
        { closed: true, purchaseType: 'cash', backendProducts: 500, outOfState: false, readyForFiAt: new Date('2026-12-02T16:00:00Z'), signedAt: new Date('2026-12-02T17:30:00Z'), unwound: false },
      ],
      fiDealsTouched: 4,
      reviews: [],
      hireAndRetain: 0,
      tracking: {},
    }, DEFAULT_FINANCE_WEIGHTS, true);
    expect(scored.breakdown.find((item) => item.key === 'retailDealClosed')?.points).toBe(10);
    expect(scored.breakdown.find((item) => item.key === 'financedThroughUs')?.points).toBe(4);
    expect(scored.breakdown.find((item) => item.key === 'cashDeal')?.points).toBe(2);
    expect(scored.breakdown.find((item) => item.key === 'cashPlusBackendBonus')?.points).toBe(5);
    expect(scored.breakdown.find((item) => item.key === 'outOfStateFinancedBonus')?.points).toBe(5);
    expect(scored.breakdown.find((item) => item.key === 'backendNetPer1000')?.points).toBe(7.5);
    expect(scored.breakdown.find((item) => item.key === 'fastDeskTurnaround')?.points).toBe(10);
  });

  it('leaves fast turnaround at 0 when timestamps are missing', () => {
    const scored = scoreFinanceRep({
      deals: [{ closed: true, purchaseType: 'cash', backendProducts: 0, outOfState: false, readyForFiAt: null, signedAt: null, unwound: false }],
      fiDealsTouched: 1,
      reviews: [],
      hireAndRetain: 0,
      tracking: {},
    }, DEFAULT_FINANCE_WEIGHTS, true);
    const turn = scored.breakdown.find((item) => item.key === 'fastDeskTurnaround');
    expect(turn?.points).toBe(0);
    expect(turn?.trackingStatus).toBe('unavailable');
  });

  it('pauses Deal Desk penalties by default and still records unwind', () => {
    const scored = scoreFinanceRep({
      deals: [{ closed: false, purchaseType: 'finance', backendProducts: 0, outOfState: false, readyForFiAt: null, signedAt: null, unwound: true }],
      fiDealsTouched: 1,
      reviews: [{ rating: 1, named: true }],
      hireAndRetain: 0,
      tracking: {},
    }, DEFAULT_FINANCE_WEIGHTS, true);
    expect(scored.breakdown.find((item) => item.key === 'frontEndDiscount')?.trackingStatus).toBe('paused');
    expect(scored.breakdown.find((item) => item.key === 'frontEndDiscount')?.points).toBe(0);
    expect(scored.breakdown.find((item) => item.key === 'weOweWritten')?.trackingStatus).toBe('unavailable');
    expect(scored.breakdown.find((item) => item.key === 'carUnwind')?.points).toBe(-20);
    expect(scored.breakdown.find((item) => item.key === 'negativeReview1Star')?.points).toBe(-10);
    expect(scored.breakdown.find((item) => item.key === 'negativeReviewNamedExtra')?.points).toBe(-5);
  });

  it('caps Deal Desk close-rate points at 30', () => {
    const scored = scoreFinanceRep({
      deals: Array.from({ length: 10 }, () => ({
        closed: true, purchaseType: 'cash' as const, backendProducts: 0, outOfState: false, readyForFiAt: null, signedAt: null, unwound: false,
      })),
      fiDealsTouched: 10,
      reviews: [],
      hireAndRetain: 0,
      tracking: {},
    }, DEFAULT_FINANCE_WEIGHTS, true);
    expect(scored.breakdown.find((item) => item.key === 'dealDeskCloseRatePerPct')?.points).toBe(30);
  });
});

describe('eligibility, ranking, redaction, timezone, and weights', () => {
  it('excludes assistants, bots, system, inactive, offboarded, and zero-shift reps from bottom lists', () => {
    const base = {
      personKey: 'a', assistant: false, bot: false, system: false, active: true, offboarded: false,
      suspendedByOffboard: false, department: 'SalesAndFinance', scheduledShiftDays: 4, roleHasScheduleData: true,
    };
    expect(isEligibleForBottom(base)).toBe(true);
    expect(isEligibleForBottom({ ...base, assistant: true })).toBe(false);
    expect(isEligibleForBottom({ ...base, bot: true })).toBe(false);
    expect(isEligibleForBottom({ ...base, system: true })).toBe(false);
    expect(isEligibleForBottom({ ...base, active: false })).toBe(false);
    expect(isEligibleForBottom({ ...base, offboarded: true })).toBe(false);
    expect(isEligibleForBottom({ ...base, suspendedByOffboard: true })).toBe(false);
    expect(isEligibleForBottom({ ...base, scheduledShiftDays: 0, roleHasScheduleData: true })).toBe(false);
    expect(isEligibleForBottom({ ...base, scheduledShiftDays: 0, roleHasScheduleData: false })).toBe(true);
  });

  it('redacts bottom rankings for non-leadership viewers', () => {
    const rows = [
      row({ personKey: 'one', name: 'One', score: 30, primaryMetric: 3 }),
      row({ personKey: 'two', name: 'Two', score: 10, primaryMetric: 1 }),
    ];
    const ranked = assignRanks(rows);
    const payload = {
      lane: 'sales',
      preferredLane: 'auto',
      defaultLane: 'sales',
      period: { key: 'today', label: 'Today', from: '2026-12-23', to: '2026-12-23', timezone: 'America/Denver' },
      standingsNote: 'Daily, Weekly & Monthly standings at 3 PM MT',
      storeFilter: 'all',
      stores: [],
      totals: { units: 0, revenue: null, backendTotal: null, avgBackendPerDeal: null, activeRepCount: 2, dealDeskLinkedCount: 0, dataNotes: [] },
      weights: normalizeScoringWeights({}),
      ruleMeta: [],
      dealDeskPenaltiesPaused: true,
      canViewBottom: true,
      canEditWeights: false,
      salesTop: ranked,
      salesBottom: ranked,
      performanceTop: ranked,
      performanceBottom: ranked,
      rows: ranked,
      self: ranked[1],
      biggestClimber: null,
    } as PerformanceLeaderboardResponse;
    const redacted = redactPerformanceResponse(payload, { canViewBottom: false, selfKey: 'two' });
    expect(redacted.canViewBottom).toBe(false);
    expect(redacted.salesBottom).toEqual([]);
    expect(redacted.performanceBottom).toEqual([]);
    expect(redacted.rows).toEqual([]);
    expect(redacted.self?.personKey).toBe('two');
    expect(redacted.salesTop.length).toBeGreaterThan(0);
  });

  it('uses America/Denver day boundaries for today and last_7_days', () => {
    const now = new Date('2026-12-23T08:30:00.000Z'); // 1:30 AM MT
    const today = resolvePerformancePeriod({ period: 'today' }, 'America/Denver', now);
    expect(today.from).toBe('2026-12-23');
    expect(today.to).toBe('2026-12-23');
    expect(today.start.toISOString()).toBe('2026-12-23T07:00:00.000Z');
    const week = resolvePerformancePeriod({ period: 'last_7_days' }, 'America/Denver', now);
    expect(week.from).toBe('2026-12-17');
    expect(week.to).toBe('2026-12-23');
    const late = resolvePerformancePeriod({ period: 'today' }, 'America/Denver', new Date('2026-12-24T06:30:00.000Z'));
    expect(late.from).toBe('2026-12-23');
  });

  it('defaults an omitted period to the current pay period', () => {
    const now = new Date('2026-12-23T18:00:00.000Z');
    const omitted = resolvePerformancePeriod({}, 'America/Denver', now);
    const empty = resolvePerformancePeriod({ period: '' }, 'America/Denver', now);
    expect(omitted.key).toBe('pay_period');
    expect(empty.key).toBe('pay_period');
    expect(omitted.from).toBe('2026-12-16');
    expect(omitted.to).toBe('2026-12-23');
    expect(omitted.label).toBe('Pay Period (Dec 16, 2026 - Dec 23, 2026)');
  });

  it('resets pay periods on the 1st and 16th in America/Denver', () => {
    const dec1 = resolvePerformancePeriod({ period: 'pay_period' }, 'America/Denver', new Date('2026-12-01T18:00:00.000Z'));
    expect(dec1.from).toBe('2026-12-01');
    expect(dec1.to).toBe('2026-12-01');
    const lastOnDec1 = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2026-12-01T18:00:00.000Z'));
    expect(lastOnDec1.from).toBe('2026-11-16');
    expect(lastOnDec1.to).toBe('2026-11-30');

    const dec15Late = resolvePerformancePeriod({ period: 'pay_period' }, 'America/Denver', new Date('2026-12-16T06:30:00.000Z'));
    expect(dec15Late.from).toBe('2026-12-01');
    expect(dec15Late.to).toBe('2026-12-15');
    const lastOnDec15 = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2026-12-16T06:30:00.000Z'));
    expect(lastOnDec15.from).toBe('2026-11-16');
    expect(lastOnDec15.to).toBe('2026-11-30');
    expect(lastOnDec15.label).toBe('Last Pay Period (Nov 16, 2026 - Nov 30, 2026)');

    const dec16Early = resolvePerformancePeriod({ period: 'pay_period' }, 'America/Denver', new Date('2026-12-16T07:30:00.000Z'));
    expect(dec16Early.from).toBe('2026-12-16');
    expect(dec16Early.to).toBe('2026-12-16');
    const lastOnDec16 = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2026-12-16T07:30:00.000Z'));
    expect(lastOnDec16.from).toBe('2026-12-01');
    expect(lastOnDec16.to).toBe('2026-12-15');
    expect(lastOnDec16.label).toBe('Last Pay Period (Dec 1, 2026 - Dec 15, 2026)');

    const dec31 = resolvePerformancePeriod({ period: 'pay_period' }, 'America/Denver', new Date('2026-12-31T18:00:00.000Z'));
    expect(dec31.from).toBe('2026-12-16');
    expect(dec31.to).toBe('2026-12-31');
    const lastOnDec31 = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2026-12-31T18:00:00.000Z'));
    expect(lastOnDec31.from).toBe('2026-12-01');
    expect(lastOnDec31.to).toBe('2026-12-15');

    const jan1 = resolvePerformancePeriod({ period: 'pay_period' }, 'America/Denver', new Date('2027-01-01T18:00:00.000Z'));
    expect(jan1.from).toBe('2027-01-01');
    expect(jan1.to).toBe('2027-01-01');
    const lastOnJan1 = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2027-01-01T18:00:00.000Z'));
    expect(lastOnJan1.from).toBe('2026-12-16');
    expect(lastOnJan1.to).toBe('2026-12-31');

    const mar1NonLeap = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2026-03-01T18:00:00.000Z'));
    expect(mar1NonLeap.from).toBe('2026-02-16');
    expect(mar1NonLeap.to).toBe('2026-02-28');
    const mar1Leap = resolvePerformancePeriod({ period: 'last_pay_period' }, 'America/Denver', new Date('2024-03-01T18:00:00.000Z'));
    expect(mar1Leap.from).toBe('2024-02-16');
    expect(mar1Leap.to).toBe('2024-02-29');
  });

  it('rejects invalid scoring weights', () => {
    expect(() => normalizeScoringWeights({ sales: { inStoreRetailSale: -1 } })).toThrow(ApiError);
    expect(() => normalizeScoringWeights({ sales: { inStoreRetailSale: Number.NaN } })).toThrow(ApiError);
    expect(() => normalizeScoringWeights({ finance: { retailDealClosed: '5' } })).toThrow(ApiError);
    expect(() => normalizeScoringWeights({ sales: { unworkedLeadPenalty: -30 } })).toThrow(ApiError);
    expect(() => normalizeScoringWeights({ dealDeskPenaltiesPaused: 'yes' })).toThrow(ApiError);
    expect(normalizeScoringWeights({ sales: { inStoreRetailSale: 15 } }).finance.retailDealClosed).toBe(5);
  });

  it('ranks F&I Deals & PVR by total back-end gross, then PVR, then deals', () => {
    const andre = row({
      personKey: 'andre',
      name: 'Andre Mendes',
      roleLabel: 'Finance',
      primaryMetric: 19,
      units: 19,
      backendTotal: 0,
      avgBackendPerDeal: 0,
      score: 95,
    });
    const dakota = row({
      personKey: 'dakota',
      name: 'Dakota Dollar',
      roleLabel: 'Finance',
      primaryMetric: 18,
      units: 18,
      backendTotal: 30888,
      avgBackendPerDeal: 1716,
      score: 80,
    });
    const nick = row({
      personKey: 'nick',
      name: 'Nick Cable',
      roleLabel: 'Finance',
      primaryMetric: 18,
      units: 18,
      backendTotal: 11412,
      avgBackendPerDeal: 634,
      score: 70,
    });
    const chris = row({
      personKey: 'chris',
      name: 'Chris Clymore',
      roleLabel: 'Finance',
      primaryMetric: 17,
      units: 17,
      backendTotal: 4454,
      avgBackendPerDeal: 262,
      score: 60,
    });
    const ranked = assignRanks([andre, dakota, nick, chris], 'finance');
    const byDealsPvr = [...ranked].sort(compareFinanceDealsPvrRank);
    expect(byDealsPvr.map((item) => item.personKey)).toEqual(['dakota', 'nick', 'chris', 'andre']);
    expect(ranked.find((item) => item.personKey === 'dakota')?.salesRank).toBe(1);
    expect(ranked.find((item) => item.personKey === 'nick')?.salesRank).toBe(2);
    expect(ranked.find((item) => item.personKey === 'chris')?.salesRank).toBe(3);
    expect(ranked.find((item) => item.personKey === 'andre')?.salesRank).toBe(4);
    expect(compareSalesRank(andre, dakota)).toBeLessThan(0);
  });

  it('uses PVR, then deal count, when F&I total back-end gross ties', () => {
    const higherPvr = row({
      personKey: 'pvr',
      name: 'Higher PVR',
      roleLabel: 'Finance',
      primaryMetric: 10,
      units: 10,
      backendTotal: 10000,
      avgBackendPerDeal: 1000,
    });
    const moreDeals = row({
      personKey: 'deals',
      name: 'More Deals',
      roleLabel: 'Finance',
      primaryMetric: 20,
      units: 20,
      backendTotal: 10000,
      avgBackendPerDeal: 500,
    });
    expect(compareFinanceDealsPvrRank(higherPvr, moreDeals)).toBeLessThan(0);

    const samePvrMoreDeals = row({
      personKey: 'volume',
      name: 'Same PVR More Deals',
      roleLabel: 'Finance',
      primaryMetric: 12,
      units: 12,
      backendTotal: 12000,
      avgBackendPerDeal: 1000,
    });
    const samePvrFewerDeals = row({
      personKey: 'fewer',
      name: 'Same PVR Fewer Deals',
      roleLabel: 'Finance',
      primaryMetric: 10,
      units: 10,
      backendTotal: 12000,
      avgBackendPerDeal: 1000,
    });
    expect(compareFinanceDealsPvrRank(samePvrMoreDeals, samePvrFewerDeals)).toBeLessThan(0);
  });

  it('keeps Sales & Online ranking on units, then revenue, then score', () => {
    const moreUnits = row({ personKey: 'units', name: 'More Units', primaryMetric: 5, units: 5, revenue: 1000, score: 10 });
    const moreRevenue = row({ personKey: 'revenue', name: 'More Revenue', primaryMetric: 4, units: 4, revenue: 90000, score: 80 });
    const ranked = assignRanks([moreUnits, moreRevenue], 'sales');
    expect(ranked.find((item) => item.personKey === 'units')?.salesRank).toBe(1);
    expect(ranked.find((item) => item.personKey === 'revenue')?.salesRank).toBe(2);
  });

  it('sorts bottom lists lowest first among eligible reps', () => {
    const ranked = assignRanks([
      row({ personKey: 'a', name: 'A', score: 50, primaryMetric: 5 }),
      row({ personKey: 'b', name: 'B', score: 10, primaryMetric: 1 }),
      row({ personKey: 'c', name: 'C', score: 20, primaryMetric: 2 }),
      row({ personKey: 'd', name: 'D', score: 5, primaryMetric: 0 }),
    ]);
    const bottom = bottomRows(ranked, new Set(['a', 'b', 'c']), comparePerformanceRank);
    expect(bottom.map((item) => item.personKey)).toEqual(['b', 'c', 'a']);
    expect(bottomRows(ranked, new Set(['a', 'b', 'c']), compareSalesRank)[0].personKey).toBe('b');
  });

  it('defaults finance staff to the finance lane and everyone else to sales', () => {
    expect(defaultLaneFromProfile({ department: 'FundingTeam', title: 'Finance Manager' })).toBe('finance');
    expect(defaultLaneFromProfile({ department: 'SalesAndFinance', title: 'F&I Manager' })).toBe('finance');
    expect(defaultLaneFromProfile({ department: 'SalesAndFinance', title: 'Sales Consultant' })).toBe('sales');
    expect(defaultLaneFromProfile({ department: 'OnlineTeam' })).toBe('online');
    expect(defaultLaneFromProfile({ department: null, title: null })).toBe('sales');
    expect(defaultLaneFromProfile(undefined)).toBe('sales');
  });

  it('keeps SalesAndFinance off the Finance department list and treats FundingTeam as Finance', () => {
    expect(isFinanceDepartment('SalesAndFinance')).toBe(false);
    expect(isFinanceDepartment('salesandfinance')).toBe(false);
    expect(isFinanceDepartment('Sales & Finance')).toBe(false);
    expect(isFinanceDepartment('FundingTeam')).toBe(true);
    expect(isFinanceDepartment('Finance')).toBe(true);
    expect(isFinanceDepartment('F&I')).toBe(true);
    expect(isFinanceTitle('Finance Manager')).toBe(true);
    expect(isFinanceTitle('F&I Manager')).toBe(true);
    expect(isFinanceTitle('Sales Consultant')).toBe(false);
  });

  it('excludes idle SalesAndFinance reps and keeps Finance staff plus assigned F&I deals', () => {
    expect(isOnFinanceRoster({ department: 'SalesAndFinance', title: 'Sales Consultant' })).toBe(false);
    expect(isOnFinanceRoster({ department: 'SalesAndFinance', title: '' })).toBe(false);
    expect(isOnFinanceRoster({ department: 'SalesAndFinance', title: 'Finance Manager' })).toBe(true);
    expect(isOnFinanceRoster({ department: 'FundingTeam', title: '' })).toBe(true);
    expect(isOnFinanceRoster({ department: 'SalesAndFinance', title: 'Sales Consultant', assignedFinanceDeal: true })).toBe(true);
    expect(isOnFinanceRoster({ department: 'SalesAndFinance', title: '', assignedFinanceDeal: true })).toBe(true);
    expect(isOnFinanceRoster({ department: 'SalesAndFinance', title: '', listedFinanceManager: true })).toBe(true);
  });

  it('keeps department boards to genuine staff in that department', () => {
    expect(isNonStaffOrTestAccount({ name: 'Customer Test' })).toBe(true);
    expect(isNonStaffOrTestAccount({ name: 'Test User' })).toBe(true);
    expect(isNonStaffOrTestAccount({ name: 'Floor Seller', bot: true })).toBe(true);
    expect(isNonStaffOrTestAccount({ name: 'Floor Seller', email: 'seller@example.test' })).toBe(false);

    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Floor Seller', department: 'SalesAndFinance', title: 'Sales Consultant' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Online Setter', department: 'OnlineTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Lot Tech', department: 'Recon' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Wholesale Buyer', department: 'WholesaleTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Site Dev', department: 'WebDevTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Customer Test', department: 'FundingTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Desk Closer', department: 'SalesAndFinance', title: '', hasLaneActivity: true })).toBe(true);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Titled Desk', department: 'SalesAndFinance', title: 'F&I Manager' })).toBe(true);
    expect(isOnDepartmentRoster({ lane: 'finance', name: 'Funding Clerk', department: 'FundingTeam' })).toBe(true);

    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Floor Seller', department: 'SalesAndFinance', title: 'Sales Consultant' })).toBe(true);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Funding Clerk', department: 'FundingTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Titled Desk', department: 'SalesAndFinance', title: 'Finance Manager' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Customer Test', department: 'SalesAndFinance' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Site Dev', department: 'WebDevTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Online Setter', department: 'OnlineTeam' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Lot Tech', department: 'Recon', hasLaneActivity: true })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'sales', name: 'Board Admin', department: 'Accounting', hasLaneActivity: true })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'online', name: 'Online Setter', department: 'OnlineTeam' })).toBe(true);
    expect(isOnDepartmentRoster({ lane: 'online', name: 'Floor Seller', department: 'SalesAndFinance' })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'online', name: 'Site Dev', department: 'WebDevTeam', hasLaneActivity: true })).toBe(false);
    expect(isOnDepartmentRoster({ lane: 'online', name: 'Funding Clerk', department: 'FundingTeam' })).toBe(false);
  });

  it('lets a saved sales or finance preference override the department default', () => {
    expect(resolveOpeningLane('auto', { department: 'FundingTeam' })).toBe('finance');
    expect(resolveOpeningLane('finance', { department: 'SalesAndFinance' })).toBe('finance');
    expect(resolveOpeningLane('sales', { department: 'FundingTeam' })).toBe('sales');
    expect(resolveOpeningLane('auto', { department: 'OnlineTeam' })).toBe('online');
    expect(resolveOpeningLane('online', { department: 'SalesAndFinance' })).toBe('online');
    expect(() => parsePreferredLaneInput('bdc')).toThrow(ApiError);
  });
});
