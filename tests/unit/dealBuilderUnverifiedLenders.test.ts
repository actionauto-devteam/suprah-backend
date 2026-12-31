/**
 * Unverified lender ranking and the America First DTI fallback to Cyprus.
 */
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import {
  RATES_UNVERIFIED_LABEL,
  setDataDemotedLenders,
  unverifiedLenderRankingEnabled,
  unverifiedLenders,
} from '../../src/services/dealDesk/unverifiedLenders';
import {
  computeLenderHitRates,
  lendersBelowHitRate,
} from '../../src/services/dealDesk/lenderHitRate';
import {
  AFCU_DTI_FALLBACK_CODE,
  AFCU_DTI_FALLBACK_MESSAGE,
  afcuDtiFallbackEnabled,
} from '../../src/services/dealDesk/afcuDtiFallback';

const now = new Date('2026-12-23T00:00:00Z');

function deal(over: Record<string, unknown> = {}) {
  return {
    vehicle: { year: 2022, mileage: 30000, condition: 'used' as const, price: 22000, bookValue: 24000 },
    tradeIn: { present: false },
    fourSquare: { salePrice: 22000, docFee: 0, taxRate: 0, downPayment: 2000, desiredTerm: 72, backendProducts: 0 },
    creditApp: {
      creditScore: 740,
      grossMonthlyIncome: 8000,
      monthlyDebt: 200,
      housingPayment: 500,
      consent: { granted: true },
      creditScoreSource: 'bureau' as const,
    },
    customer: { address: { state: 'UT' } },
    documents: [] as { kind: string }[],
    ...over,
  };
}

function partner(key: string) {
  const program = PARTNER_LENDERS.find((row) => row.partnerKey === key);
  if (!program) throw new Error(`missing partner ${key}`);
  return { ...program, _id: key, active: true };
}

