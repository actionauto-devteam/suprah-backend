/**
 * Missing-before-funding flags and per-lender proof-of-income score notes.
 */
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import { applyFundingNotes, buildLenderPoiNote, matchLenderPoiRule, missingBeforeFundingFlag } from '../../src/services/dealDesk/fundingNotes';
import { startAnalysis } from '../../src/services/dealDesk/pipeline';

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { findById: jest.fn() },
}));
jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskLender: { find: jest.fn() },
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  transition: jest.fn(),
  postSystemMessage: jest.fn(),
  postSystemMessageOnce: jest.fn(),
}));
jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: jest.fn(),
}));
jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitToUser: jest.fn(),
}));

import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { transition } from '../../src/services/dealDesk/queue';

const completeDocs = [
  { kind: 'credit_app' },
  { kind: 'drivers_license' },
  { kind: 'proof_income' },
  { kind: 'proof_residence' },
  { kind: 'insurance' },
];

const baseDeal = {
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', stockNumber: 'H1', price: 18000, bookValue: 17000 },
  fourSquare: { salePrice: 18000, purchaseType: 'finance', downPayment: 1000, desiredTerm: 72, taxRate: 0, docFee: 0 },
  creditApp: { grossMonthlyIncome: 5000, monthlyDebt: 200, housingPayment: 800, consent: { granted: true }, creditScore: 745, creditScoreSource: 'bureau' },
  documents: completeDocs,
};

const lenders = [{ _id: 'a', name: 'Credit Union A', minScore: 600, maxLtv: 140, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 7 }] }];

describe('missing before funding flag', () => {
  test('lists exactly the missing hold documents and does not change readiness', () => {
    const complete = analyzeDeal(baseDeal as any, lenders as any, { now: new Date('2026-12-01') });
    const missingDeal = {
      ...baseDeal,
      documents: completeDocs.filter((doc) => !['proof_income', 'proof_residence', 'insurance'].includes(doc.kind)),
    };
    const raw = analyzeDeal(missingDeal as any, lenders as any, { now: new Date('2026-12-01') });
    const noted = applyFundingNotes(raw, missingDeal);
    const flag = noted.flags.find((row) => row.code === 'missing_before_funding');

    expect(flag).toMatchObject({
      level: 'info',
      message: 'Missing before funding: Proof of income / pay stubs, Proof of residence, Insurance',
    });
    expect(noted.readiness).toBe(raw.readiness);
    expect(complete.flags.some((row) => row.code === 'missing_before_funding')).toBe(false);
    expect(raw.flags.some((row) => row.code === 'income_unverified')).toBe(true);
    expect(noted.flags.filter((row) => row.code === 'income_unverified')).toHaveLength(1);

    const cleared = applyFundingNotes(analyzeDeal(baseDeal as any, lenders as any, { now: new Date('2026-12-01') }), baseDeal);
    expect(cleared.flags.some((row) => row.code === 'missing_before_funding')).toBe(false);
    expect(missingBeforeFundingFlag(baseDeal)).toBeNull();
  });
});

