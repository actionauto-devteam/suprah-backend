/**
 * Cash Deal Builder: missing payment method is a needed item, not a crash.
 */
const mockFindById = jest.fn();
const mockLenderFind = jest.fn();
const mockTransition = jest.fn();
const mockPost = jest.fn();
const mockPostOnce = jest.fn();
const mockGetSettings = jest.fn();
const mockExtract = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockFindById(...args),
    updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  },
}));
jest.mock('../../src/services/dealDesk/autoAdvance', () => ({
  noteBuilderHeld: jest.fn().mockResolvedValue(undefined),
  noteBuilderFailed: jest.fn().mockResolvedValue(undefined),
  onDealStructured: jest.fn().mockResolvedValue(undefined),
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
  summarizeDeal: async () => ({ text: 'Cash totals ready.', provider: 'none' }),
  aiProvider: () => 'openai',
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({
  attachStoredEligibilityRules: async (_org: unknown, lenders: unknown) => lenders,
}));
jest.mock('../../src/services/dealDesk/approvalAccuracy.service', () => ({
  decorateAnalysisWithTrackRecord: async (_org: unknown, result: unknown) => result,
}));

import { cashBuilderNeededMessage, startAnalysis } from '../../src/services/dealDesk/pipeline';

const cashDeal = {
  _id: 'deal-344',
  organizationId: 'org-1',
  stage: 'picked_up',
  customer: { firstName: 'Alex', lastName: 'Buyer', phone: '8015550100' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
  vehicle: { year: 2018, make: 'Honda', model: 'Civic', stockNumber: 'C344', price: 12000, bookValue: 11000 },
  fourSquare: { purchaseType: 'cash', salePrice: 12000, downPayment: 12000, taxRate: 0, docFee: 0 },
  documents: [{ kind: 'drivers_license', key: 'k', mime: 'application/pdf', name: 'dl.pdf', size: 12 }],
  analysis: {},
};

function findByIdResult(deal: any) {
  const query: any = Promise.resolve(deal);
  query.lean = async () => deal;
  return query;
}

async function flushPipeline() {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (mockTransition.mock.calls.some((call) => call[1] === 'picked_up' || call[1] === 'structured')) return;
  }
}

describe('cash Deal Builder payment method', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSettings.mockResolvedValue({
      aiEnabled: true,
      defaultTaxRate: 0,
      defaultDocFee: 0,
      maxRateMarkup: 2,
      dealershipState: 'UT',
    });
    mockLenderFind.mockReturnValue({ lean: async () => [] });
    mockExtract.mockRejectedValue(new Error('unreadable'));
    mockPostOnce.mockResolvedValue({});
    mockTransition.mockImplementation(async (deal: any, stage: string) => ({ ...deal, stage }));
  });

  test('needed-item copy asks for the payment method', () => {
    expect(cashBuilderNeededMessage([{ code: 'payment_method', label: 'Payment method' }])).toBe(
      'Deal Builder finished the cash totals. Pick the payment method (cash, check, cashier\'s check, or card).',
    );
  });

  test('a cash deal missing a payment method finishes totals and stays in review', async () => {
    let stage = 'picked_up';
    mockFindById.mockImplementation(() => findByIdResult({ ...cashDeal, stage }));
    mockTransition.mockImplementation(async (_deal: any, next: string) => {
      stage = next;
      return { ...cashDeal, stage: next };
    });

    await startAnalysis('deal-344', { id: 'user-1', name: 'Alex FM', orgId: 'org-1', role: 'employee' } as any);
    await flushPipeline();

    expect(mockExtract).toHaveBeenCalled();
    expect(mockPostOnce).toHaveBeenCalledWith(
      expect.anything(),
      'Could not read the documents automatically. Continuing with the entered data.',
      'ai',
    );
    const held = mockTransition.mock.calls.find((call) => call[1] === 'picked_up');
    expect(held).toBeTruthy();
    expect(held[3].set.analysis.amountFinanced).toEqual(expect.any(Number));
    expect(held[3].set.lenderMatches).toEqual([]);
    expect(held[3].action).toBe('analysis_completed');
    expect(mockTransition.mock.calls.some((call) => call[1] === 'structured')).toBe(false);
    expect(mockPostOnce).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'picked_up' }),
      'Deal Builder finished the cash totals. Pick the payment method (cash, check, cashier\'s check, or card).',
      'ai',
    );
    expect(mockPost.mock.calls.some((call) => /hit an error/i.test(String(call[1] || '')))).toBe(false);
  });
});
