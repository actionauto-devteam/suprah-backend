/**
 * Deal Builder lender eligibility.
 * The example rule below is not a real lender program and is never seeded.
 */
import { PARTNER_LENDERS } from '../../src/services/dealDesk/partnerLenders';
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import {
  EMPTY_LENDER_ELIGIBILITY_RULE,
  evaluateLenderEligibility,
  expandRuleSet,
  lenderEligibilityEnabled,
  lenderRuleBodySchema,
  lenderRuleCreateSchema,
  lenderRuleWrite,
  mirrorFirstTimeBuyer,
  readDealFacts,
  toLenderRuleDTO,
  type LenderEligibilityRule,
} from '../../src/services/dealDesk/lenderEligibility';
import { FM_LENDER_SEEDS, fmRulesToInsert, matchFmLenderSeed } from '../../src/services/dealDesk/fmLenderRules';
import { draftLenderRuleSuggestion } from '../../src/services/dealDesk/lenderRuleSuggestions';
import { toFmNoteDTO } from '../../src/services/dealDesk/lenderRuleLookup';

const now = new Date('2026-11-20T00:00:00Z');

// These cases cover program rules. Membership ranking is covered in cuMembership.test.ts.
process.env.DEAL_BUILDER_CU_MEMBERSHIP = 'false';

/**
 * EXAMPLE ONLY — not a real lender's guidelines and not seeded.
 * Shows every field an admin can save. Behavior tests below use one
 * slice at a time so a failure points at that limit.
 */
const EXAMPLE_ONLY_RULE: LenderEligibilityRule = {
  shortName: 'Alpine',
  membershipRequired: true,
  membershipRequirement: 'Example membership text — not a real credit union rule',
  geographicEligibility: 'Example counties — not a real lending area',
  states: ['UT'],
  employerEligibility: 'Example employer group — not a real program',
  employers: ['Example Employer'],
  requirement: 'Example free-text requirement — not a real program',
  firstTimeBuyer: { direct: true, indirect: false },
  minEmploymentMonths: 6,
  minResidenceMonths: 6,
  minCreditHistoryMonths: 24,
  minScore: 640,
  maxTerm: 72,
  maxLtv: 120,
  maxMileage: 100000,
  minModelYear: 2016,
};

const deal = (over: Record<string, unknown> = {}) => ({
  customer: { address: { state: 'UT' } },
  vehicle: { year: 2022, make: 'Toyota', model: 'RAV4', mileage: 40000, condition: 'used' as const, price: 25000, bookValue: 25000 },
  tradeIn: { present: false },
  fourSquare: { salePrice: 25000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72, isFirstTimeBuyer: true, isIndirect: true },
  creditApp: {
    creditScore: 730,
    grossMonthlyIncome: 6000,
    monthlyDebt: 200,
    housingPayment: 800,
    employmentMonths: 24,
    residenceMonths: 24,
    creditHistoryMonths: 60,
    creditUnionMember: true,
    employer: 'Example Employer',
    consent: { granted: true },
  },
  documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }, { kind: 'proof_income' }],
  ...over,
});

const alpine = {
  _id: 'a',
  name: 'Alpine',
  type: 'credit_union',
  minScore: 600,
  maxLtv: 140,
  maxTerm: 84,
  rateTiers: [{ minScore: 600, rate: 5.24 }],
};
const other = {
  _id: 'b',
  name: 'Other Bank',
  type: 'bank',
  minScore: 600,
  maxLtv: 140,
  maxTerm: 84,
  rateTiers: [{ minScore: 600, rate: 6.5 }],
};

const ftbBan: LenderEligibilityRule = { shortName: 'Alpine', firstTimeBuyer: { direct: true, indirect: false } };

