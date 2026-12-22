/**
 * Deal Builder runs stay usable when worksheet inputs are missing.
 * Missing score, income, price, vehicle, or lenders is a labeled gap, not a crash.
 */
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { matchLender } from '../../src/services/dealDesk/lenderEngine';
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { rateForScore } from '../../src/services/dealDesk/calc';
import {
  builderFatalMessage,
  collectBuilderMissing,
  previewBuilderRun,
  resolveBuilderScore,
  withTimeout,
  BuilderRunError,
} from '../../src/services/dealDesk/builderRun';

const lenders = [
  { _id: 'a', name: 'Credit Union A', minScore: 600, maxLtv: 140, maxDti: 50, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 7.49 }, { minScore: 700, rate: 5.99 }] },
  { _id: 'b', name: 'Bank B', minScore: 640, maxLtv: 125, maxTerm: 72 },
];

const sheetLender = PARTNER_LENDERS.find((lender) => lender.partnerKey === 'mountain-america-cu')!;

function financeDeal(overrides: Record<string, unknown> = {}) {
  return {
    vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', mileage: 40000, condition: 'used', price: 27000, bookValue: 28000 },
    tradeIn: { present: false },
    fourSquare: { purchaseType: 'finance', salePrice: 27000, docFee: 399, taxRate: 7.25, downPayment: 2000, desiredTerm: 72 },
    creditApp: { creditScore: 712, grossMonthlyIncome: 6000, monthlyDebt: 400, housingPayment: 1200, consent: { granted: true } },
    documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }],
    ...overrides,
  };
}

