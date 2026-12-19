/**
 * Credit-union 43% DTI default, bank guide, and the UCCU rate sheet.
 */
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { matchLender } from '../../src/services/dealDesk/lenderEngine';
import {
  BANK_DTI_WARNING,
  bankDtiPenalty,
  classifyLender,
  CREDIT_UNION_DTI_DEFAULT,
  resolveDtiPolicy,
} from '../../src/services/dealDesk/rankingV2';
import { approvalDtiValidation } from '../../src/services/dealDesk/dtiValidation';

const now = new Date('2026-12-18T00:00:00Z');

function deal(over: Record<string, unknown> = {}) {
  return {
    vehicle: { year: 2021, mileage: 30000, condition: 'used' as const, price: 24000, bookValue: 26000 },
    tradeIn: { present: false },
    fourSquare: { salePrice: 24000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72 },
    creditApp: {
      creditScore: 740,
      grossMonthlyIncome: 8000,
      monthlyDebt: 200,
      housingPayment: 600,
      consent: { granted: true },
      creditScoreSource: 'bureau' as const,
    },
    documents: [] as { kind: string }[],
    ...over,
  };
}

const heavyApp = {
  creditScore: 740,
  grossMonthlyIncome: 4000,
  monthlyDebt: 1800,
  housingPayment: 1000,
  consent: { granted: true },
  creditScoreSource: 'bureau' as const,
};

describe('lender classification and DTI defaults', () => {
  test('the loaded sheets are credit unions except the two finance companies', () => {
    const byKind = { credit_union: [] as string[], bank: [] as string[], finance_company: [] as string[], other: [] as string[] };
    for (const lender of PARTNER_LENDERS) byKind[classifyLender(lender)].push(lender.name);
    expect(byKind.bank).toEqual([]);
    expect(byKind.finance_company.sort()).toEqual(['CPS — Consumer Portfolio Services', 'Global Lending Services']);
    expect(byKind.credit_union).toHaveLength(19);
    expect(byKind.credit_union).toEqual(expect.arrayContaining(['UCCU', 'America First Credit Union', 'Canyon View Credit Union']));
    expect(classifyLender({ name: 'Capital One' })).toBe('bank');
    expect(classifyLender({ name: 'UCCU' })).toBe('credit_union');
  });

  test('documented caps stay, and a credit union with no cap uses 43', () => {
    expect(CREDIT_UNION_DTI_DEFAULT).toBe(43);
    expect(resolveDtiPolicy(PARTNER_LENDERS.find((lender) => lender.partnerKey === 'cps'))).toMatchObject({ cap: 50, mode: 'hard', source: 'rate_sheet' });
    expect(resolveDtiPolicy(PARTNER_LENDERS.find((lender) => lender.partnerKey === 'elevate-cu'))).toMatchObject({ cap: 40, mode: 'hard', source: 'rate_sheet' });
    expect(resolveDtiPolicy(PARTNER_LENDERS.find((lender) => lender.partnerKey === 'haven-cu'), 'A+ (740+)')).toMatchObject({ cap: 45, mode: 'hard', source: 'rate_sheet' });
    expect(resolveDtiPolicy(PARTNER_LENDERS.find((lender) => lender.partnerKey === 'haven-cu'), 'B2 (670–679)')).toMatchObject({ cap: 40, mode: 'hard', source: 'rate_sheet' });
    expect(resolveDtiPolicy(PARTNER_LENDERS.find((lender) => lender.partnerKey === 'uccu'))).toMatchObject({
      cap: 43,
      mode: 'soft',
      source: 'team guidance (unverified)',
    });
    expect(resolveDtiPolicy({ name: 'Capital One', type: 'bank' })).toMatchObject({ cap: null, mode: 'guide', source: 'team guidance (unverified)' });
    expect(resolveDtiPolicy({ name: 'Global Lending Services', type: 'subprime' })).toMatchObject({ cap: null, mode: 'none' });
    expect(resolveDtiPolicy({ name: 'UCCU', type: 'credit_union', maxDti: 45 })).toMatchObject({ cap: 45, mode: 'hard', source: 'rate_sheet' });
  });

  test('bank penalties shrink as the score rises', () => {
    expect(bankDtiPenalty(780)).toBe(1);
    expect(bankDtiPenalty(740)).toBe(2);
    expect(bankDtiPenalty(700)).toBe(4);
    expect(bankDtiPenalty(640)).toBe(8);
    expect(bankDtiPenalty(null)).toBe(8);
  });

  test('approval tracking does not record DTI, and a supplied DTI can still be split at 43', () => {
    const missing = approvalDtiValidation([
      { lenderName: 'UCCU', result: 'approved_as_is' },
      { lenderName: 'UCCU', result: 'declined' },
    ]);
    expect(missing.dtiRecorded).toBe(false);
    expect(missing.lenders).toEqual([]);
    expect(missing.note).toMatch(/do not store DTI/);

    const supplied = approvalDtiValidation([
      { lenderName: 'UCCU', dti: 40, result: 'approved_as_is' },
      { lenderName: 'UCCU', dti: 48, result: 'declined' },
      { lenderName: 'UCCU', dti: 50, result: 'approved_as_is' },
      { lenderName: 'UCCU', dti: 55, result: 'customer_walked' },
    ]);
    expect(supplied.dtiRecorded).toBe(true);
    expect(supplied.lenders).toEqual([
      { lender: 'UCCU', approvedAtOrBelow: 1, declinedAtOrBelow: 0, approvedAbove: 1, declinedAbove: 1 },
    ]);
  });
});

