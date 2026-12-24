/**
 * Deal Builder ranking v2: backend room, payment, DTI caps, missing book value.
 */
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { dealBuilderRankingV2Enabled } from '../../src/services/dealDesk/flags';
import { applyTrackRecords, TRACK_RECORD_MIN_SAMPLE, TRACK_RECORD_RATE_NUDGE, trackRecordNudge } from '../../src/services/dealDesk/approvalAccuracy';
import { FM_LENDER_SEEDS } from '../../src/services/dealDesk/fmLenderRules';
import {
  backendTargetFromEnv,
  BOOK_VALUE_MISSING_MESSAGE,
  DEFAULT_BACKEND_TARGET,
  DTI_UNKNOWN_MESSAGE,
  dollarBackendHeadroom,
  dtiOverCapReason,
  lendersMissingDtiCaps,
  programHasDtiCap,
  trackRecordRateDelta,
} from '../../src/services/dealDesk/rankingV2';

const now = new Date('2026-11-20T00:00:00Z');
const FACTORS = ['eligibility', 'headroom', 'payment', 'rate', 'track record nudge', 'fit'];

function deal(over: Record<string, unknown> = {}) {
  return {
    vehicle: { year: 2022, mileage: 30000, condition: 'used' as const, price: 15000, bookValue: 20000 },
    tradeIn: { present: false },
    fourSquare: { salePrice: 15000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, backendProducts: 0 },
    creditApp: {
      creditScore: 720,
      grossMonthlyIncome: 8000,
      monthlyDebt: 200,
      housingPayment: 500,
      consent: { granted: true },
      creditScoreSource: 'bureau' as const,
    },
    documents: [] as { kind: string }[],
    ...over,
  };
}

function lender(partial: Record<string, unknown>) {
  return {
    _id: partial._id || partial.name,
    type: 'credit_union',
    active: true,
    minScore: 0,
    maxTerm: 72,
    ...partial,
  };
}

describe('ranking v2 flag and backend target', () => {
  test('stays on unless the env value explicitly turns it off', () => {
    const prev = process.env.DEAL_BUILDER_RANKING_V2;
    try {
      delete process.env.DEAL_BUILDER_RANKING_V2;
      expect(dealBuilderRankingV2Enabled()).toBe(true);
      process.env.DEAL_BUILDER_RANKING_V2 = '';
      expect(dealBuilderRankingV2Enabled()).toBe(true);
      for (const off of ['false', '0', 'off', 'no', 'NO']) {
        process.env.DEAL_BUILDER_RANKING_V2 = off;
        expect(dealBuilderRankingV2Enabled()).toBe(false);
      }
    } finally {
      if (prev === undefined) delete process.env.DEAL_BUILDER_RANKING_V2;
      else process.env.DEAL_BUILDER_RANKING_V2 = prev;
    }
  });

  test('backend package target defaults to $4,750 and reads DEAL_BUILDER_BACKEND_TARGET', () => {
    expect(DEFAULT_BACKEND_TARGET).toBe(4750);
    expect(backendTargetFromEnv({} as NodeJS.ProcessEnv)).toBe(4750);
    expect(backendTargetFromEnv({ DEAL_BUILDER_BACKEND_TARGET: '' } as NodeJS.ProcessEnv)).toBe(4750);
    expect(backendTargetFromEnv({ DEAL_BUILDER_BACKEND_TARGET: '$5,000' } as NodeJS.ProcessEnv)).toBe(5000);
    expect(backendTargetFromEnv({ DEAL_BUILDER_BACKEND_TARGET: 'nope' } as NodeJS.ProcessEnv)).toBe(4750);
    expect(dollarBackendHeadroom(125, 20000, 15000)).toBe(10000);
    expect(dollarBackendHeadroom(undefined, 20000, 15000)).toBeNull();
    expect(dollarBackendHeadroom(125, 0, 15000)).toBeNull();
  });
});