describe('Deal Builder forgiving runs', () => {
  test('missing credit score still prices lenders with a labeled band estimate', () => {
    const deal = financeDeal({
      creditApp: { grossMonthlyIncome: 6000, monthlyDebt: 400, housingPayment: 1200, consent: { granted: true } },
    });
    const result = analyzeDeal(deal as any, lenders as any, { now: new Date('2026-11-20'), lenderRules: false, rankingV2: false });
    expect(result.amountFinanced).toBeGreaterThan(0);
    expect(result.estPayment).toEqual(expect.any(Number));
    expect(result.lenderMatches.some((match) => match.fit !== 'fail')).toBe(true);
    expect(result.missing?.some((item) => item.field === 'credit_score')).toBe(true);
    expect(result.assumptions?.some((item) => item.field === 'credit_score' && item.value === 660)).toBe(true);
    expect(result.flags.some((flag) => flag.code === 'no_score')).toBe(true);
    expect(result.lenderMatches[0].reasons.join(' ')).toMatch(/estimated 660 score/i);
  });

  test('a credit band is used when the numeric score is missing', () => {
    const resolved = resolveBuilderScore({ creditApp: { creditBand: 'good' } });
    expect(resolved).toMatchObject({ score: 730, assumed: true, band: 'good', source: 'band' });
    const deal = financeDeal({
      creditApp: { creditBand: 'good', grossMonthlyIncome: 6000, consent: { granted: true } },
    });
    const result = analyzeDeal(deal as any, lenders as any, { lenderRules: false, rankingV2: false });
    expect(result.assumptions?.find((item) => item.field === 'credit_score')?.value).toBe(730);
    expect(result.lenderMatches.some((match) => match.fit !== 'fail')).toBe(true);
  });

  test('missing income still prices the payment and lists income as missing', () => {
    const deal = financeDeal({
      creditApp: { creditScore: 712, consent: { granted: true } },
    });
    const result = analyzeDeal(deal as any, lenders as any, { lenderRules: false, rankingV2: false });
    expect(result.amountFinanced).toBeGreaterThan(0);
    expect(result.estPayment).toEqual(expect.any(Number));
    expect(result.dti).toBeUndefined();
    expect(result.missing?.map((item) => item.field)).toEqual(expect.arrayContaining(['gross_monthly_income']));
    expect(result.lenderMatches.some((match) => match.fit !== 'fail')).toBe(true);
  });

  test('missing sale price does not throw and is listed as missing', () => {
    const deal = financeDeal({
      vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', bookValue: 28000 },
      fourSquare: { purchaseType: 'finance', downPayment: 0, desiredTerm: 72 },
    });
    expect(() => analyzeDeal(deal as any, lenders as any, { lenderRules: false })).not.toThrow();
    const result = analyzeDeal(deal as any, lenders as any, { lenderRules: false, rankingV2: false });
    expect(result.missing?.some((item) => item.field === 'sale_price')).toBe(true);
    expect(result.flags.some((flag) => flag.code === 'no_price')).toBe(true);
  });

  test('missing vehicle still returns a priced structure', () => {
    const deal = financeDeal({ vehicle: { price: 27000, bookValue: 28000 } });
    const result = analyzeDeal(deal as any, lenders as any, { lenderRules: false, rankingV2: false });
    expect(result.amountFinanced).toBeGreaterThan(0);
    expect(result.missing?.some((item) => item.field === 'vehicle')).toBe(true);
  });

  test('no active lenders returns an empty match list and a missing lenders item', () => {
    const result = analyzeDeal(financeDeal() as any, [], { lenderRules: false, rankingV2: false });
    expect(result.lenderMatches).toEqual([]);
    expect(result.missing?.some((item) => item.field === 'lenders')).toBe(true);
    expect(result.flags.some((flag) => flag.code === 'no_lender')).toBe(true);
    expect(result.estPayment).toEqual(expect.any(Number));
  });

  test('when no lender fits, each lender keeps a reason', () => {
    const strict = [{ _id: 'z', name: 'Strict CU', minScore: 800, maxLtv: 80, maxAmount: 5000, rateTiers: [{ minScore: 800, rate: 6 }] }];
    const result = analyzeDeal(financeDeal() as any, strict as any, { lenderRules: false, rankingV2: false });
    expect(result.lenderMatches.every((match) => match.fit === 'fail')).toBe(true);
    expect(result.lenderReasons?.length).toBe(1);
    expect(result.lenderReasons?.[0].name).toBe('Strict CU');
    expect(result.lenderReasons?.[0].reasons.length).toBeGreaterThan(0);
  });

  test('partner rate sheets price without a score instead of failing every lender', () => {
    const match = matchLender(sheetLender as any, {
      amountFinanced: 28000,
      ltv: 100,
      term: 72,
      vehicleYear: 2021,
      mileage: 40000,
      condition: 'used',
      income: 6000,
    });
    expect(match.fit).not.toBe('fail');
    expect(match.rate).toEqual(expect.any(Number));
    expect(match.reasons.join(' ')).toMatch(/estimated 660 score/i);
  });

  test('formatted worksheet money still counts as entered', () => {
    const deal = financeDeal({
      fourSquare: { purchaseType: 'finance', salePrice: '$27,000', docFee: '399', taxRate: '7.25%', downPayment: '$2,000', desiredTerm: 72 },
      creditApp: { creditScore: '712', grossMonthlyIncome: '6,000', consent: { granted: true } },
    });
    const missing = collectBuilderMissing(deal);
    expect(missing.map((item) => item.field)).not.toEqual(expect.arrayContaining(['sale_price', 'gross_monthly_income', 'credit_score']));
    const result = analyzeDeal(deal as any, lenders as any, { lenderRules: false, rankingV2: false });
    expect(result.amountFinanced).toBeGreaterThan(20000);
  });

  test('rateForScore uses the lowest tier when the score is below every band', () => {
    expect(rateForScore(500, [{ minScore: 700, rate: 6 }, { minScore: 640, rate: 9 }])).toBe(9);
  });

  test('fatal builder errors are plain English, never a generic 500', () => {
    expect(builderFatalMessage(new Error('Internal Server Error')).message).toMatch(/Deal Builder stopped/);
    expect(builderFatalMessage(new Error('Internal Server Error')).message).not.toMatch(/Internal Server Error/);
    expect(builderFatalMessage(new BuilderRunError('BUILDER_TIMEOUT', 'Deal Builder took too long to finish. The deal is back in review. Try running it again.')).code).toBe('BUILDER_TIMEOUT');
    expect(builderFatalMessage(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })).code).toBe('BUILDER_TIMEOUT');
    expect(builderFatalMessage(new Error('Cast to ObjectId failed')).message).toMatch(/could not save a lender match/);
  });

  test('a hung builder step times out with a plain-English error', async () => {
    await expect(withTimeout(new Promise(() => {}), 20, 'Deal Builder took too long to finish. The deal is back in review. Try running it again.')).rejects.toMatchObject({
      code: 'BUILDER_TIMEOUT',
    });
  });

  test('preview lists missing fields and assumptions before the run finishes', () => {
    const preview = previewBuilderRun({
      fourSquare: { purchaseType: 'finance' },
      creditApp: {},
      vehicle: {},
    });
    expect(preview.missing.map((item) => item.field)).toEqual(expect.arrayContaining(['sale_price', 'vehicle', 'credit_score', 'gross_monthly_income']));
    expect(preview.assumptions.some((item) => item.field === 'credit_score')).toBe(true);
  });
});