describe('unverified lender ranking', () => {
  test('the default seed keeps Ridgeline, Alpine, and OE Federal', () => {
    const prev = process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
    delete process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
    try {
      expect(unverifiedLenderRankingEnabled()).toBe(true);
      expect(unverifiedLenders.map((row) => row.partnerKey)).toEqual(['ridgeline-fcu', 'alpine-fcu', 'oe-fcu']);
    } finally {
      if (prev === undefined) delete process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
      else process.env.DEAL_BUILDER_UNVERIFIED_LENDERS = prev;
    }
  });

  test('Ridgeline, Alpine, and OE Federal rank below eligible MACU, UCCU, and AFCU and carry the unverified label', () => {
    const prev = process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
    delete process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
    try {
      const lenders = [
        partner('ridgeline-fcu'),
        partner('alpine-fcu'),
        partner('oe-fcu'),
        partner('uccu'),
        partner('mountain-america-cu'),
        partner('america-first-cu'),
      ];
      const result = analyzeDeal(deal() as any, lenders as any, { now, rankingV2: true, lenderRules: false });
      const qualifying = result.lenderMatches.filter((match) => match.fit !== 'fail');
      expect(qualifying[0]?.partnerKey).not.toBe('ridgeline-fcu');
      const names = qualifying.map((match) => match.partnerKey);
      const core = ['uccu', 'mountain-america-cu', 'america-first-cu'];
      const unverified = ['ridgeline-fcu', 'alpine-fcu', 'oe-fcu'];
      const lastCore = Math.max(...core.map((key) => names.indexOf(key)).filter((index) => index >= 0));
      const firstUnverified = Math.min(...unverified.map((key) => names.indexOf(key)).filter((index) => index >= 0));
      expect(lastCore).toBeGreaterThanOrEqual(0);
      expect(firstUnverified).toBeGreaterThan(lastCore);
      for (const key of unverified) {
        const match = result.lenderMatches.find((row) => row.partnerKey === key);
        if (!match || match.fit === 'fail') continue;
        expect(match.ratesUnverified).toBe(true);
        expect(match.reasons).toContain(RATES_UNVERIFIED_LABEL);
      }
      expect(RATES_UNVERIFIED_LABEL).toBe("Unverified: hasn't matched recent funded deals");
      for (const key of core) {
        const match = result.lenderMatches.find((row) => row.partnerKey === key);
        if (!match) continue;
        expect(match.ratesUnverified).toBeUndefined();
      }
    } finally {
      if (prev === undefined) delete process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
      else process.env.DEAL_BUILDER_UNVERIFIED_LENDERS = prev;
    }
  });

  test('turning DEAL_BUILDER_UNVERIFIED_LENDERS off restores payment ranking and drops the label', () => {
    const prev = process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
    try {
      process.env.DEAL_BUILDER_UNVERIFIED_LENDERS = 'false';
      expect(unverifiedLenderRankingEnabled()).toBe(false);
      const lenders = [partner('ridgeline-fcu'), partner('uccu')];
      const result = analyzeDeal(deal() as any, lenders as any, { now, rankingV2: true, lenderRules: false });
      expect(result.lenderMatches.every((match) => !match.ratesUnverified)).toBe(true);
      expect(result.lenderMatches.some((match) => (match.reasons || []).includes(RATES_UNVERIFIED_LABEL))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.DEAL_BUILDER_UNVERIFIED_LENDERS;
      else process.env.DEAL_BUILDER_UNVERIFIED_LENDERS = prev;
    }
  });
});

describe('stored analysis read path', () => {
  test('a stored Ridgeline-first list is demoted and labeled when the deal is serialized', () => {
    const { toDealDetail, toDealSummary } = require('../../src/services/dealDesk/serialize');
    const stored = {
      _id: 'd419',
      dealNumber: 419,
      stage: 'structured',
      fourSquare: { purchaseType: 'finance' },
      customer: { firstName: 'Travis', lastName: 'Dyson' },
      lenderMatches: [
        { name: 'Ridgeline Federal Credit Union', partnerKey: 'ridgeline-fcu', fit: 'good', rate: 4.99, term: 72, payment: 423 },
        { name: 'America First Credit Union', partnerKey: 'america-first-cu', fit: 'good', rate: 6.5 },
        { name: 'UCCU', partnerKey: 'uccu', fit: 'good', rate: 6.1 },
        { name: 'Mountain America Credit Union', partnerKey: 'mountain-america-cu', fit: 'good', rate: 6.2 },
      ],
    };
    const summary = toDealSummary(stored);
    expect(summary.bestLender?.name).not.toMatch(/Ridgeline/);
    const detail = toDealDetail({
      ...stored,
      analysis: { aiSummary: 'Travis is buying the car. Best fit: Ridgeline Federal Credit Union at ~4.99% for 72 mo ($423/mo). Needs attention: none.' },
    });
    expect(detail.analysis?.aiSummary).toMatch(/Best fit:/);
    expect(detail.analysis?.aiSummary).not.toMatch(/Ridgeline/);
    expect(detail.lenderMatches[0].name).not.toMatch(/Ridgeline/);
    const ridgeline = detail.lenderMatches.find((match: { name: string }) => /Ridgeline/.test(match.name));
    expect(ridgeline?.ratesUnverified).toBe(true);
    expect(ridgeline?.reasons).toContain(RATES_UNVERIFIED_LABEL);
  });
});

describe('data-driven lender hit rate', () => {
  afterEach(() => setDataDemotedLenders([]));

  test('Ridgeline at 0 of 15 is demoted, and a lender with too few samples is not', () => {
    const samples = [
      ...Array.from({ length: 15 }, () => ({ predictedLender: 'Ridgeline Federal Credit Union', actualLender: 'MACU' })),
      ...Array.from({ length: 3 }, () => ({ predictedLender: 'UCCU', actualLender: 'UCCU' })),
    ];
    const rates = computeLenderHitRates(samples);
    const ridgeline = rates.find((row) => row.lender === 'ridgeline');
    expect(ridgeline).toMatchObject({ samples: 15, hits: 0, hitRate: 0 });
    expect(lendersBelowHitRate(rates)).toEqual(['ridgeline']);
  });

  test('a data-demoted lender ranks behind a core credit union and stays selectable', () => {
    const canyon = partner('canyon-view-cu');
    setDataDemotedLenders([canyon.name, 'canyon-view-cu']);
    const lenders = [canyon, partner('uccu')];
    const result = analyzeDeal(deal() as any, lenders as any, { now, rankingV2: true, lenderRules: false });
    const qualifying = result.lenderMatches.filter((match) => match.fit !== 'fail').map((match) => match.partnerKey);
    expect(qualifying.indexOf('canyon-view-cu')).toBeGreaterThan(qualifying.indexOf('uccu'));
    expect(result.lenderMatches.find((row) => row.partnerKey === 'canyon-view-cu')?.ratesUnverified).toBe(true);
  });
});

describe('America First DTI fallback to Cyprus', () => {
  test('#408: when AFCU is over its DTI cap, Cyprus is suggested as the fallback', () => {
    const heavy = deal({
      dealNumber: 408,
      vehicle: { year: 2021, mileage: 28000, condition: 'used', price: 28000, bookValue: 27000 },
      fourSquare: { salePrice: 28000, docFee: 0, taxRate: 0, downPayment: 1000, desiredTerm: 78, backendProducts: 3541 },
      creditApp: {
        creditScore: 720,
        grossMonthlyIncome: 3200,
        monthlyDebt: 900,
        housingPayment: 1100,
        consent: { granted: true },
        creditScoreSource: 'bureau',
      },
    });
    const lenders = [
      { ...partner('america-first-cu'), maxDti: 35 },
      partner('cyprus-cu'),
      partner('uccu'),
    ];
    const result = analyzeDeal(heavy as any, lenders as any, { now, rankingV2: true, lenderRules: false });
    const afcuBlocked =
      result.doesntQualify?.find((match) => match.partnerKey === 'america-first-cu') ||
      result.lenderMatches.find((match) => match.partnerKey === 'america-first-cu' && (match.fit === 'fail' || match.fit === 'stretch'));
    expect(afcuBlocked).toBeTruthy();
    expect(result.warnings?.some((warning) => warning.code === AFCU_DTI_FALLBACK_CODE)).toBe(true);
    expect(result.flags.some((flag) => flag.code === AFCU_DTI_FALLBACK_CODE && flag.message === AFCU_DTI_FALLBACK_MESSAGE)).toBe(true);
    const cyprus = result.lenderMatches.find((match) => match.partnerKey === 'cyprus-cu');
    expect(cyprus).toBeTruthy();
    expect(cyprus?.fallbackFor).toBe('america-first-cu');
    expect(cyprus?.notes?.[0]).toBe(AFCU_DTI_FALLBACK_MESSAGE);
  });

  test('the Cyprus fallback can be turned off', () => {
    const prev = process.env.DEAL_BUILDER_AFCU_DTI_FALLBACK;
    try {
      process.env.DEAL_BUILDER_AFCU_DTI_FALLBACK = 'off';
      expect(afcuDtiFallbackEnabled()).toBe(false);
      const heavy = deal({
        fourSquare: { salePrice: 28000, docFee: 0, taxRate: 0, downPayment: 1000, desiredTerm: 78, backendProducts: 3541 },
        creditApp: {
          creditScore: 720,
          grossMonthlyIncome: 3200,
          monthlyDebt: 900,
          housingPayment: 1100,
          consent: { granted: true },
          creditScoreSource: 'bureau',
        },
      });
      const result = analyzeDeal(heavy as any, [{ ...partner('america-first-cu'), maxDti: 35 }, partner('cyprus-cu')] as any, {
        now,
        rankingV2: true,
        lenderRules: false,
      });
      expect(result.warnings?.some((warning) => warning.code === AFCU_DTI_FALLBACK_CODE)).toBeFalsy();
    } finally {
      if (prev === undefined) delete process.env.DEAL_BUILDER_AFCU_DTI_FALLBACK;
      else process.env.DEAL_BUILDER_AFCU_DTI_FALLBACK = prev;
    }
  });
});