describe('backend room outranks a higher max LTV', () => {
  const roomy = lender({
    _id: 'roomy',
    name: 'Roomy CU',
    maxLtv: 130,
    maxTerm: 72,
    rateTiers: [{ minScore: 0, rate: 6 }],
  });
  const tightCheap = lender({
    _id: 'tight',
    name: 'Tight CU',
    maxLtv: 150,
    maxTerm: 36,
    rateTiers: [{ minScore: 0, rate: 4 }],
  });

  test('two lenders with package room rank by lowest payment, not lowest rate or highest max LTV', () => {
    const on = analyzeDeal(deal(), [tightCheap, roomy] as any, { now, rankingV2: true, lenderRules: false });
    const tight = on.lenderMatches.find((match) => match.name === 'Tight CU')!;
    const wide = on.lenderMatches.find((match) => match.name === 'Roomy CU')!;
    expect(tight.maxLtv).toBe(150);
    expect(wide.maxLtv).toBe(130);
    expect(tight.rate).toBe(4);
    expect(wide.rate).toBe(6);
    expect(wide.payment!).toBeLessThan(tight.payment!);
    expect(tight.hasBackendRoom).toBe(true);
    expect(wide.hasBackendRoom).toBe(true);
    expect(on.lenderMatches.map((match) => match.name)).toEqual(['Roomy CU', 'Tight CU']);
    expect(on.backendTarget).toBe(4750);
    expect(on.amountFinancedBeforeBackend).toBe(15000);
    expect(wide.backendHeadroom).toBe(11000);
    for (const match of on.lenderMatches) {
      expect(match.rankingExplain?.map((factor) => factor.factor)).toEqual(FACTORS);
    }

    const off = analyzeDeal(deal(), [tightCheap, roomy] as any, { now, rankingV2: false, lenderRules: false });
    expect(off.lenderMatches.map((match) => match.name)).toEqual(['Tight CU', 'Roomy CU']);
    expect(off.warnings).toBeUndefined();
    expect(off.lenderMatches[0].rankingExplain).toBeUndefined();
  });

  test('backend products are removed before headroom is measured', () => {
    const withBackend = deal({
      fourSquare: { salePrice: 15000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, backendProducts: 2000 },
    });
    const result = analyzeDeal(withBackend, [roomy] as any, { now, rankingV2: true, lenderRules: false });
    expect(result.amountFinanced).toBe(17000);
    expect(result.amountFinancedBeforeBackend).toBe(15000);
    // 130% of a $20,000 book is $26,000. Room is measured from the $15,000 before backend, not the $17,000 financed.
    expect(result.lenderMatches[0].backendHeadroom).toBe(11000);
  });

  test('a custom target can pull a lender out of the payment group', () => {
    const highTarget = analyzeDeal(deal(), [tightCheap, roomy] as any, { now, rankingV2: true, lenderRules: false, backendTarget: 12000 });
    // Roomy has $11,000 of room and Tight has $15,000. Only Tight clears $12,000, so the
    // payment contest does not open and the larger headroom wins.
    expect(highTarget.lenderMatches.map((match) => match.name)).toEqual(['Tight CU', 'Roomy CU']);
    expect(highTarget.lenderMatches[0].hasBackendRoom).toBe(true);
    expect(highTarget.lenderMatches[1].hasBackendRoom).toBe(false);
  });

  test('when nobody has package room, the most headroom wins unless the gap is a near tie', () => {
    const low = lender({ _id: 'low', name: 'Low Room', maxLtv: 115, rateTiers: [{ minScore: 0, rate: 5 }] });
    const near = lender({ _id: 'near', name: 'Near Room', maxLtv: 116, rateTiers: [{ minScore: 0, rate: 11 }] });
    const far = lender({ _id: 'far', name: 'Far Room', maxLtv: 140, rateTiers: [{ minScore: 0, rate: 9 }] });
    const tightDeal = deal({
      vehicle: { year: 2022, mileage: 20000, condition: 'used', price: 22000, bookValue: 20000 },
      fourSquare: { salePrice: 22000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72 },
    });
    const nearTie = analyzeDeal(tightDeal, [near, low] as any, { now, rankingV2: true, lenderRules: false });
    expect(nearTie.lenderMatches[0].backendHeadroom).toBe(1000);
    expect(nearTie.lenderMatches[1].backendHeadroom).toBe(1200);
    expect(nearTie.lenderMatches.map((match) => match.name)).toEqual(['Low Room', 'Near Room']);

    const wide = analyzeDeal(tightDeal, [low, far] as any, { now, rankingV2: true, lenderRules: false });
    expect(wide.lenderMatches.map((match) => match.name)).toEqual(['Far Room', 'Low Room']);
    expect(wide.lenderMatches[0].hasBackendRoom).toBe(true);
    expect(wide.lenderMatches[1].hasBackendRoom).toBe(false);
  });
});