describe('DTI ranking', () => {
  test('a credit union over 43% stays visible and ranks below a lender that fits', () => {
    const lenders = [
      { _id: 'fit', name: 'Fits CU', type: 'credit_union', minScore: 0, maxLtv: 140, maxDti: 90, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 8 }] },
      { _id: 'uccu', name: 'UCCU', type: 'credit_union', minScore: 0, maxLtv: 140, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 5 }] },
    ];
    const result = analyzeDeal(deal({ creditApp: heavyApp }), lenders as any, { now, rankingV2: true, lenderRules: false });
    expect(result.lenderMatches.map((match) => match.name)).toEqual(['Fits CU', 'UCCU']);
    const uccu = result.lenderMatches[1];
    expect(uccu.dti!).toBeGreaterThan(43);
    expect(uccu.maxDti).toBe(43);
    expect(uccu.fit).toBe('stretch');
    expect(uccu.reasons[0]).toBe('DTI above 43% — case-by-case exception (team guidance (unverified))');
    expect(result.doesntQualify || []).toEqual([]);
  });

  test('a bank over 43% is not blocked, and a stronger score is penalized less', () => {
    const bank = { _id: 'bank', name: 'Capital One', type: 'bank', minScore: 0, maxLtv: 140, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 5 }] };
    const creditUnion = { _id: 'cu', name: 'Fits CU', type: 'credit_union', minScore: 0, maxLtv: 140, maxDti: 90, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 9 }] };
    const strong = analyzeDeal(deal({ creditApp: { ...heavyApp, creditScore: 780 } }), [bank, creditUnion] as any, { now, rankingV2: true, lenderRules: false });
    const weak = analyzeDeal(deal({ creditApp: { ...heavyApp, creditScore: 640 } }), [bank, creditUnion] as any, { now, rankingV2: true, lenderRules: false });
    const strongBank = strong.lenderMatches.find((match) => match.name === 'Capital One')!;
    const weakBank = weak.lenderMatches.find((match) => match.name === 'Capital One')!;
    expect(strongBank.fit).not.toBe('fail');
    expect(strongBank.maxDti).toBeNull();
    expect(strongBank.reasons).toContain(BANK_DTI_WARNING);
    expect(strong.lenderMatches.map((match) => match.name)).toEqual(['Fits CU', 'Capital One']);
    expect((strongBank as { dtiPenalty?: number }).dtiPenalty).toBe(1);
    expect((weakBank as { dtiPenalty?: number }).dtiPenalty).toBe(8);
    expect(strong.doesntQualify || []).toEqual([]);
  });

  test('a finance company with no cap is left uncapped', () => {
    const finance = { _id: 'fin', name: 'Example Finance', type: 'subprime', minScore: 0, maxLtv: 140, maxTerm: 72, rateTiers: [{ minScore: 0, rate: 12 }] };
    const result = analyzeDeal(deal({ creditApp: heavyApp }), [finance] as any, { now, rankingV2: true, lenderRules: false });
    expect(result.lenderMatches[0].maxDti).toBeNull();
    expect(result.lenderMatches[0].reasons.join(' ')).not.toMatch(/case-by-case|needs strong credit/);
    expect(result.warnings?.some((warning) => warning.code === 'dti_cap_unknown')).toBe(true);
  });
});

describe('UCCU rate sheet', () => {
  const uccu = PARTNER_LENDERS.find((lender) => lender.partnerKey === 'uccu')!;

  test('740, 2021, 72 months prices the A tier at 5.99% on the 120% row', () => {
    const priced = matchLender(uccu, {
      score: 740,
      vehicleYear: 2021,
      mileage: 30000,
      condition: 'used',
      amountFinanced: 24000,
      ltv: 100,
      term: 72,
      income: 8000,
      monthlyDebt: 200,
      housingPayment: 600,
      now,
    });
    expect(priced.fit).not.toBe('fail');
    expect(priced.tierLabel).toBe('A (720–759)');
    expect(priced.rate).toBe(5.99);
    expect(priced.maxLtv).toBe(120);
    expect(priced.term).toBe(72);
  });

  test('a 2016 model adds 1.50% at 72 months, and the sheet ranks in Deal Builder', () => {
    const older = matchLender(uccu, {
      score: 740,
      vehicleYear: 2016,
      mileage: 30000,
      condition: 'used',
      amountFinanced: 24000,
      ltv: 100,
      term: 72,
      now,
    });
    expect(older.rate).toBe(7.49);

    const result = analyzeDeal(deal(), PARTNER_LENDERS.map((lender, index) => ({ ...lender, _id: `l${index}` })) as any, {
      now,
      rankingV2: true,
      lenderRules: false,
    });
    const ranked = result.lenderMatches.find((match) => match.partnerKey === 'uccu');
    expect(ranked).toBeTruthy();
    expect(ranked!.fit).not.toBe('fail');
    expect(ranked!.rate).toBe(5.99);
    expect(ranked!.maxDti).toBe(43);
    expect(uccu.notes?.join(' ')).toMatch(/Subprime program \(rates not printed\)/);
    expect(uccu.notes?.join(' ')).toMatch(/College grad program/);
  });
});
