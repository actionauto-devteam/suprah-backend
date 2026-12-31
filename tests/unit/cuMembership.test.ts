/**
 * Credit-union membership check for Deal Builder.
 */
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import {
  applyCuMembership,
  applyCuMembershipRanking,
  applyStoredCuMembership,
  cuMembershipEnabled,
  evaluateLenderMembership,
  membershipUseAnywayAllowed,
  readMembershipFacts,
  type MembershipDealFacts,
} from '../../src/services/dealDesk/cuMembership';
import { toDealDetail } from '../../src/services/dealDesk/serialize';
import { utahCountyFromAddress } from '../../src/services/dealDesk/utahCounty';

const lender = (name: string, partnerKey?: string, type = 'credit_union') => ({ name, partnerKey, type });

const facts = (over: Partial<MembershipDealFacts['borrower']> = {}, co?: MembershipDealFacts['coBorrower']): MembershipDealFacts => ({
  borrower: {
    state: 'UT',
    county: 'Utah',
    addressKnown: true,
    currentCreditUnions: [],
    familyCreditUnions: [],
    workCounty: 'Utah',
    employer: 'Acme',
    unionOrSchool: 'None',
    willingToJoinAssociation: false,
    ...over,
  },
  coBorrower: co ?? null,
});

describe('utah county from the tax tables', () => {
  test('Lehi ZIP and city resolve to Utah County', () => {
    expect(utahCountyFromAddress({ city: 'Lehi', state: 'UT' })).toBe('Utah');
    expect(utahCountyFromAddress({ zip: '84043', state: 'UT' })).toBe('Utah');
  });

  test('Salt Lake City resolves to Salt Lake County', () => {
    expect(utahCountyFromAddress({ city: 'Salt Lake City', state: 'UT' })).toBe('Salt Lake');
  });
});

describe('membership status', () => {
  test('qualifies when the borrower lives in a listed county', () => {
    const result = evaluateLenderMembership(lender('Cyprus Credit Union', 'cyprus-cu'), facts({ county: 'Salt Lake', workCounty: 'Salt Lake' }));
    expect(result.status).toBe('qualifies');
    expect(result.path).toBe('Lives in Salt Lake County');
  });

  test('employer path is shown', () => {
    const result = evaluateLenderMembership(
      lender('Members First Credit Union', 'members-first-cu'),
      facts({ county: 'Utah', workCounty: 'Utah', employer: 'Northrop Grumman' }),
    );
    expect(result.status).toBe('qualifies');
    expect(result.path).toBe('Employer: Northrop Grumman');
  });

  test('named current credit union is an existing member', () => {
    const result = evaluateLenderMembership(
      lender('Jordan Credit Union', 'jordan-cu'),
      facts({ county: 'Washington', workCounty: 'Washington', currentCreditUnions: ['Jordan Credit Union'] }),
    );
    expect(result).toMatchObject({ status: 'qualifies', path: 'Existing member' });
  });

  test('family credit union qualifies', () => {
    const result = evaluateLenderMembership(
      lender('Hercules First Federal Credit Union', 'hercules-ffcu'),
      facts({ county: 'Cache', workCounty: 'Cache', familyCreditUnions: ['Hercules'] }),
    );
    expect(result).toMatchObject({ status: 'qualifies', path: 'Family member' });
  });

  test('banks need no membership', () => {
    const result = evaluateLenderMembership(lender('Wells Fargo Auto', undefined, 'bank'), facts());
    expect(result).toMatchObject({ status: 'qualifies', path: 'No membership needed' });
  });

  test('association path shows the name and fee', () => {
    const uccu = evaluateLenderMembership(lender('UCCU', 'uccu'), facts({ willingToJoinAssociation: undefined, currentCreditUnions: undefined, familyCreditUnions: undefined }));
    expect(uccu.status).toBe('association');
    expect(uccu.associationName).toBe('Financial Fitness Association');
    expect(uccu.path).toMatch(/Financial Fitness Association/);

    const cyprus = evaluateLenderMembership(
      lender('Cyprus Credit Union', 'cyprus-cu'),
      facts({ county: 'Utah', workCounty: 'Utah', willingToJoinAssociation: true }),
    );
    expect(cyprus.status).toBe('association');
    expect(cyprus.associationName).toBe('Community Recreation Association');
    expect(cyprus.associationFee).toBe(5);
  });

  test('blank association answer is not treated as no', () => {
    const result = evaluateLenderMembership(
      lender('Haven Credit Union', 'haven-cu'),
      facts({ willingToJoinAssociation: undefined }),
    );
    expect(result.status).toBe('association');
    expect(result.associationFee).toBe(8);
  });

  test('unknown lenders stay confirm', () => {
    expect(evaluateLenderMembership(lender('Ridgeline Federal Credit Union', 'ridgeline-fcu'), facts()).status).toBe('unknown');
    expect(evaluateLenderMembership(lender('Credit Union of Colorado', 'cu-of-colorado'), facts()).path).toBe('Membership: confirm');
    expect(evaluateLenderMembership(lender('Golden West Credit Union'), facts()).status).toBe('unknown');
  });

  test('address-only miss stays confirm, not a hard miss', () => {
    const result = evaluateLenderMembership(
      lender('Members First Credit Union', 'members-first-cu'),
      {
        borrower: { state: 'UT', county: 'Utah', addressKnown: true },
        coBorrower: null,
      },
    );
    expect(result.status).toBe('unknown');
    expect(result.path).toBe('Membership: confirm');
  });

  test('not eligible only when every path is ruled out, and the miss is soft', () => {
    const result = evaluateLenderMembership(
      lender('Granite Credit Union', 'granite-cu'),
      facts({ county: 'Salt Lake', workCounty: 'Salt Lake', currentCreditUnions: ['UCCU'], familyCreditUnions: [] }),
    );
    expect(result.status).toBe('not_eligible');
    expect(result.soft).toBe(true);
  });

  test('co-borrower path counts and is labeled', () => {
    const result = evaluateLenderMembership(
      lender('Cyprus Credit Union', 'cyprus-cu'),
      facts(
        { county: 'Utah', workCounty: 'Utah', currentCreditUnions: [], familyCreditUnions: [], willingToJoinAssociation: false },
        { state: 'UT', county: 'Salt Lake', addressKnown: true, workCounty: 'Salt Lake', currentCreditUnions: [], familyCreditUnions: [], willingToJoinAssociation: false, employer: 'Acme', unionOrSchool: 'None' },
      ),
    );
    expect(result.status).toBe('qualifies');
    expect(result.viaCoBorrower).toBe(true);
    expect(result.path).toMatch(/via co-borrower, confirm with lender/);
  });

  test('generic creditUnionMember true still counts as an existing member', () => {
    const dealFacts = readMembershipFacts({
      customer: { address: { city: 'Logan', state: 'UT', zip: '84321' } },
      creditApp: { creditUnionMember: true, employer: 'Cafe' },
    });
    const result = evaluateLenderMembership(lender('America First Credit Union', 'america-first-cu'), dealFacts);
    expect(result.path).toBe('Existing member');
  });
});

