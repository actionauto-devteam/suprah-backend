/**
 * Deal Builder pipeline: missing inputs still finish, fatal errors stay
 * plain English, and each run writes an id-only structured log.
 */
const mockFindById = jest.fn();
const mockLenderFind = jest.fn();
const mockTransition = jest.fn();
const mockPost = jest.fn();
const mockPostOnce = jest.fn();
const mockGetSettings = jest.fn();
const mockExtract = jest.fn();
const mockLog = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockFindById(...args),
    updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  },
}));
jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskLender: { find: (...args: unknown[]) => mockLenderFind(...args) },
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  transition: (...args: unknown[]) => mockTransition(...args),
  postSystemMessage: (...args: unknown[]) => mockPost(...args),
  postSystemMessageOnce: (...args: unknown[]) => mockPostOnce(...args),
}));
jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: (...args: unknown[]) => mockGetSettings(...args),
}));
jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitToUser: jest.fn(),
}));
jest.mock('../../src/services/dealDesk/ai', () => ({
  ...jest.requireActual('../../src/services/dealDesk/ai'),
  extractFromDocuments: (...args: unknown[]) => mockExtract(...args),
  mergeExtraction: jest.fn(() => ({ set: {}, conflicts: [], filled: [] })),
  summarizeDeal: async () => ({ text: 'Priced.', provider: 'none' }),
  aiProvider: () => 'none',
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({
  attachStoredEligibilityRules: async (_org: unknown, lenders: unknown) => lenders,
}));
jest.mock('../../src/services/dealDesk/approvalAccuracy.service', () => ({
  decorateAnalysisWithTrackRecord: async (_org: unknown, result: unknown) => result,
}));
jest.mock('../../src/services/dealDesk/autoAdvance', () => ({
  noteBuilderHeld: jest.fn().mockResolvedValue(undefined),
  noteBuilderFailed: jest.fn().mockResolvedValue(undefined),
  onDealStructured: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: (...args: unknown[]) => mockLog(...args), error: jest.fn(), warn: jest.fn() },
}));

import { startAnalysis } from '../../src/services/dealDesk/pipeline';

const actor = { id: 'user-1', name: 'Dillon Turner', orgId: 'org-1', role: 'employee' } as any;

const baseDeal = {
  _id: 'deal-375',
  organizationId: 'org-1',
  stage: 'picked_up',
  dealNumber: 375,
  customer: { firstName: 'Abigail', lastName: 'Goldberg', phone: '8015550375' },
  salesperson: { id: 'sp', name: 'Haven Bird' },
  vehicle: { year: 2025, make: 'Audi', model: 'Q5', stockNumber: 'Q375', price: 48000, bookValue: 45000 },
  fourSquare: { purchaseType: 'finance', salePrice: 48000, downPayment: 2000, taxRate: 0, docFee: 0, desiredTerm: 72 },
  creditApp: { consent: { granted: true }, grossMonthlyIncome: 5200, creditScore: 710 },
  documents: [
    { kind: 'drivers_license', key: 'dl', mime: 'application/pdf', name: 'dl.pdf', size: 12 },
    { kind: 'credit_app', key: 'ca', mime: 'application/pdf', name: 'credit.pdf', size: 12 },
  ],
  analysis: {},
};

function findByIdResult(deal: any) {
  const query: any = Promise.resolve(deal);
  query.lean = async () => deal;
  return query;
}

async function flushPipeline() {
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (mockLog.mock.calls.some((call) => call[0]?.event === 'deal_builder_run' && call[0]?.outcome !== 'rejected')) return;
  }
}

describe('Deal Builder run logging and fatal errors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSettings.mockResolvedValue({
      aiEnabled: false,
      defaultTaxRate: 0,
      defaultDocFee: 0,
      maxRateMarkup: 2,
      dealershipState: 'UT',
    });
    mockLenderFind.mockReturnValue({
      lean: async () => [{ _id: '507f1f77bcf86cd799439011', name: 'Credit Union A', minScore: 600, maxLtv: 140, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 7 }] }],
    });
    mockExtract.mockResolvedValue(null);
    mockPostOnce.mockResolvedValue({});
    mockPost.mockResolvedValue({});
  });

  test('a missing-score run still prices and logs missing fields without PII', async () => {
    let stage = 'picked_up';
    const deal = { ...baseDeal, stage, creditApp: { consent: { granted: true }, grossMonthlyIncome: 5200 } };
    mockFindById.mockImplementation(() => findByIdResult({ ...deal, stage }));
    mockTransition.mockImplementation(async (_deal: any, next: string, _actor: unknown, opts: any) => {
      stage = next;
      return { ...deal, stage: next, ...(opts?.set || {}) };
    });

    await startAnalysis('deal-375', actor);
    await flushPipeline();

    const structured = mockTransition.mock.calls.find((call) => call[1] === 'structured' || (call[1] === 'picked_up' && call[3]?.action === 'analysis_completed'));
    expect(structured).toBeTruthy();
    expect(structured[3].set.analysis.amountFinanced).toEqual(expect.any(Number));
    expect(structured[3].set.analysis.missing.map((item: any) => item.field)).toEqual(expect.arrayContaining(['credit_score']));
    expect(structured[3].set.lenderMatches.length).toBeGreaterThan(0);
    const log = mockLog.mock.calls.map((call) => call[0]).find((entry) => entry?.event === 'deal_builder_run' && entry.outcome !== 'rejected');
    expect(log).toMatchObject({
      event: 'deal_builder_run',
      dealId: 'deal-375',
      missingFields: expect.arrayContaining(['credit_score']),
    });
    expect(JSON.stringify(log)).not.toMatch(/Abigail|Goldberg|8015550375|5200|710/);
    expect(typeof log.durationMs).toBe('number');
  });

  test('starting from Needs info is a plain 409, not a crash', async () => {
    mockFindById.mockImplementation(() => findByIdResult({ ...baseDeal, stage: 'needs_info' }));
    await expect(startAnalysis('deal-375', actor)).rejects.toMatchObject({
      statusCode: 409,
      message: 'This deal is waiting on more info. Move it back to In review before running the Deal Builder.',
    });
    expect(mockLog.mock.calls.some((call) => call[0]?.errorCode === 'NEEDS_INFO')).toBe(true);
  });

  test('a lender lookup crash returns the deal with a plain-English stop message', async () => {
    let stage = 'picked_up';
    mockFindById.mockImplementation(() => findByIdResult({ ...baseDeal, stage }));
    mockLenderFind.mockReturnValue({
      lean: async () => {
        throw new Error('MongoNetworkError: connection refused');
      },
    });
    mockTransition.mockImplementation(async (_deal: any, next: string, _actor: unknown, opts: any) => {
      stage = next;
      return { ...baseDeal, stage: next, ...(opts?.set || {}) };
    });

    await startAnalysis('deal-375', actor);
    await flushPipeline();

    const failed = mockTransition.mock.calls.find((call) => call[3]?.action === 'analysis_failed');
    expect(failed).toBeTruthy();
    expect(String(failed[3].systemMessage)).toMatch(/could not load the lender list|could not reach the database|Deal Builder/);
    expect(String(failed[3].systemMessage)).not.toMatch(/MongoNetworkError|Internal Server Error|500/);
    const log = mockLog.mock.calls.map((call) => call[0]).find((entry) => entry?.outcome === 'failed');
    expect(log?.errorCode).toBeTruthy();
    expect(log?.dealId).toBe('deal-375');
  });
});
