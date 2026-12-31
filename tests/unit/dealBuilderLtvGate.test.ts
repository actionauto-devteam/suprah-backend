/**
 * LTV hard gate: missing book value falls back to selling price, and any
 * lender over its max LTV is dropped from the ranked results.
 */
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { resolveLtvBasis } from '../../src/services/dealDesk/calc';
import { BOOK_VALUE_MISSING_MESSAGE } from '../../src/services/dealDesk/rankingV2';
import { parseDcDealNumber, DC_DEAL_NUMBER_MESSAGE } from '../../src/services/dealDesk/stageMoves';

const now = new Date('2026-12-23T00:00:00Z');

function partners() {
  return PARTNER_LENDERS.map((lender, i) => ({ ...lender, _id: `l${i}` }));
}

describe('LTV basis', () => {
  test('prefers book value and falls back to selling price', () => {
    expect(resolveLtvBasis(20000, 18000)).toEqual({ value: 20000, source: 'book' });
    expect(resolveLtvBasis(undefined, 18000)).toEqual({ value: 18000, source: 'selling_price' });
    expect(resolveLtvBasis(0, 0)).toEqual({});
  });
});

describe('deal #394-like LTV gate', () => {
  test('blank book value still drops Ridgeline when estimated LTV is about 162%', () => {
    // Amount financed ≈ selling price + $14,556 negative equity → ~162% of selling price.
    const salePrice = 23477;
    const deal = {
      vehicle: { year: 2024, make: 'Kia', model: 'Sportage', mileage: 28000, condition: 'used' as const, price: salePrice },
      tradeIn: { present: true, allowance: 0, payoff: 14556 },
      fourSquare: { salePrice, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, backendProducts: 0 },
      creditApp: {
        creditScore: 720,
        grossMonthlyIncome: 6500,
        monthlyDebt: 400,
        housingPayment: 1100,
        consent: { granted: true },
        creditScoreSource: 'bureau' as const,
      },
      documents: [] as { kind: string }[],
    };
    const result = analyzeDeal(deal, partners() as any, { now, rankingV2: true, lenderRules: false });

    expect(result.bookValueUsed).toBeUndefined();
    expect(result.ltvBasisSource).toBe('selling_price');
    expect(result.ltv).toBeGreaterThan(160);
    expect(result.ltv).toBeLessThan(164);
    expect(result.flags.some((flag) => flag.message === BOOK_VALUE_MISSING_MESSAGE)).toBe(true);
    expect(result.warnings?.some((warning) => warning.message === BOOK_VALUE_MISSING_MESSAGE)).toBe(true);

    const rankedNames = result.lenderMatches.filter((match) => match.fit !== 'fail').map((match) => match.name);
    expect(rankedNames[0] || '').not.toMatch(/Ridgeline/i);
    expect(result.lenderMatches.find((match) => /Ridgeline/i.test(match.name))).toBeUndefined();
    const ridgeline = (result.doesntQualify || []).find((match) => /Ridgeline/i.test(match.name));
    expect(ridgeline).toBeDefined();
    expect(ridgeline?.fit).toBe('fail');
    expect(ridgeline?.eligibility?.status).toBe('ineligible');
    expect((ridgeline?.reasons || []).join(' ')).toMatch(/max LTV/i);
  });

  test('a lender over max LTV is never the top ranked pick when book value is present', () => {
    const deal = {
      vehicle: { year: 2022, mileage: 20000, condition: 'used' as const, price: 20000, bookValue: 12000 },
      tradeIn: { present: false },
      fourSquare: { salePrice: 20000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72 },
      creditApp: { creditScore: 740, grossMonthlyIncome: 8000, monthlyDebt: 200, housingPayment: 800, consent: { granted: true } },
      documents: [],
    };
    const result = analyzeDeal(
      deal,
      [
        { _id: 'ridge', name: 'Ridgeline FCU', type: 'credit_union', maxLtv: 110, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 4.99 }] },
        { _id: 'wide', name: 'Wide CU', type: 'credit_union', maxLtv: 180, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 7.5 }] },
      ] as any,
      { now, rankingV2: true, lenderRules: false },
    );
    expect(result.ltv).toBeGreaterThan(160);
    expect(result.lenderMatches[0].name).toBe('Wide CU');
    expect(result.lenderMatches.find((match) => match.name === 'Ridgeline FCU')).toBeUndefined();
  });
});

describe('DC deal number', () => {
  test('accepts 6 digits starting with 9 and rejects a VIN suffix', () => {
    expect(parseDcDealNumber('919674')).toBe(919674);
    expect(() => parseDcDealNumber('471695')).toThrow(DC_DEAL_NUMBER_MESSAGE);
  });
});