describe('deal 279 shape: Members First over OE Federal at 76.6% LTV', () => {
  test('picks Members First 5.99% over OE Federal 7.99% even though OE allows more LTV', () => {
    const members = PARTNER_LENDERS.find((program) => program.partnerKey === 'members-first-cu')!;
    const oe = PARTNER_LENDERS.find((program) => program.partnerKey === 'oe-fcu')!;
    const structure = deal({
      vehicle: { year: 2022, mileage: 40000, condition: 'used', price: 23961.25, bookValue: 31281 },
      fourSquare: { salePrice: 23961.25, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, backendProducts: 0 },
      creditApp: {
        creditScore: 670,
        grossMonthlyIncome: 10000,
        monthlyDebt: 100,
        housingPayment: 400,
        consent: { granted: true },
        creditScoreSource: 'bureau',
      },
    });
    const result = analyzeDeal(structure, [{ ...members, _id: 'mf' }, { ...oe, _id: 'oe' }] as any, { now, rankingV2: true, lenderRules: false });
    const membersMatch = result.lenderMatches.find((match) => match.partnerKey === 'members-first-cu')!;
    const oeMatch = result.lenderMatches.find((match) => match.partnerKey === 'oe-fcu')!;
    expect(result.ltv).toBe(76.6);
    expect(membersMatch.rate).toBe(5.99);
    expect(oeMatch.rate).toBe(7.99);
    expect(membersMatch.payment!).toBeLessThan(oeMatch.payment!);
    expect(Math.round(oeMatch.payment!)).toBe(420);
    expect(oeMatch.maxLtv!).toBeGreaterThan(membersMatch.maxLtv!);
    expect(membersMatch.hasBackendRoom).toBe(true);
    expect(oeMatch.hasBackendRoom).toBe(true);
    expect(result.lenderMatches.map((match) => match.partnerKey)).toEqual(['members-first-cu', 'oe-fcu']);
    const headroom = membersMatch.rankingExplain?.find((factor) => factor.factor === 'headroom');
    expect(String(headroom?.effect)).toMatch(/ranked with lenders that can hold/);
  });
});

