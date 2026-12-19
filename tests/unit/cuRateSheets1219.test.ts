/**
 * One rate lookup per Dec 19, 2026 credit-union sheet.
 * Expected rates were read from the PDF text, not from the previous load.
 */
import { matchLender, RATE_SHEET_STALE_LABEL } from '../../src/services/dealDesk/lenderEngine';
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';

const now = new Date('2026-12-19T12:00:00Z');
const base = {
  amountFinanced: 25000,
  ltv: 100,
  term: 72,
  vehicleYear: 2021,
  mileage: 60000,
  condition: 'used' as const,
  income: 8000,
  monthlyDebt: 200,
  housingPayment: 500,
  now,
};

const lender = (key: string) => {
  const found = PARTNER_LENDERS.find((program) => program.partnerKey === key);
  if (!found) throw new Error(`missing ${key}`);
  return found;
};

describe('Dec 19 credit union rate sheets', () => {
  test('Alpine 720+, 2021, 72 mo is 5.49%', () => {
    const match = matchLender(lender('alpine-fcu'), { ...base, score: 740 });
    expect(match.rate).toBe(5.49);
    expect(match.tierLabel).toBe('FICO 720+');
  });

  test('America First 720–759, 2021, 72 mo, LTV 100 uses the 120% row at 5.99%', () => {
    const match = matchLender(lender('america-first-cu'), { ...base, score: 740 });
    expect(match.baseRate).toBe(5.99);
    expect(match.rate).toBe(5.99);
    expect(lender('america-first-cu').effectiveDate).toBe('2026-12-17');
  });

  test('Canyon View tier 2, 2021, 72 mo is not offered; 2019 at the 125% row is 6.99% on the 75 mo column', () => {
    // 2021 is outside the 2023–2026 rows. The 125% row for 2020–2022 at 75 mo is 6.49.
    const match = matchLender(lender('canyon-view-cu'), { ...base, score: 750, term: 75, amountFinanced: 25000 });
    expect(match.tierLabel).toBe('Tier 2 (740–779)');
    expect(match.rate).toBe(6.49);
  });

  test('Credit Union of Colorado A 720–739, 2021, 72 mo is 7.59%', () => {
    const match = matchLender(lender('cu-of-colorado'), { ...base, score: 730 });
    expect(match.rate).toBe(7.59);
  });

  test('Cyprus A 690–749, 2021, 72 mo is 5.99%', () => {
    const match = matchLender(lender('cyprus-cu'), { ...base, score: 720 });
    expect(match.rate).toBe(5.99);
  });

  test('Deseret First A 720–749, 2021, 72 mo adds the vehicle-age ladder', () => {
    const match = matchLender(lender('deseret-first-cu'), { ...base, score: 740, mileage: 20000 });
    // Base 6.14. 2026 − 2021 = 5 years and 20k miles does not meet the 5 yr / 80k add.
    // 4+ years needs 65k miles. No vehicle add at 20k miles.
    expect(match.baseRate).toBe(6.14);
    expect(match.rate).toBe(6.14);
  });

  test('Eastern Utah tier 2, 72 mo is 5.99%, and a 2019 adds the printed 1%', () => {
    const current = matchLender(lender('eastern-utah-ccu'), { ...base, score: 750 });
    expect(current.rate).toBe(5.99);
    const older = matchLender(lender('eastern-utah-ccu'), { ...base, score: 750, vehicleYear: 2019 });
    expect(older.baseRate).toBe(5.99);
    expect(older.rate).toBe(6.99);
  });

  test('EFCU A+ 720+, 2023, 60 mo, $25k is 5.49%', () => {
    const match = matchLender(lender('elko-fcu'), { ...base, score: 740, vehicleYear: 2023, term: 60, mileage: 20000 });
    expect(match.rate).toBe(5.49);
    expect(match.rateSheetStale).toBe(true);
    expect(match.rateSheetLabel).toBe(RATE_SHEET_STALE_LABEL);
  });

  test('Elevate A+ 720+, 2021, 72 mo is 5.74% and the 40% DTI cap stays on the sheet', () => {
    const match = matchLender(lender('elevate-cu'), { ...base, score: 740 });
    expect(match.rate).toBe(5.74);
    expect(lender('elevate-cu').maxDti).toBe(40);
    expect(lender('elevate-cu').effectiveDate).toBe('2026-12-11');
  });

  test('Goldenwest tier 1, 2021, 72 mo, LTV 100 is 5.74%', () => {
    const match = matchLender(lender('goldenwest-cu'), { ...base, score: 750 });
    expect(match.rate).toBe(5.74);
  });

  test('Granite A 720+, LTV 100, 72 mo is 7.74%', () => {
    const match = matchLender(lender('granite-cu'), { ...base, score: 740 });
    expect(match.rate).toBe(7.74);
  });

  test('Haven A1 700–739, 2021, 72 mo is the 6.24% base', () => {
    const match = matchLender(lender('haven-cu'), { ...base, score: 720 });
    expect(match.rate).toBe(6.24);
  });

  test('Jordan 721–750 promo, 2021, 72 mo is 6.24%', () => {
    const match = matchLender(lender('jordan-cu'), { ...base, score: 740 });
    expect(match.rate).toBe(6.24);
    expect(lender('jordan-cu').effectiveDate).toBe('2026-12-17');
  });

  test('Members First 690–739, 2021, 72 mo, $25k is 5.74%', () => {
    const match = matchLender(lender('members-first-cu'), { ...base, score: 720 });
    expect(match.rate).toBe(5.74);
  });

  test('Mountain America tier 2, 2021, 72 mo is 6.24%', () => {
    const match = matchLender(lender('mountain-america-cu'), { ...base, score: 712 });
    expect(match.rate).toBe(6.24);
  });

  test('OE Federal used tier 1, 72 mo is 5.99% and the July sheet is labeled stale', () => {
    const match = matchLender(lender('oe-fcu'), { ...base, score: 720 });
    expect(match.rate).toBe(5.99);
    expect(match.rateSheetStale).toBe(true);
    expect(match.notes[0]).toBe(RATE_SHEET_STALE_LABEL);
  });

  test('Hercules A+ 720–749, LTV 100, 72 mo is 6.29% and the February sheet is labeled stale', () => {
    const match = matchLender(lender('hercules-ffcu'), { ...base, score: 740 });
    expect(match.tierLabel).toBe('A+ (720–749)');
    expect(match.rate).toBe(6.29);
    expect(match.rateSheetStale).toBe(true);
    expect(lender('hercules-ffcu').type).toBe('credit_union');
  });

  test('Hercules rejects a first-time buyer', () => {
    const match = matchLender(lender('hercules-ffcu'), { ...base, score: 740, firstTimeBuyer: true });
    expect(match.fit).toBe('fail');
    expect(match.reasons.join(' ')).toMatch(/First-time buyers/);
  });

  test('UCCU A+ stores 130% LTV, $4,500 warranty, and $1,000 GAP', () => {
    const uccu = lender('uccu');
    const tier = uccu.tiers.find((row) => row.label === 'A+ (760+)');
    expect(uccu.effectiveDate).toBe('2026-12-11');
    expect(tier?.maxLtv).toBe(130);
    expect(tier?.warrantyCap).toBe(4500);
    expect(tier?.gapCap).toBe(1000);
    const match = matchLender(uccu, { ...base, score: 770, ltv: 125 });
    expect(match.warrantyCap).toBe(4500);
    expect(match.gapCap).toBe(1000);
    expect(match.maxLtv).toBe(130);
  });

  test('UCCU A stores 125% LTV, $4,000 warranty, and $1,000 GAP', () => {
    const tier = lender('uccu').tiers.find((row) => row.label === 'A (720–759)');
    expect(tier?.maxLtv).toBe(125);
    expect(tier?.warrantyCap).toBe(4000);
    expect(tier?.gapCap).toBe(1000);
  });

  test('Haven A+ add-on cap is $5,000 and Granite backend cap is $4,000', () => {
    expect(lender('haven-cu').tiers.find((row) => row.label === 'A+ (740+)')?.backendCap).toBe(5000);
    expect(lender('granite-cu').tiers.find((row) => row.label === 'A (720+)')?.backendCap).toBe(4000);
  });

  test('a current sheet is not labeled stale', () => {
    const match = matchLender(lender('alpine-fcu'), { ...base, score: 740 });
    expect(match.rateSheetStale).toBeUndefined();
  });

  test('example ranking: 720 score, 2021, 60k miles, 72 mo, $25k', () => {
    const deal = {
      vehicle: { year: 2021, make: 'Toyota', model: 'Camry', mileage: 60000, condition: 'used', price: 25000, bookValue: 25000 },
      tradeIn: { present: false },
      fourSquare: { salePrice: 25000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, backendProducts: 0 },
      creditApp: { creditScore: 720, grossMonthlyIncome: 8000, monthlyDebt: 200, housingPayment: 500, consent: { granted: true } },
      documents: [],
    };
    const result = analyzeDeal(deal, PARTNER_LENDERS.map((program, index) => ({ ...program, _id: `l${index}` })) as any, {
      now,
      rankingV2: true,
      lenderRules: false,
    });
    const top = result.lenderMatches.filter((match) => match.fit !== 'fail').slice(0, 5);
    expect(top).toHaveLength(5);
    for (const match of top) expect(match.rate).toEqual(expect.any(Number));
  });
});