describe('lender eligibility flag', () => {
  test('stays on unless the env value explicitly turns it off', () => {
    expect(lenderEligibilityEnabled({} as NodeJS.ProcessEnv)).toBe(true);
    expect(lenderEligibilityEnabled({ DEAL_BUILDER_LENDER_RULES: '' } as NodeJS.ProcessEnv)).toBe(true);
    expect(lenderEligibilityEnabled({ DEAL_BUILDER_LENDER_RULES: 'true' } as NodeJS.ProcessEnv)).toBe(true);
    expect(lenderEligibilityEnabled({ DEAL_BUILDER_LENDER_RULES: '1' } as NodeJS.ProcessEnv)).toBe(true);
    for (const off of ['false', '0', 'off', 'no', 'NO']) {
      expect(lenderEligibilityEnabled({ DEAL_BUILDER_LENDER_RULES: off } as NodeJS.ProcessEnv)).toBe(false);
    }
  });

  test('an empty rule and a missing rule are eligible', () => {
    const facts = readDealFacts(deal());
    expect(evaluateLenderEligibility(EMPTY_LENDER_ELIGIBILITY_RULE, facts, 'Alpine')).toEqual({ status: 'eligible', reasons: [] });
    expect(evaluateLenderEligibility(undefined, facts, 'Alpine')).toEqual({ status: 'eligible', reasons: [] });
    expect(evaluateLenderEligibility({ active: false, firstTimeBuyer: { indirect: false } }, facts, 'Alpine').status).toBe('eligible');
  });
});

describe('deal facts', () => {
  test('reads first-time buyer from either field and credit age from either name', () => {
    expect(readDealFacts({ fourSquare: { firstTimeBuyer: true } }).isFirstTimeBuyer).toBe(true);
    expect(readDealFacts({ fourSquare: { isFirstTimeBuyer: false } }).isFirstTimeBuyer).toBe(false);
    expect(readDealFacts({ creditApp: { isFirstTimeBuyer: true } }).isFirstTimeBuyer).toBe(true);
    expect(readDealFacts({ fourSquare: { firstTimeBuyer: false }, creditApp: { isFirstTimeBuyer: true } }).isFirstTimeBuyer).toBe(true);
    expect(readDealFacts({}).isFirstTimeBuyer).toBeUndefined();
    expect(readDealFacts({ fourSquare: { isIndirect: false } }).isIndirect).toBe(false);
    expect(readDealFacts({ creditApp: { creditAgeMonths: 18 } }).creditHistoryMonths).toBe(18);
    expect(readDealFacts({ customer: { address: { state: 'Utah' } } }).state).toBe('UT');
    expect(readDealFacts({ creditApp: { address: { state: 'Nevada' } } }).state).toBe('NV');
    expect(readDealFacts({ creditApp: { state: 'ID' } }).state).toBe('ID');
    expect(readDealFacts({ customer: { address: { state: 'UT' } }, creditApp: { state: 'NV' } }).state).toBe('UT');
  });

  test('saving either first-time buyer name fills the other', () => {
    const fromOld: Record<string, unknown> = { 'fourSquare.firstTimeBuyer': true };
    mirrorFirstTimeBuyer(fromOld);
    expect(fromOld['fourSquare.isFirstTimeBuyer']).toBe(true);
    const fromNew: Record<string, unknown> = { 'fourSquare.isFirstTimeBuyer': false };
    mirrorFirstTimeBuyer(fromNew);
    expect(fromNew['fourSquare.firstTimeBuyer']).toBe(false);
  });
});

describe('rule admin payload', () => {
  test('accepts the labeled example and normalizes states', () => {
    expect(lenderRuleBodySchema.parse(EXAMPLE_ONLY_RULE).shortName).toBe('Alpine');
    const id = 'a'.repeat(24);
    expect(lenderRuleCreateSchema.parse({ ...EXAMPLE_ONLY_RULE, lenderId: id }).lenderId).toBe(id);
    expect(lenderRuleCreateSchema.safeParse(EXAMPLE_ONLY_RULE).success).toBe(false);
    expect(lenderRuleBodySchema.safeParse({ minEmploymentMonths: -1 }).success).toBe(false);
    expect(lenderRuleWrite({ states: ['Utah', 'ut'] }).set.states).toEqual(['UT']);
    expect(lenderRuleWrite({ states: ['Not A Place'] }).error).toMatch(/Unknown state/);
    expect(lenderRuleWrite({ residencyStates: ['Utah', 'ut'] }).set.residencyStates).toEqual(['UT']);
    expect(lenderRuleWrite({ residencyStates: ['Not A Place'] }).error).toMatch(/Unknown state/);
    expect(lenderRuleBodySchema.parse({ residencyStates: ['UT'] }).residencyStates).toEqual(['UT']);
    expect(lenderRuleWrite({ firstTimeBuyer: { indirect: false } }).set).toEqual({ 'firstTimeBuyer.indirect': false });
    expect(expandRuleSet({ 'firstTimeBuyer.indirect': false, shortName: 'Alpine' })).toEqual({
      firstTimeBuyer: { indirect: false },
      shortName: 'Alpine',
    });
    expect(lenderRuleWrite({ requirement: null }).unset).toEqual(['requirement']);
    expect(lenderRuleWrite({}).set).toEqual({});
  });
});