describe('DTI caps', () => {
  const withCaps = PARTNER_LENDERS.filter((program) => programHasDtiCap(program)).map((program) => program.name).sort();
  const missing = lendersMissingDtiCaps(PARTNER_LENDERS).sort();

  test('only caps already written on a rate sheet are treated as known', () => {
    expect(withCaps).toEqual([
      'CPS — Consumer Portfolio Services',
      'Elevate Credit Union',
      'Haven Credit Union (American United FCU)',
    ]);
    expect(missing).toEqual(expect.arrayContaining([
      'Ridgeline Federal Credit Union',
      'OE Federal Credit Union (Operating Engineers No. 3)',
      'Members First Credit Union',
      'America First Credit Union',
      'Mountain America Credit Union',
      'Cyprus Credit Union',
    ]));
    expect(missing).toHaveLength(PARTNER_LENDERS.length - withCaps.length);
    expect(programHasDtiCap(PARTNER_LENDERS.find((program) => program.partnerKey === 'ridgeline-fcu'))).toBe(false);
    expect(programHasDtiCap(PARTNER_LENDERS.find((program) => program.partnerKey === 'uccu'))).toBe(false);
  });

  test('75% DTI does not suggest Ridgeline when its cap is below 75', () => {
    const ridgeline = PARTNER_LENDERS.find((program) => program.partnerKey === 'ridgeline-fcu')!;
    const other = lender({ _id: 'open', name: 'Open CU', maxLtv: 140, maxDti: 90, rateTiers: [{ minScore: 0, rate: 9.9 }] });
    const heavy = deal({
      vehicle: { year: 2024, mileage: 20000, condition: 'used', price: 20000, bookValue: 26000 },
      fourSquare: { salePrice: 20000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72 },
      creditApp: {
        creditScore: 700,
        grossMonthlyIncome: 4000,
        monthlyDebt: 1800,
        housingPayment: 1000,
        consent: { granted: true },
        creditScoreSource: 'bureau',
      },
    });
    const capped = analyzeDeal(heavy, [{ ...ridgeline, _id: 'ridge', maxDti: 50 }, other] as any, { now, rankingV2: true, lenderRules: false });
    const blocked = capped.doesntQualify?.find((match) => match.partnerKey === 'ridgeline-fcu');
    expect(blocked).toBeTruthy();
    expect(blocked!.dti!).toBeGreaterThanOrEqual(75);
    expect(blocked!.maxDti).toBe(50);
    expect(blocked!.reasons[0]).toMatch(/^DTI [\d.]+% over Ridgeline Federal Credit Union cap 50%$/);
    expect(capped.lenderMatches.find((match) => match.partnerKey === 'ridgeline-fcu')).toBeUndefined();
    expect(capped.lenderMatches.map((match) => match.name)).toEqual(['Open CU']);

    const open = analyzeDeal(heavy, [{ ...ridgeline, _id: 'ridge' }, other] as any, { now, rankingV2: true, lenderRules: false });
    const suggested = open.lenderMatches.find((match) => match.partnerKey === 'ridgeline-fcu');
    expect(suggested?.maxDti).toBe(43);
    expect(suggested?.reasons[0]).toBe('DTI above 43% — case-by-case exception (team guidance (unverified))');
    expect(open.doesntQualify || []).toEqual([]);
    expect(open.lenderMatches.map((match) => match.partnerKey || match.name)).toEqual(['Open CU', 'ridgeline-fcu']);
    expect(open.warnings?.find((warning) => warning.code === 'dti_cap_unknown')).toBeUndefined();
  });

  test('a cap that lives only on the lender rule blocks, and an unknown DTI does not', () => {
    const capped = lender({
      _id: 'rule-cap',
      name: 'Rule Cap CU',
      maxLtv: 140,
      rateTiers: [{ minScore: 0, rate: 6 }],
      eligibilityRule: { maxDti: 40 },
    });
    const heavy = deal({
      creditApp: {
        creditScore: 720,
        grossMonthlyIncome: 4000,
        monthlyDebt: 1800,
        housingPayment: 1000,
        consent: { granted: true },
      },
    });
    const blocked = analyzeDeal(heavy, [capped] as any, { now, rankingV2: true, lenderRules: true });
    expect(blocked.doesntQualify?.[0].reasons[0]).toMatch(/^DTI [\d.]+% over Rule Cap CU cap 40%$/);
    expect(blocked.lenderMatches).toEqual([]);

    const ignored = analyzeDeal(heavy, [capped] as any, { now, rankingV2: true, lenderRules: false });
    expect(ignored.lenderMatches[0].fit).not.toBe('fail');
    expect(ignored.doesntQualify).toBeUndefined();

    const unknown = analyzeDeal(
      deal({ creditApp: { creditScore: 720, consent: { granted: true } } }),
      [lender({ _id: 'cap', name: 'Cap CU', maxLtv: 140, maxDti: 40, rateTiers: [{ minScore: 0, rate: 6 }] })] as any,
      { now, rankingV2: true, lenderRules: false },
    );
    expect(unknown.dti).toBeUndefined();
    expect(unknown.lenderMatches[0].dti).toBeNull();
    expect(unknown.lenderMatches[0].fit).not.toBe('fail');
    expect(unknown.warnings?.find((warning) => warning.code === 'dti_unknown')).toEqual({
      code: 'dti_unknown',
      message: DTI_UNKNOWN_MESSAGE,
    });
    expect(unknown.flags.find((flag) => flag.code === 'dti_unknown')?.message).toBe(DTI_UNKNOWN_MESSAGE);
  });

  test('turning the flag off leaves an over-cap lender in the ranked list', () => {
    const capped = lender({ _id: 'cap', name: 'Cap CU', maxLtv: 140, maxDti: 40, rateTiers: [{ minScore: 0, rate: 6 }] });
    const heavy = deal({
      creditApp: { creditScore: 720, grossMonthlyIncome: 4000, monthlyDebt: 1800, housingPayment: 1000, consent: { granted: true } },
    });
    const off = analyzeDeal(heavy, [capped] as any, { now, rankingV2: false, lenderRules: false });
    expect(off.doesntQualify).toBeUndefined();
    expect(off.lenderMatches[0].fit).toBe('fail');
    expect(off.lenderMatches[0].reasons[0]).toMatch(/DTI .+ over 40% max/);
  });
});

describe('missing book value', () => {
  test('falls back to selling price, warns, and still applies max LTV', () => {
    const high = lender({ _id: 'high', name: 'High LTV', maxLtv: 180, rateTiers: [{ minScore: 0, rate: 8 }] });
    const low = lender({ _id: 'low', name: 'Low LTV', maxLtv: 90, rateTiers: [{ minScore: 0, rate: 5 }] });
    const result = analyzeDeal(
      deal({ vehicle: { year: 2022, mileage: 20000, condition: 'used', price: 18000 } }),
      [high, low] as any,
      { now, rankingV2: true, lenderRules: false },
    );
    // deal() sale price is 15000, amount financed 15000 → 100% of selling price
    expect(result.bookValueUsed).toBeUndefined();
    expect(result.ltvBasis).toBe(15000);
    expect(result.ltvBasisSource).toBe('selling_price');
    expect(result.ltv).toBe(100);
    const warning = result.warnings?.find((item) => item.code === 'book_value_missing');
    expect(warning).toEqual({ code: 'book_value_missing', message: BOOK_VALUE_MISSING_MESSAGE });
    expect(result.flags.find((flag) => flag.code === 'book_value_missing')?.message).toBe(BOOK_VALUE_MISSING_MESSAGE);
    expect(result.flags.find((flag) => flag.code === 'no_book')).toBeUndefined();
    expect(result.lenderMatches.map((match) => match.name)).toEqual(['High LTV']);
    expect(result.lenderMatches[0].ltv).toBe(100);
    expect(result.doesntQualify?.map((match) => match.name)).toEqual(['Low LTV']);
    expect(result.doesntQualify?.[0].fit).toBe('fail');
    expect(result.doesntQualify?.[0].eligibility?.status).toBe('ineligible');
  });
});