describe('proof of income score notes', () => {
  test('matches partner lenders by alias and partner key', () => {
    expect(matchLenderPoiRule({ name: 'Alpine Federal Credit Union' })?.key).toBe('alpine');
    expect(matchLenderPoiRule({ partnerKey: 'america-first-cu', name: 'AFCU' })?.key).toBe('america_first');
    expect(matchLenderPoiRule({ name: 'Credit Union of Colorado' })?.key).toBe('cu_of_colorado');
    expect(matchLenderPoiRule({ name: 'Eastern Utah Community Credit Union' })?.key).toBe('eastern_utah');
    expect(matchLenderPoiRule({ name: 'Utah Community Credit Union' })).toBeUndefined();
    expect(matchLenderPoiRule({ name: 'Credit Union A' })).toBeUndefined();
  });

  test('a waived score says the document may not be required', () => {
    const deal = { ...baseDeal, selectedLender: { name: 'Alpine Federal Credit Union', partnerKey: 'alpine-fcu' } };
    const note = buildLenderPoiNote(deal, { amountFinanced: 17500 });
    expect(note).toMatchObject({
      lenderKey: 'alpine',
      source: 'rate sheet',
      score: 745,
      waivedByScore: true,
      likelyRequired: false,
    });
    expect(note?.message).toBe("Proof of income: Alpine requires it below 720 (rate sheet); this deal's score is 745, so it may not be required.");
  });

  test('a score on the required side says proof of income is likely required', () => {
    const deal = {
      ...baseDeal,
      creditApp: { ...baseDeal.creditApp, creditScore: 700 },
      selectedLender: { name: 'Alpine FCU' },
    };
    const note = buildLenderPoiNote(deal);
    expect(note?.likelyRequired).toBe(true);
    expect(note?.message).toMatch(/likely required/);
    expect(note?.message).toMatch(/700/);
  });

  test('covers the Dec 2026 lender thresholds', () => {
    const cases: Array<{ name: string; score: number; waived: boolean; amount?: number }> = [
      { name: 'America First Credit Union', score: 680, waived: false },
      { name: 'America First Credit Union', score: 681, waived: true },
      { name: 'Credit Union of Colorado', score: 659, waived: false },
      { name: 'Credit Union of Colorado', score: 660, waived: true },
      { name: 'Cyprus Credit Union', score: 720, waived: true, amount: 74999 },
      { name: 'Cyprus Credit Union', score: 720, waived: false, amount: 75000 },
      { name: 'Eastern Utah Community Credit Union', score: 680, waived: true },
      { name: 'Haven Credit Union', score: 690, waived: true },
      { name: 'Hercules Credit Union', score: 679, waived: false },
      { name: 'Jordan Credit Union', score: 689, waived: false },
      { name: 'Jordan Credit Union', score: 690, waived: true },
    ];
    for (const row of cases) {
      const note = buildLenderPoiNote(
        { ...baseDeal, creditApp: { ...baseDeal.creditApp, creditScore: row.score }, selectedLender: { name: row.name } },
        { amountFinanced: row.amount ?? 20000 },
      );
      expect(note?.waivedByScore).toBe(row.waived);
    }
  });

  test('Haven still requires proof of income when the buyer is self-employed', () => {
    const note = buildLenderPoiNote({
      ...baseDeal,
      creditApp: { ...baseDeal.creditApp, creditScore: 720, employer: 'Self-employed' },
      selectedLender: { name: 'Haven Credit Union' },
    });
    expect(note?.likelyRequired).toBe(true);
  });

  test('no score, no lender, or a lender without a rule gives no score wording', () => {
    expect(buildLenderPoiNote({ ...baseDeal, selectedLender: { name: 'Alpine Federal Credit Union' }, creditApp: { ...baseDeal.creditApp, creditScore: undefined } })).toBeNull();
    expect(buildLenderPoiNote({ ...baseDeal, selectedLender: undefined })).toBeNull();
    expect(buildLenderPoiNote({ ...baseDeal, selectedLender: { name: 'Credit Union A' } })).toBeNull();

    const noLender = applyFundingNotes(analyzeDeal(baseDeal as any, lenders as any), baseDeal);
    expect(noLender.flags.some((row) => row.code === 'poi_score_note')).toBe(false);
    expect(noLender.lenderPoiNote).toBeNull();
    expect(JSON.stringify(noLender.flags)).not.toMatch(/this deal's score is/);

    const unknown = applyFundingNotes(analyzeDeal(baseDeal as any, lenders as any), { ...baseDeal, selectedLender: { name: 'Credit Union A' } });
    expect(unknown.lenderPoiNote).toBeNull();
    expect(unknown.flags.some((row) => /proof of residence|insurance/i.test(row.message) && /score/i.test(row.message))).toBe(false);
  });

  test('stores structured per-lender data instead of parsing note text', () => {
    const deal = { ...baseDeal, selectedLender: { name: 'America First Credit Union', partnerKey: 'america-first-cu' } };
    const noted = applyFundingNotes(
      { ...analyzeDeal(deal as any, lenders as any), lenderMatches: [{ name: 'America First Credit Union', partnerKey: 'america-first-cu', fit: 'good', score: 40, reasons: [] }] },
      deal,
    );
    expect(noted.lenderPoiNote?.source).toBe('rate sheet');
    expect(noted.lenderMatches[0].poiRequirement).toMatchObject({ lenderKey: 'america_first', source: 'rate sheet', sheet: 'Dec 2026' });
    expect(noted.flags.find((row) => row.code === 'poi_score_note')?.message).toBe(noted.lenderPoiNote?.message);
  });
});

describe('manual Deal Builder run', () => {
  test('the manual run still starts when proof of income, residence, and insurance are missing', async () => {
    const deal = {
      _id: 'deal-missing-docs',
      organizationId: 'org-1',
      stage: 'picked_up',
      documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }],
    };
    (DealDeskDeal.findById as jest.Mock).mockImplementation(() => {
      const query: any = Promise.resolve(deal);
      query.lean = async () => null;
      return query;
    });
    (transition as jest.Mock).mockResolvedValue({ ...deal, stage: 'processing' });

    const started = await startAnalysis('deal-missing-docs', { id: 'user-1', name: 'Alex FM', orgId: 'org-1', role: 'employee' } as any);
    expect(started.stage).toBe('processing');
    expect(transition).toHaveBeenCalledWith(
      deal,
      'processing',
      expect.objectContaining({ id: 'user-1' }),
      expect.objectContaining({ action: 'analysis_started' }),
    );
    await new Promise((resolve) => setImmediate(resolve));
  });
});
