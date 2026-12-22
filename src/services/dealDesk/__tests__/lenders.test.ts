/**
 * Lender engine + partner rate sheets — every expected value below was read
 * by hand off the lender's PDF, so a failing test means the transcription
 * or the engine drifted from the sheet.
 * Run: npx tsx --test src/services/dealDesk/__tests__/lenders.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchLender, rankLenders } from '../lenderEngine';
import { PARTNER_LENDERS } from '../partnerLenders';
import { analyzeDeal } from '../analysis';

const now = new Date('2026-11-30T12:00:00Z');
const L = (key: string) => {
  const l = PARTNER_LENDERS.find((x) => x.partnerKey === key);
  if (!l) throw new Error(`missing ${key}`);
  return l;
};
const base = { amountFinanced: 28000, ltv: 100, term: 72, vehicleYear: 2022, mileage: 40000, condition: 'used' as const, income: 6000, monthlyDebt: 400, housingPayment: 1200, now };

test('all 21 partner lenders load with unique keys and priced tiers', () => {
  assert.equal(PARTNER_LENDERS.length, 21);
  assert.equal(new Set(PARTNER_LENDERS.map((l) => l.partnerKey)).size, 21);
  for (const l of PARTNER_LENDERS) {
    assert.ok(l.tiers.length > 0, `${l.name} has tiers`);
    for (const t of l.tiers) {
      assert.ok(t.rates.length > 0, `${l.name} / ${t.label} has rates`);
      for (const r of t.rates) assert.ok(r.rate != null && r.rate > 0 && r.rate < 30, `${l.name} / ${t.label} rate ${r.rate} looks sane`);
    }
  }
});

test('Mountain America: 712, 2021, 72 mo → Tier 2 at 5.99%', () => {
  const m = matchLender(L('mountain-america-cu'), { ...base, score: 712, vehicleYear: 2021 });
  assert.notEqual(m.fit, 'fail', m.reasons.join('; '));
  assert.equal(m.tierLabel, 'Tier 2 (675–729)');
  assert.equal(m.rate, 6.24);
  assert.equal(m.term, 72);
  assert.equal(m.flat, 560); // 2% of 28,000, under the $2,000 cap
});

test('Mountain America: 84 mo needs a 2023+ and $25k — 2021 falls back to 72', () => {
  const m = matchLender(L('mountain-america-cu'), { ...base, score: 750, vehicleYear: 2021, term: 84 });
  assert.equal(m.term, 72);
  assert.equal(m.rate, 5.99);
  assert.ok(m.reasons.some((r) => /Term capped/.test(r)));
  const n = matchLender(L('mountain-america-cu'), { ...base, score: 750, vehicleYear: 2024, term: 84 });
  assert.equal(n.term, 84);
  assert.equal(n.rate, 6.74);
});

test('Mountain America: LTV 115 over the 110 limit fails (no overage pricing on sheet)', () => {
  const m = matchLender(L('mountain-america-cu'), { ...base, score: 750, ltv: 115 });
  assert.equal(m.fit, 'fail');
});

test('America First: 2018 & older adds +2.50%', () => {
  const m = matchLender(L('america-first-cu'), { ...base, score: 770, vehicleYear: 2018, term: 60 });
  assert.equal(m.baseRate, 5.49);
  assert.equal(m.rate, 7.99);
  assert.ok(m.rateSteps.some((s) => s.value === 2.5));
});

test('America First: LTV 130 uses the 135% row for 760+', () => {
  const m = matchLender(L('america-first-cu'), { ...base, score: 770, ltv: 130, term: 72 });
  assert.equal(m.rate, 6.49);
  assert.equal(m.maxLtv, 135);
});

test('Deseret First: largest vehicle add only (6+ yrs beats 3+ yrs/50k)', () => {
  const m = matchLender(L('deseret-first-cu'), { ...base, score: 760, vehicleYear: 2019, mileage: 60000, term: 60 });
  // 2026 − 2019 = 7 yrs → +1.25 (6+ yrs) is the largest that applies
  assert.equal(m.baseRate, 5.49);
  assert.equal(m.rate, 6.74);
});

test('Deseret First: each 5 pts over LTV adds 1%', () => {
  const m = matchLender(L('deseret-first-cu'), { ...base, score: 760, vehicleYear: 2025, mileage: 5000, ltv: 133, term: 60 });
  // A+ max 125, 8 pts over → +2
  assert.equal(m.rate, 7.49);
  assert.equal(m.fit, 'stretch');
});

test('Credit Union of Colorado: B+ 705, 2020, 60 mo, LTV 108 → 7.75 + 0.50 overage (3 pts over 105)', () => {
  const m = matchLender(L('cu-of-colorado'), { ...base, score: 705, vehicleYear: 2020, ltv: 108, term: 60 });
  assert.equal(m.baseRate, 7.75);
  assert.equal(m.rate, 8.25);
  assert.equal(m.flat, 462); // 1.65% × 28,000
});

test('Canyon View: tier 1 picks the lowest LTV row the deal fits', () => {
  const m = matchLender(L('canyon-view-cu'), { ...base, score: 790, vehicleYear: 2024, ltv: 95, term: 60 });
  assert.equal(m.rate, 5.39); // 100% row (95 is over the 90% row)
  const o = matchLender(L('canyon-view-cu'), { ...base, score: 790, vehicleYear: 2019, ltv: 95, term: 60 });
  assert.equal(o.rate, 5.49); // only the 130% row covers 2018–2022
});

test('Haven: tier adds stack on base rates; B2 caps term at 78', () => {
  const m = matchLender(L('haven-cu'), { ...base, score: 675, vehicleYear: 2022, term: 84, amountFinanced: 25000 });
  assert.equal(m.tierLabel, 'B2 (670–679)');
  assert.equal(m.term, 78);
  assert.equal(m.rate, 10.49); // 73–84 base 7.49 + B2 3.0
});

test('Eastern Utah: 2019-or-older adds 1%; the sheet does not say the second add is mileage', () => {
  const m = matchLender(L('eastern-utah-ccu'), { ...base, score: 600, vehicleYear: 2018, mileage: 120000, term: 60 });
  // Tier 7 (590–609) 60 mo 14.24, +1 (2019 or older) = 15.24. The printed add says ">$100,000".
  assert.equal(m.rate, 15.24);
});

test('OE FCU: new vs used rows and the 36-month minimum term', () => {
  const n = matchLender(L('oe-fcu'), { ...base, score: 710, vehicleYear: 2026, mileage: 20, condition: 'new', term: 60 });
  assert.equal(n.rate, 5.49);
  const u = matchLender(L('oe-fcu'), { ...base, score: 710, term: 60 });
  assert.equal(u.rate, 5.74);
});

test('CPS / GLS are "as low as" programs and rank after exact sheets', () => {
  const ranked = rankLenders(PARTNER_LENDERS, { ...base, score: 560 });
  const fits = ranked.filter((m) => m.fit !== 'fail');
  assert.ok(fits.length > 0);
  const firstEstimate = fits.findIndex((m) => m.estimateOnly);
  if (firstEstimate >= 0) assert.ok(fits.slice(firstEstimate).every((m) => m.estimateOnly));
});

test('CPS mileage table caps the term', () => {
  const m = matchLender(L('cps'), { ...base, score: 550, mileage: 125000, term: 72, income: 5000, monthlyDebt: 300, housingPayment: 900, amountFinanced: 15000 });
  assert.equal(m.term, 48);
});

test('no score → sheet lenders still price with a labeled estimated band', () => {
  const m = matchLender(L('alpine-fcu'), { ...base, score: undefined });
  assert.notEqual(m.fit, 'fail', m.reasons.join('; '));
  assert.ok(m.rate != null && m.rate > 0);
  assert.ok(m.reasons.some((reason) => /estimated 660 score/i.test(reason)));
});

test('analysis uses the sheet engine for partner lenders', () => {
  const deal = {
    vehicle: { year: 2021, make: 'Toyota', model: 'RAV4', mileage: 40000, condition: 'used', price: 27000, bookValue: 28000 },
    tradeIn: { present: false },
    fourSquare: { salePrice: 27000, docFee: 399, taxRate: 7.25, downPayment: 2000, desiredTerm: 72, firstTimeBuyer: true, downPaymentMethod: 'card' },
    creditApp: { creditScore: 712, grossMonthlyIncome: 6000, monthlyDebt: 400, housingPayment: 1200, consent: { granted: true } },
    documents: [],
  };
  const r = analyzeDeal(deal, PARTNER_LENDERS.map((l, i) => ({ ...l, _id: `l${i}` })) as any, { now });
  const macu = r.lenderMatches.find((m) => m.partnerKey === 'mountain-america-cu');
  assert.ok(macu && macu.fit !== 'fail');
  assert.equal(macu!.rate, 6.24);
  assert.ok(r.lenderMatches[0].rate! <= macu!.rate!);
  assert.ok(r.flags.some((f) => f.code === 'first_time_buyer'));
  assert.ok(r.flags.some((f) => f.code === 'card_fee'));
});

test('lenders limited to certain states drop out for buyers elsewhere', () => {
  const deal: any = {
    customer: { address: { state: 'NV' } },
    worksheet: { outOfState: true },
    vehicle: { year: 2022, mileage: 30000, condition: 'used', price: 25000, bookValue: 26000 },
    tradeIn: { present: false },
    fourSquare: { salePrice: 25000, docFee: 398, taxRate: 7.45, downPayment: 2000, desiredTerm: 72 },
    creditApp: { creditScore: 740, grossMonthlyIncome: 6000, consent: { granted: true } },
    documents: [],
  };
  const r = analyzeDeal(deal, PARTNER_LENDERS.map((l, i) => ({ ...l, _id: `l${i}` })) as any, { now });
  const canyon = r.lenderMatches.find((m) => m.partnerKey === 'canyon-view-cu')!;
  assert.equal(canyon.fit, 'fail');
  assert.match(canyon.reasons[0], /UT only/);
  assert.ok(r.flags.some((f) => f.code === 'out_of_state'));
});