describe('ranking and use anyway', () => {
  test('association ranks below direct paths and unknown keeps its place', () => {
    const ranked = applyCuMembershipRanking([
      { name: 'Unknown CU', membership: { status: 'unknown' as const, path: 'Membership: confirm' } },
      { name: 'Direct CU', membership: { status: 'qualifies' as const, path: 'Lives in Utah County' } },
      { name: 'Assoc CU', membership: { status: 'association' as const, path: 'Financial Fitness Association' } },
      { name: 'Also direct', membership: { status: 'qualifies' as const, path: 'Existing member' } },
      { name: 'Demoted CU', ratesUnverified: true, membership: { status: 'qualifies' as const, path: 'Lives in Salt Lake County' } },
    ]);
    expect(ranked.map((row) => row.name)).toEqual(['Unknown CU', 'Direct CU', 'Also direct', 'Assoc CU', 'Demoted CU']);
  });

  test('unknown membership stays in the ranking', () => {
    const split = applyCuMembership(
      [{ name: 'Ridgeline Federal Credit Union', partnerKey: 'ridgeline-fcu', type: 'credit_union', fit: 'good' }],
      [],
      facts(),
    );
    expect(split.kept).toHaveLength(1);
    expect(split.kept[0].membership?.status).toBe('unknown');
    expect(split.doesntQualify).toHaveLength(0);
  });

  test('soft membership miss can be used anyway unless a program rule already failed', () => {
    expect(membershipUseAnywayAllowed({ membership: { status: 'not_eligible', path: 'Not eligible', soft: true }, eligibility: { status: 'eligible' } })).toBe(true);
    expect(membershipUseAnywayAllowed({ membership: { status: 'not_eligible', path: 'Not eligible', soft: true }, eligibility: { status: 'ineligible' } })).toBe(false);
  });

  test('analyzeDeal attaches membership and does not hide an unknown lender', () => {
    const deal = {
      customer: { address: { city: 'Lehi', state: 'UT', zip: '84043' } },
      vehicle: { year: 2022, make: 'Toyota', model: 'RAV4', mileage: 40000, condition: 'used' as const, price: 25000, bookValue: 25000 },
      tradeIn: { present: false },
      fourSquare: { salePrice: 25000, docFee: 0, taxRate: 0, downPayment: 0, desiredTerm: 72 },
      creditApp: { creditScore: 730, grossMonthlyIncome: 6000, monthlyDebt: 200, housingPayment: 800, consent: { granted: true } },
      documents: [{ kind: 'credit_app' }],
    };
    const lenders = [
      { _id: 'r', name: 'Ridgeline Federal Credit Union', partnerKey: 'ridgeline-fcu', type: 'credit_union', minScore: 600, maxLtv: 140, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 6.5 }] },
      { _id: 'c', name: 'Cyprus Credit Union', partnerKey: 'cyprus-cu', type: 'credit_union', minScore: 600, maxLtv: 140, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 5.9 }] },
    ];
    const result = analyzeDeal(deal, lenders, { lenderRules: true, rankingV2: false });
    const names = [...(result.lenderMatches || []), ...(result.doesntQualify || [])].map((row) => row.name);
    expect(names).toEqual(expect.arrayContaining(['Ridgeline Federal Credit Union', 'Cyprus Credit Union']));
    const ridgeline = (result.lenderMatches || []).find((row) => row.name.startsWith('Ridgeline'));
    expect(ridgeline?.membership?.status).toBe('unknown');
    const cyprus = [...(result.lenderMatches || []), ...(result.doesntQualify || [])].find((row) => row.name.startsWith('Cyprus'));
    expect(cyprus?.membership?.status).toBe('association');
  });

  test('flag defaults on', () => {
    expect(cuMembershipEnabled()).toBe(true);
  });

  test('a stored deal priced before the membership check gets labels when it is opened', () => {
    const stored = {
      _id: 'd473',
      dealNumber: 473,
      stage: 'structured',
      fourSquare: { purchaseType: 'finance' },
      customer: { firstName: 'Colorado', lastName: 'Buyer', address: { city: 'Denver', state: 'CO', zip: '80202' } },
      lenderMatches: [
        { name: 'Cyprus Credit Union', partnerKey: 'cyprus-cu', type: 'credit_union', fit: 'good', rate: 5.9, term: 72, payment: 410 },
        { name: 'America First Credit Union', partnerKey: 'america-first-cu', type: 'credit_union', fit: 'good', rate: 6.4, term: 72, payment: 420 },
      ],
      doesntQualify: [],
    };
    const detail = toDealDetail(stored);
    const cyprus = [...detail.lenderMatches, ...(detail.doesntQualify || [])].find((row: { name: string }) => row.name.startsWith('Cyprus'));
    expect(cyprus?.membership?.path).toBeTruthy();
    expect(detail.lenderMatches.every((row: { membership?: { path?: string } }) => !!row.membership?.path)).toBe(true);
  });

  test('a stored soft membership miss moves to doesnt qualify and can be used anyway', () => {
    const stored = {
      customer: { address: { city: 'Denver', state: 'CO', zip: '80202' } },
      creditApp: { employer: 'Cafe', creditUnionMember: false },
      membership: {
        borrower: {
          workCounty: 'Denver',
          unionOrSchool: 'None',
          currentCreditUnions: [],
          familyCreditUnions: [],
          willingToJoinAssociation: false,
        },
      },
      lenderMatches: [
        { name: 'Cyprus Credit Union', partnerKey: 'cyprus-cu', type: 'credit_union', fit: 'good', rate: 5.9 },
      ],
    };
    const split = applyStoredCuMembership(stored);
    expect(split.lenderMatches).toHaveLength(0);
    expect(split.doesntQualify?.[0]?.membership).toMatchObject({ status: 'not_eligible', soft: true });
    expect(membershipUseAnywayAllowed(split.doesntQualify?.[0])).toBe(true);
  });

  test('an out-of-state buyer is still ruled out of a Utah county credit union when the county is blank', () => {
    const miss = evaluateLenderMembership(
      lender('Cyprus Credit Union', 'cyprus-cu'),
      facts({
        state: 'CO',
        county: undefined,
        workCounty: 'Denver',
        currentCreditUnions: [],
        familyCreditUnions: [],
        willingToJoinAssociation: false,
      }),
    );
    expect(miss.status).toBe('not_eligible');
  });
});