describe('track record stays inside the payment ranking', () => {
  test('a full nudge is 0.25 APR and cannot outrank a lower payment', () => {
    const strong = { approvedAsIs: 5, partial: 0, miss: 0, total: 5, sampleSize: 5, avgDeltaDollars: 0, bucket: '<=100' };
    expect(TRACK_RECORD_MIN_SAMPLE).toBe(5);
    expect(TRACK_RECORD_RATE_NUDGE).toBe(0.25);
    expect(trackRecordNudge(strong)).toBe(5);
    expect(trackRecordRateDelta(strong)).toBe(0.25);
    expect(trackRecordRateDelta({ ...strong, sampleSize: 4, approvedAsIs: 4, total: 4 })).toBe(0);

    const index = new Map([['dear|ltv:<=100', strong]]);
    const matches = [
      {
        lenderId: 'dear',
        name: 'Dear',
        fit: 'strong',
        score: 90,
        rate: 5,
        payment: 420,
        rankingVersion: 2 as const,
        rankingRoomMode: true,
        hasBackendRoom: true,
        backendHeadroom: 9000,
        backendTarget: 4750,
        maxLtv: 140,
        maxDti: 50,
        appliedRules: [] as { id: string }[],
      },
      {
        lenderId: 'cheap',
        name: 'Cheap',
        fit: 'strong',
        score: 10,
        rate: 8,
        payment: 394,
        rankingVersion: 2 as const,
        rankingRoomMode: true,
        hasBackendRoom: true,
        backendHeadroom: 6000,
        backendTarget: 4750,
        maxLtv: 115,
        maxDti: 50,
        appliedRules: [] as { id: string }[],
      },
    ];
    const ranked = applyTrackRecords(matches, index as any, 90);
    expect(ranked.map((match) => match.name)).toEqual(['Cheap', 'Dear']);
    const dear = ranked[1].rankingExplain?.find((factor) => factor.factor === 'track record nudge');
    expect(dear?.value).toBe(-0.25);
    expect(String(dear?.effect)).toMatch(/0\.25/);
  });

  test('an equal payment still lets the preference step and the nudged rate break the tie', () => {
    const rule = FM_LENDER_SEEDS.find((seed) => seed.key === 'america_first')!.rule;
    const tied = [
      lender({ name: 'Alpine', maxLtv: 140, rateTiers: [{ minScore: 0, rate: 6.5 }] }),
      lender({
        _id: 'af',
        name: 'America First Credit Union',
        maxLtv: 140,
        rateTiers: [{ minScore: 0, rate: 6.5 }],
        eligibilityRule: rule,
      }),
    ];
    const result = analyzeDeal(
      deal({
        customer: { address: { state: 'UT' } },
        fourSquare: { salePrice: 15000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, isFirstTimeBuyer: true, isIndirect: true },
        creditApp: {
          creditScore: 730,
          grossMonthlyIncome: 8000,
          monthlyDebt: 200,
          housingPayment: 500,
          consent: { granted: true },
          creditScoreSource: 'bureau',
        },
      }),
      tied as any,
      { now, rankingV2: true, lenderRules: true, dealershipState: 'UT' },
    );
    expect(result.lenderMatches.map((match) => match.name)).toEqual(['America First Credit Union', 'Alpine']);

    const boosted = [
      lender({ name: 'Alpine', maxLtv: 140, rateTiers: [{ minScore: 0, rate: 5.24 }] }),
      lender({
        _id: 'af',
        name: 'America First Credit Union',
        maxLtv: 140,
        rateTiers: [{ minScore: 0, rate: 6.5 }],
        eligibilityRule: rule,
      }),
    ];
    const legacy = analyzeDeal(
      deal({
        customer: { address: { state: 'UT' } },
        fourSquare: { salePrice: 15000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, isFirstTimeBuyer: true, isIndirect: true },
      }),
      boosted as any,
      { now, rankingV2: false, lenderRules: true, dealershipState: 'UT' },
    );
    expect(legacy.lenderMatches.map((match) => match.name)).toEqual(['America First Credit Union', 'Alpine']);
  });
});
