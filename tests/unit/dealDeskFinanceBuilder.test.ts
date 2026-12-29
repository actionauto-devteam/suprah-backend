/**
 * Financed Deal Builder: missing gross monthly income is a needed item, not a crash.
 * Covers deal #375 — documents attached, income empty, Auto and manual runs.
 */
const mockFindById = jest.fn();
const mockLenderFind = jest.fn();
const mockTransition = jest.fn();
const mockPost = jest.fn();
const mockPostOnce = jest.fn();
const mockGetSettings = jest.fn();
const mockExtract = jest.fn();
const mockNoteHeld = jest.fn();
const mockNoteFailed = jest.fn();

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
  mergeExtraction: jest.fn(),
  summarizeDeal: async () => ({ text: 'Priced with entered data.', provider: 'none' }),
  aiProvider: () => 'openai',
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({
  attachStoredEligibilityRules: async (_org: unknown, lenders: unknown) => lenders,
}));
jest.mock('../../src/services/dealDesk/approvalAccuracy.service', () => ({
  decorateAnalysisWithTrackRecord: async (_org: unknown, result: unknown) => result,
}));
jest.mock('../../src/services/dealDesk/autoAdvance', () => ({
  noteBuilderHeld: (...args: unknown[]) => mockNoteHeld(...args),
  noteBuilderFailed: (...args: unknown[]) => mockNoteFailed(...args),
  onDealStructured: jest.fn().mockResolvedValue(undefined),
}));

import { fiGateMessage } from '../../src/services/dealDesk/completeness';
import { financeBuilderNeededMessage, startAnalysis } from '../../src/services/dealDesk/pipeline';

const deal375 = {
  _id: 'deal-375',
  organizationId: 'org-1',
  stage: 'picked_up',
  dealNumber: 375,
  customer: { firstName: 'Abigail', lastName: 'Goldberg', phone: '8015550375' },
  salesperson: { id: 'sp', name: 'Haven Bird' },
  vehicle: { year: 2025, make: 'Audi', model: 'Q5', stockNumber: 'Q375', price: 48000, bookValue: 45000 },
  fourSquare: { purchaseType: 'finance', salePrice: 48000, downPayment: 2000, taxRate: 0, docFee: 0, desiredTerm: 72 },
  creditApp: { consent: { granted: true } },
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
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (mockTransition.mock.calls.some((call) => call[1] === 'picked_up' || call[1] === 'structured')) return;
  }
}

function mockGatedTransition() {
  mockTransition.mockImplementation(async (deal: any, next: string, _actor: unknown, opts?: { set?: Record<string, unknown> }) => {
    if (next === 'structured') {
      const message = fiGateMessage(deal, deal.stage || 'processing', 'structured', opts?.set);
      if (message) throw new Error(message);
    }
    return { ...deal375, ...deal, stage: next };
  });
}

describe('financed Deal Builder missing gross monthly income', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSettings.mockResolvedValue({
      aiEnabled: true,
      defaultTaxRate: 0,
      defaultDocFee: 0,
      maxRateMarkup: 2,
      dealershipState: 'UT',
    });
    mockLenderFind.mockReturnValue({
      lean: async () => [{ _id: '507f1f77bcf86cd799439011', name: 'Credit Union A', minScore: 600, maxLtv: 140, maxTerm: 84, rateTiers: [{ minScore: 600, rate: 7 }] }],
    });
    mockExtract.mockRejectedValue(new Error('unreadable'));
    mockPostOnce.mockResolvedValue({});
    mockNoteHeld.mockResolvedValue(undefined);
    mockNoteFailed.mockResolvedValue(undefined);
    mockGatedTransition();
  });

  test('needed-item copy names gross monthly income', () => {
    expect(financeBuilderNeededMessage([{ code: 'gross_monthly_income', label: 'Gross monthly income' }])).toBe(
      'Deal Builder finished. Still needed: Gross monthly income.',
    );
  });

  test.each([
    ['manual', { id: 'fm-1', name: 'Dillon Turner', orgId: 'org-1', role: 'employee' }, undefined],
    ['Auto', { id: 'auto', name: 'Auto', orgId: 'org-1', role: 'employee' }, { automatic: true }],
  ] as const)('deal #375 %s run prices the deal and stays in review', async (_who, actor, opts) => {
    let stage = 'picked_up';
    mockFindById.mockImplementation(() => findByIdResult({ ...deal375, stage }));
    mockTransition.mockImplementation(async (deal: any, next: string, _actor: unknown, transOpts?: { set?: Record<string, unknown> }) => {
      if (next === 'structured') {
        const message = fiGateMessage({ ...deal375, ...deal, stage: deal.stage || stage }, deal.stage || stage || 'processing', 'structured', transOpts?.set);
        if (message) throw new Error(message);
      }
      stage = next;
      return { ...deal375, stage: next };
    });

    await startAnalysis('deal-375', actor as any, opts as any);
    await flushPipeline();

    expect(mockExtract).toHaveBeenCalled();
    expect(mockPostOnce).toHaveBeenCalledWith(
      expect.anything(),
      'Could not read the documents automatically. Continuing with the entered data.',
      'ai',
    );
    const held = mockTransition.mock.calls.find((call) => call[1] === 'picked_up' && call[3]?.action === 'analysis_completed');
    expect(held).toBeTruthy();
    expect(held[3].set.analysis.amountFinanced).toEqual(expect.any(Number));
    expect(held[3].set.analysis.computedAt).toBeTruthy();
    expect(Array.isArray(held[3].set.lenderMatches)).toBe(true);
    expect(held[3].meta.heldFor).toEqual(['gross_monthly_income']);
    expect(mockTransition.mock.calls.some((call) => call[1] === 'structured')).toBe(false);
    expect(mockPostOnce).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'picked_up' }),
      'Deal Builder finished. Still needed: Gross monthly income.',
      'ai',
    );
    expect(mockPost.mock.calls.some((call) => /hit an error/i.test(String(call[1] || '')))).toBe(false);
    expect(mockNoteFailed).not.toHaveBeenCalled();
    expect(mockNoteHeld).toHaveBeenCalledWith('deal-375');
  });
});