describe('CUDL 12/30 membership updates', () => {
  test('Utah First existing members qualify and Community Volunteers stays confirm', () => {
    const member = evaluateLenderMembership(
      lender('Utah First Federal Credit Union'),
      facts({ currentCreditUnions: ['Utah First'] }),
    );
    expect(member).toMatchObject({ status: 'qualifies', path: 'Existing member' });

    const joiner = evaluateLenderMembership(lender('Utah First Federal Credit Union'), facts({ county: 'Salt Lake' }));
    expect(joiner.status).toBe('unknown');
    expect(joiner.path).toBe('Membership: confirm');
    expect(joiner.notes?.join(' ')).toMatch(/Community Volunteers/);
  });

  test('Granite new members must live in Juab or Utah County', () => {
    expect(evaluateLenderMembership(lender('Granite Credit Union', 'granite-cu'), facts({ county: 'Utah' })).status).toBe('qualifies');
    const miss = evaluateLenderMembership(
      lender('Granite Credit Union', 'granite-cu'),
      facts({ county: 'Salt Lake', workCounty: 'Salt Lake', currentCreditUnions: ['UCCU'], familyCreditUnions: [] }),
    );
    expect(miss.status).toBe('not_eligible');
    expect(miss.notes?.join(' ')).toMatch(/ITIN/);
  });

  test('Utah Heritage qualifies Sanpete or Sevier residents and family', () => {
    expect(evaluateLenderMembership(lender('Utah Heritage Credit Union'), facts({ county: 'Sanpete', workCounty: 'Sanpete' })).path).toBe('Lives in Sanpete County');
    expect(evaluateLenderMembership(lender('Utah Heritage Credit Union'), facts({ county: 'Utah', familyCreditUnions: ['Utah Heritage'] })).path).toBe('Family member');
  });

  test('Trona Valley qualifies Wyoming and the listed Utah counties', () => {
    expect(evaluateLenderMembership(lender('Trona Valley Federal Credit Union'), facts({ state: 'WY', county: undefined })).path).toBe('Lives in WY');
    expect(evaluateLenderMembership(lender('Trona Valley Federal Credit Union'), facts({ county: 'Uintah', workCounty: 'Uintah' })).path).toBe('Lives in Uintah County');
    expect(evaluateLenderMembership(lender('Trona Valley Federal Credit Union'), facts({ state: 'CO', county: undefined })).status).toBe('unknown');
  });

  test('Deseret First and Canyon View score floors are soft notes', () => {
    const deseret = evaluateLenderMembership(
      lender('Deseret First Credit Union', 'deseret-first-cu'),
      { ...facts({ unionOrSchool: 'LDS Church', currentCreditUnions: [] }), score: 610 },
    );
    expect(deseret.status).toBe('qualifies');
    expect(deseret.notes?.join(' ')).toMatch(/630/);
    expect(deseret.soft).toBe(true);

    const canyon = evaluateLenderMembership(
      lender('Canyon View Credit Union', 'canyon-view-cu'),
      { ...facts({ county: 'Utah', workCounty: 'Utah' }), score: 620 },
    );
    expect(canyon.status).toBe('qualifies');
    expect(canyon.notes?.join(' ')).toMatch(/640/);
  });

  test('Elko adds a soft branch note and does not hard-block', () => {
    const result = evaluateLenderMembership(
      lender('Elko Federal Credit Union', 'elko-fcu'),
      { ...facts({ state: 'NV', county: undefined, currentCreditUnions: ['Elko'] }), score: 580 },
    );
    expect(result.status).toBe('qualifies');
    expect(result.notes?.join(' ')).toMatch(/branch/);
  });

  test('Credit Union of Colorado and Wasatch Peaks stay confirm', () => {
    expect(evaluateLenderMembership(lender('Credit Union of Colorado', 'cu-of-colorado'), facts()).status).toBe('unknown');
    expect(evaluateLenderMembership(lender('Wasatch Peaks Credit Union'), facts()).path).toBe('Membership: confirm');
  });

  test('Hercules rules stay and the CUDL removal is noted', () => {
    const result = evaluateLenderMembership(lender('Hercules First Federal Credit Union', 'hercules-ffcu'), facts({ county: 'Utah', workCounty: 'Utah' }));
    expect(result.status).toBe('qualifies');
    expect(result.notes?.join(' ')).toMatch(/December 30 CUDL/);
  });

  test('finance companies in the matrix need no membership', () => {
    expect(evaluateLenderMembership(lender('Westlake Financial', undefined, 'bank'), facts()).path).toBe('No membership needed');
    expect(evaluateLenderMembership(lender('CPS — Consumer Portfolio Services', 'cps', 'bank'), facts()).path).toBe('No membership needed');
  });
});