describe('analyzeDeal lender rules', () => {
  const pair = (rule?: LenderEligibilityRule) => [{ ...alpine, ...(rule ? { eligibilityRule: rule } : {}) }, other];

  test('flag off ignores saved rules and leaves the payload unchanged', () => {
    const plain = analyzeDeal(deal(), [alpine, other], { now, lenderRules: false });
    const withRule = analyzeDeal(deal(), pair(ftbBan), { now, lenderRules: false });
    expect(JSON.parse(JSON.stringify(withRule))).toEqual(JSON.parse(JSON.stringify(plain)));
    expect(plain.lenderMatches.map((m) => m.name)).toEqual(['Alpine', 'Other Bank']);
    expect(plain.lenderMatches.every((m) => m.eligibility === undefined)).toBe(true);
    expect(plain.doesntQualify).toBeUndefined();
    expect(plain.estRate).toBe(5.24);
  });

  test('EXAMPLE ONLY: an indirect first-time buyer is not ranked to a lender that refuses that program', () => {
    const on = analyzeDeal(deal(), pair(ftbBan), { now, lenderRules: true });
    expect(on.lenderMatches.map((m) => m.name)).toEqual(['Other Bank']);
    expect(on.estRate).toBe(6.5);
    expect(on.doesntQualify).toHaveLength(1);
    expect(on.doesntQualify![0].name).toBe('Alpine');
    expect(on.doesntQualify![0].eligibility).toEqual({
      status: 'ineligible',
      reasons: ["Alpine doesn't take first-time buyers through indirect"],
    });
    expect(on.lenderMatches[0].eligibility).toEqual({ status: 'eligible', reasons: [] });
  });

  test('unknown first-time buyer status keeps the lender, with a confirmation note', () => {
    const d = deal();
    (d.fourSquare as any).isFirstTimeBuyer = undefined;
    const on = analyzeDeal(d, pair(ftbBan), { now, lenderRules: true });
    expect(on.lenderMatches.map((m) => m.name)).toEqual(['Alpine', 'Other Bank']);
    const alpineMatch = on.lenderMatches[0];
    expect(alpineMatch.eligibility?.status).toBe('unknown');
    expect(alpineMatch.eligibility?.reasons[0]).toBe("Confirm whether the buyer is a first-time buyer — Alpine doesn't take first-time buyers through indirect");
    expect(alpineMatch.notes?.[0]).toBe(alpineMatch.eligibility?.reasons[0]);
    expect(on.doesntQualify).toEqual([]);
    expect(on.estRate).toBe(5.24);
  });

  test('a direct first-time buyer still qualifies when only indirect is banned', () => {
    const d = deal();
    (d.fourSquare as any).isIndirect = false;
    const on = analyzeDeal(d, pair(ftbBan), { now, lenderRules: true });
    expect(on.lenderMatches[0].name).toBe('Alpine');
    expect(on.lenderMatches[0].eligibility?.status).toBe('eligible');
    expect(on.doesntQualify).toEqual([]);
  });

  test('missing channel is a confirmation, not a hard fail', () => {
    const d = deal();
    delete (d.fourSquare as any).isIndirect;
    const on = analyzeDeal(d, pair(ftbBan), { now, lenderRules: true });
    expect(on.lenderMatches[0].name).toBe('Alpine');
    expect(on.lenderMatches[0].eligibility?.status).toBe('unknown');
    expect(on.lenderMatches[0].eligibility?.reasons[0]).toMatch(/Confirm whether this deal is indirect/);
  });

  test('program limits hard-fail when the deal exceeds them and ask when the fact is missing', () => {
    const limits: LenderEligibilityRule = {
      shortName: 'Alpine',
      minEmploymentMonths: 6,
      minResidenceMonths: 36,
      minCreditHistoryMonths: 24,
      minScore: 700,
      maxTerm: 60,
      maxLtv: 90,
      maxMileage: 30000,
      minModelYear: 2023,
    };
    const over = analyzeDeal(deal(), pair(limits), { now, lenderRules: true });
    const reasons = over.doesntQualify?.find((m) => m.name === 'Alpine')?.eligibility?.reasons.join(' | ') || '';
    expect(over.lenderMatches.map((m) => m.name)).toEqual(['Other Bank']);
    expect(reasons).toMatch(/36 months at the current residence/);
    expect(reasons).toMatch(/max term is 60 months/);
    expect(reasons).toMatch(/max LTV is 90%/);
    expect(reasons).toMatch(/max mileage is 30,000/);
    expect(reasons).toMatch(/2023 or newer/);

    const thin = deal();
    (thin.creditApp as any).employmentMonths = undefined;
    (thin.creditApp as any).residenceMonths = undefined;
    (thin.creditApp as any).creditHistoryMonths = undefined;
    (thin.creditApp as any).creditScore = undefined;
    (thin.vehicle as any).mileage = undefined;
    (thin.vehicle as any).year = undefined;
    (thin.vehicle as any).bookValue = undefined;
    (thin.fourSquare as any).desiredTerm = undefined;
    const asking = analyzeDeal(thin, pair({ shortName: 'Alpine', minEmploymentMonths: 6, maxTerm: 60, maxMileage: 80000 }), { now, lenderRules: true });
    expect(asking.lenderMatches[0].name).toBe('Alpine');
    expect(asking.lenderMatches[0].eligibility?.status).toBe('unknown');
    const notes = asking.lenderMatches[0].eligibility?.reasons.join(' ') || '';
    expect(notes).toMatch(/Confirm time on the job/);
    expect(notes).toMatch(/Confirm the term/);
    expect(notes).toMatch(/Confirm mileage/);
  });

  test('membership, geography, and employer rules', () => {
    const rule: LenderEligibilityRule = {
      shortName: 'Alpine',
      membershipRequired: true,
      states: ['UT'],
      employers: ['Example Employer'],
    };
    const member = analyzeDeal(deal(), pair(rule), { now, lenderRules: true });
    expect(member.lenderMatches[0].eligibility?.status).toBe('eligible');

    const outsider = deal();
    (outsider.customer as any).address = { state: 'NV' };
    (outsider.creditApp as any).creditUnionMember = false;
    (outsider.creditApp as any).employer = 'Someone Else';
    const blocked = analyzeDeal(outsider, pair(rule), { now, lenderRules: true });
    const why = blocked.doesntQualify?.[0].eligibility?.reasons.join(' | ') || '';
    expect(why).toMatch(/buyer is in NV/);
    expect(why).toMatch(/doesn't accept this employer/);

    const unconfirmed = deal();
    (unconfirmed.creditApp as any).creditUnionMember = undefined;
    delete (unconfirmed.customer as any).address;
    (unconfirmed.creditApp as any).employer = undefined;
    const ask = analyzeDeal(unconfirmed, pair({ ...rule, requirement: 'Example free-text requirement — not a real program' }), { now, lenderRules: true });
    expect(ask.lenderMatches[0].name).toBe('Alpine');
    expect(ask.lenderMatches[0].eligibility?.status).toBe('unknown');
    const askWhy = ask.lenderMatches[0].eligibility?.reasons.join(' ') || '';
    expect(askWhy).toMatch(/Confirm the buyer's state/);
    expect(askWhy).toMatch(/Confirm the employer/);
    expect(askWhy).toMatch(/Confirm this requirement/);
  });

  test('follows DEAL_BUILDER_LENDER_RULES when the caller does not override it', () => {
    const prev = process.env.DEAL_BUILDER_LENDER_RULES;
    try {
      delete process.env.DEAL_BUILDER_LENDER_RULES;
      expect(analyzeDeal(deal(), pair(ftbBan), { now }).doesntQualify?.map((m) => m.name)).toEqual(['Alpine']);
      process.env.DEAL_BUILDER_LENDER_RULES = 'off';
      expect(analyzeDeal(deal(), pair(ftbBan), { now }).doesntQualify).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.DEAL_BUILDER_LENDER_RULES;
      else process.env.DEAL_BUILDER_LENDER_RULES = prev;
    }
  });
});

describe('partner rate sheets are not seeded with eligibility rules', () => {
  test('the Alpine sheet still prices, and an example-only rule removes it from the ranking', () => {
    for (const lender of PARTNER_LENDERS) {
      expect((lender as { eligibilityRule?: unknown }).eligibilityRule).toBeUndefined();
    }
    const lenders = PARTNER_LENDERS.map((lender, i) => ({ ...lender, _id: `l${i}` }));
    const off = analyzeDeal(deal(), lenders as any, { now, lenderRules: false });
    const alpineOff = off.lenderMatches.find((m) => m.partnerKey === 'alpine-fcu');
    expect(alpineOff?.fit).not.toBe('fail');
    expect(alpineOff?.eligibility).toBeUndefined();

    const withExample = lenders.map((lender) =>
      lender.partnerKey === 'alpine-fcu' ? { ...lender, eligibilityRule: ftbBan } : lender,
    );
    const stillOff = analyzeDeal(deal(), withExample as any, { now, lenderRules: false });
    expect(JSON.parse(JSON.stringify(stillOff))).toEqual(JSON.parse(JSON.stringify(off)));

    const on = analyzeDeal(deal(), withExample as any, { now, lenderRules: true });
    expect(on.lenderMatches.find((m) => m.partnerKey === 'alpine-fcu')).toBeUndefined();
    expect(on.doesntQualify?.find((m) => m.partnerKey === 'alpine-fcu')?.eligibility?.reasons).toEqual([
      "Alpine doesn't take first-time buyers through indirect",
    ]);
    expect(on.lenderMatches.map((m) => m.partnerKey)).toEqual(
      off.lenderMatches.filter((m) => m.partnerKey !== 'alpine-fcu').map((m) => m.partnerKey),
    );
    expect(on.lenderMatches[0].name).not.toBe('Alpine Federal Credit Union');
  });
});

describe('finance manager defaults', () => {
  const lenders = [
    { _id: 'af', name: 'America First Credit Union' },
    { _id: 'uc', name: 'UCCU' },
    { _id: 'cv', name: 'Canyon View Credit Union' },
    { _id: 'al', name: 'Alpine Federal Credit Union' },
    { _id: 'eu', name: 'Eastern Utah Community Credit Union' },
    { _id: 'ot', name: 'Other Bank' },
  ];

  test('matches the lenders the FMs named and skips everyone else', () => {
    expect(matchFmLenderSeed('America First Credit Union')?.key).toBe('america_first');
    expect(matchFmLenderSeed('UCCU')?.key).toBe('uccu');
    expect(matchFmLenderSeed('Utah Community Credit Union')?.key).toBe('uccu');
    expect(matchFmLenderSeed('Eastern Utah Community Credit Union')).toBeUndefined();
    expect(matchFmLenderSeed('Canyon View Credit Union')?.key).toBe('canyon_view');
    expect(matchFmLenderSeed('Alpine Federal Credit Union')?.key).toBe('alpine');
    expect(matchFmLenderSeed('OE Federal Credit Union (Operating Engineers No. 3)')?.key).toBe('oe_federal');
    expect(matchFmLenderSeed('OE FCU')?.key).toBe('oe_federal');
    expect(matchFmLenderSeed('Other Bank')).toBeUndefined();

    const america = FM_LENDER_SEEDS.find((seed) => seed.key === 'america_first')!.rule;
    expect(america.source).toEqual({ kind: 'fm_note', reference: 'FM notes, Dec 18, 2026' });
    expect(america.membershipRequired).toBe(false);
    expect(america.membershipHow).toMatch(/no separate membership check/);
    expect(america.outOfState).toBe('in_person_only');
    expect(america.firstTimeBuyer?.allowed).toBe(true);
    expect(america.rankingAdjustments?.ftbWithEstablishedCredit).toBeGreaterThan(0);

    const uccu = FM_LENDER_SEEDS.find((seed) => seed.key === 'uccu')!.rule;
    expect(uccu.membershipRequired).toBe(false);
    expect(uccu.outOfState).toBe('allowed');

    const canyon = FM_LENDER_SEEDS.find((seed) => seed.key === 'canyon_view')!.rule;
    expect(canyon.firstTimeBuyer?.allowed).toBe(true);
    expect(canyon.firstTimeBuyer?.establishedCreditRequired).toBe(true);
    expect(canyon.firstTimeBuyer?.minEmploymentMonths).toBeNull();

    const alpine = FM_LENDER_SEEDS.find((seed) => seed.key === 'alpine')!.rule;
    expect(alpine.firstTimeBuyer?.indirect).toBe(false);
    const oe = FM_LENDER_SEEDS.find((seed) => seed.key === 'oe_federal')!.rule;
    expect(oe.shortName).toBe('OE Federal');
    expect(oe.residencyStates).toEqual(['UT']);
    expect(toLenderRuleDTO({ ...oe, _id: 'r', lenderId: 'oe' }).residencyStates).toEqual(['UT']);
    expect(toLenderRuleDTO({ ...canyon, _id: 'r', lenderId: 'cv' }).firstTimeBuyer?.minEmploymentMonths).toBeNull();
  });

  test('seeding is idempotent and only uses lenders that already exist', () => {
    const first = fmRulesToInsert(lenders, []);
    expect(first.map((row) => String(row.lenderId)).sort()).toEqual(['af', 'al', 'cv', 'uc']);
    const second = fmRulesToInsert(lenders, first.map((row) => row.lenderId));
    expect(second).toEqual([]);
    expect(fmRulesToInsert([{ _id: 'x', name: 'Nobody Credit Union' }], [])).toEqual([]);
  });

  test('America First boosts an established first-time buyer and asks when the score is missing', () => {
    const rule = FM_LENDER_SEEDS.find((seed) => seed.key === 'america_first')!.rule;
    const priced = [
      { ...alpine, name: 'Alpine', rateTiers: [{ minScore: 600, rate: 5.24 }] },
      { ...other, _id: 'af', name: 'America First Credit Union', eligibilityRule: rule, rateTiers: [{ minScore: 600, rate: 6.5 }] },
    ];
    const boosted = analyzeDeal(deal(), priced, { now, lenderRules: true, dealershipState: 'UT', rankingV2: true });
    // Both lenders can hold the backend package, so the lower payment (Alpine at 5.24%)
    // ranks first. The America First preference is still recorded and breaks a tie.
    expect(boosted.lenderMatches.map((m) => m.name)).toEqual(['America First Credit Union', 'Alpine']);
    const americaBoost = boosted.lenderMatches.find((m) => m.name === 'America First Credit Union');
    expect(americaBoost?.eligibility?.rankingAdjustment).toBe(rule.rankingAdjustments?.ftbWithEstablishedCredit);
    expect(americaBoost?.eligibility?.info?.join(' ')).toMatch(/prefers first-time buyers with established credit/);
    expect(americaBoost?.eligibility?.info?.join(' ')).toMatch(/no separate membership check/);

    const off = analyzeDeal(deal(), priced, { now, lenderRules: false });
    expect(off.lenderMatches.map((m) => m.name)).toEqual(['America First Credit Union', 'Alpine']);

    const noScore = deal();
    (noScore.creditApp as any).creditScore = undefined;
    const asking = analyzeDeal(noScore, priced, { now, lenderRules: true });
    const america = asking.lenderMatches.find((m) => m.name === 'America First Credit Union');
    expect(america?.eligibility?.status).toBe('unknown');
    expect(america?.eligibility?.reasons.join(' ')).toMatch(/Confirm the credit score/);
    expect(america?.eligibility?.rankingAdjustment).toBeUndefined();
  });

  test('out-of-state rules compare the buyer with the dealership state', () => {
    const rule = FM_LENDER_SEEDS.find((seed) => seed.key === 'america_first')!.rule;
    const lenders = [{ ...other, name: 'America First Credit Union', eligibilityRule: rule }];
    const away = deal();
    (away.customer as any).address = { state: 'NV' };
    const unknownSign = analyzeDeal(away, lenders, { now, lenderRules: true, dealershipState: 'UT' });
    expect(unknownSign.lenderMatches[0].eligibility?.status).toBe('unknown');
    expect(unknownSign.lenderMatches[0].eligibility?.reasons.join(' ')).toMatch(/sign in person/);

    (away.fourSquare as any).signingInPerson = false;
    const refused = analyzeDeal(away, lenders, { now, lenderRules: true, dealershipState: 'Utah' });
    expect(refused.doesntQualify?.[0].eligibility?.reasons.join(' ')).toMatch(/only if they sign in person/);

    (away.fourSquare as any).signingInPerson = true;
    const allowed = analyzeDeal(away, lenders, { now, lenderRules: true });
    expect(allowed.lenderMatches[0].eligibility?.status).toBe('eligible');

    const home = deal();
    const inState = analyzeDeal(home, lenders, { now, lenderRules: true, dealershipState: 'UT' });
    expect(inState.lenderMatches[0].eligibility?.reasons || []).toEqual([]);

    const uccuRule = FM_LENDER_SEEDS.find((seed) => seed.key === 'uccu')!.rule;
    const uccuAway = analyzeDeal(away, [{ ...other, name: 'UCCU', eligibilityRule: uccuRule }], { now, lenderRules: true });
    expect(uccuAway.lenderMatches[0].eligibility?.status).toBe('eligible');
    expect(uccuAway.doesntQualify || []).toEqual([]);
  });

  test('Canyon View keeps a first-time buyer and asks for the unset months and a missing score', () => {
    const rule = FM_LENDER_SEEDS.find((seed) => seed.key === 'canyon_view')!.rule;
    const thin = deal();
    (thin.creditApp as any).creditScore = undefined;
    const result = analyzeDeal(thin, [{ ...alpine, name: 'Canyon View Credit Union', eligibilityRule: rule }], { now, lenderRules: true });
    expect(result.lenderMatches[0].eligibility?.status).toBe('unknown');
    const why = result.lenderMatches[0].eligibility?.reasons.join(' ') || '';
    expect(why).toMatch(/established credit/);
    expect(why).toMatch(/months minimum is not set yet/);
    expect(result.doesntQualify).toEqual([]);
  });

  test('notes travel with the suggestion, and a later suggestion is only a draft', () => {
    const dto = toFmNoteDTO({ _id: 'n1', authorId: 'u1', authorName: 'Dillon Turner', text: 'Prefer established credit', tags: ['ftb'], createdAt: now });
    expect(dto).toMatchObject({ id: 'n1', author: { id: 'u1', name: 'Dillon Turner' }, text: 'Prefer established credit', tags: ['ftb'] });
    const withNotes = analyzeDeal(deal(), [{ ...other, fmNotes: [dto] }], { now, lenderRules: true });
    expect(withNotes.lenderMatches[0].fmNotes).toEqual([dto]);
    const hidden = analyzeDeal(deal(), [{ ...other, fmNotes: [dto] }], { now, lenderRules: false });
    expect(hidden.lenderMatches[0].fmNotes).toBeUndefined();

    expect(
      draftLenderRuleSuggestion({
        lenderId: 'af',
        source: 'fm_note',
        noteIds: ['n1'],
        proposedPatch: { outOfState: 'in_person_only' },
      }),
    ).toEqual({
      status: 'pending',
      source: 'fm_note',
      lenderId: 'af',
      noteIds: ['n1'],
      rateSheet: null,
      proposedPatch: { outOfState: 'in_person_only' },
    });
  });
});

describe('OE Federal Utah residency', () => {
  const oeProgram = PARTNER_LENDERS.find((program) => program.partnerKey === 'oe-fcu')!;
  const rule = FM_LENDER_SEEDS.find((seed) => seed.key === 'oe_federal')!.rule;
  const lenders = () => [
    { ...other, _id: 'bank', name: 'Other Bank' },
    { ...oeProgram, _id: 'oe', eligibilityRule: rule },
  ];

  test('a Utah resident still qualifies for OE Federal', () => {
    const result = analyzeDeal(deal(), lenders() as any, { now, lenderRules: true });
    const oe = result.lenderMatches.find((match) => match.partnerKey === 'oe-fcu' || match.name === oeProgram.name);
    expect(oe).toBeDefined();
    expect(oe?.eligibility).toEqual({ status: 'eligible', reasons: [] });
    expect(result.doesntQualify || []).toEqual([]);
  });

  test('an out-of-state buyer puts OE Federal under Doesn\'t qualify', () => {
    const away = deal();
    (away.customer as any).address = { state: 'NV' };
    const result = analyzeDeal(away, lenders() as any, { now, lenderRules: true });
    expect(result.lenderMatches.find((match) => match.name === oeProgram.name)).toBeUndefined();
    expect(result.doesntQualify).toHaveLength(1);
    expect(result.doesntQualify![0].name).toBe(oeProgram.name);
    expect(result.doesntQualify![0].eligibility).toEqual({
      status: 'ineligible',
      reasons: ['OE Federal lends to Utah residents only'],
    });
    expect(result.lenderMatches.map((match) => match.name)).toEqual(['Other Bank']);
  });

  test('an unknown residence state keeps OE Federal with a labeled warning', () => {
    const unknown = deal();
    delete (unknown.customer as any).address;
    const result = analyzeDeal(unknown, lenders() as any, { now, lenderRules: true });
    const oe = result.lenderMatches.find((match) => match.name === oeProgram.name);
    expect(oe).toBeDefined();
    expect(oe?.eligibility?.status).toBe('unknown');
    expect(oe?.eligibility?.reasons).toEqual(['Confirm Utah residency for OE Federal']);
    expect(oe?.notes?.[0]).toBe('Confirm Utah residency for OE Federal');
    expect(result.doesntQualify || []).toEqual([]);
  });

  test('reads residence from the credit app when the deal address has no state', () => {
    const fromApp = deal();
    delete (fromApp.customer as any).address;
    (fromApp.creditApp as any).address = { state: 'Idaho' };
    const result = analyzeDeal(fromApp, lenders() as any, { now, lenderRules: true });
    expect(result.doesntQualify?.[0].eligibility?.reasons).toEqual(['OE Federal lends to Utah residents only']);
  });

  test('an inactive rule is the existing override and does not exclude OE Federal', () => {
    const away = deal();
    (away.customer as any).address = { state: 'NV' };
    const result = analyzeDeal(away, [
      { ...other, _id: 'bank', name: 'Other Bank' },
      { ...oeProgram, _id: 'oe', eligibilityRule: { ...rule, active: false } },
    ] as any, { now, lenderRules: true });
    const oe = result.lenderMatches.find((match) => match.name === oeProgram.name);
    expect(oe?.eligibility).toEqual({ status: 'eligible', reasons: [] });
    expect(result.doesntQualify || []).toEqual([]);
  });

  test('evaluateLenderEligibility uses the reusable residencyStates option', () => {
    const utah = evaluateLenderEligibility(rule, readDealFacts(deal()), oeProgram.name);
    expect(utah).toEqual({ status: 'eligible', reasons: [] });
    const nevada = evaluateLenderEligibility(rule, { state: 'NV' }, oeProgram.name);
    expect(nevada).toEqual({ status: 'ineligible', reasons: ['OE Federal lends to Utah residents only'] });
    const missing = evaluateLenderEligibility(rule, {}, oeProgram.name);
    expect(missing).toEqual({ status: 'unknown', reasons: ['Confirm Utah residency for OE Federal'] });
  });
});
