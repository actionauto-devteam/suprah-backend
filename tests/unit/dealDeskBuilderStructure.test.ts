/**
 * Deal Builder must price a normal deal, and when the packet is still open
 * it names the missing items instead of locking the desk on a generic error.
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
  default: { findById: (...args: unknown[]) => mockFindById(...args) },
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
  aiProvider: () => 'openai',
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({
  attachStoredEligibilityRules: async (_org: unknown, lenders: unknown) => lenders,
}));
jest.mock('../../src/services/dealDesk/approvalAccuracy.service', () => ({
  decorateAnalysisWithTrackRecord: async (_org: unknown, result: unknown) => result,
}));

import { Types } from 'mongoose';
import { computeStructure } from '../../src/services/dealDesk/calc';
import { enteredNumber, missingItems } from '../../src/services/dealDesk/completeness';
import { startAnalysis, structureHoldMessage } from '../../src/services/dealDesk/pipeline';

const actor = { id: 'user-1', name: 'Alex FM', orgId: 'org-1', role: 'employee' } as any;
const goodLenderId = new Types.ObjectId();

const baseDeal = {
  _id: 'deal-375',
  organizationId: 'org-1',
  stage: 'picked_up',
  customer: { firstName: 'Dillon', lastName: 'Turner', phone: '8015550199' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', stockNumber: 'L375', price: 18000, bookValue: 17000 },
  fourSquare: { purchaseType: 'finance', salePrice: 18000, downPayment: 1000, taxRate: 7.45, docFee: 299 },
  creditApp: { grossMonthlyIncome: 5200, consent: { granted: true }, creditScore: 710, creditScoreSource: 'bureau' },
  documents: [
    { kind: 'credit_app', name: 'app.pdf' },
    { kind: 'drivers_license', name: 'dl.pdf' },
  ],
  analysis: {},
};

const lenders = [
  { _id: 'partner-key', name: 'Partner Sheet', active: true, minScore: 600, maxLtv: 140, rateTiers: [{ minScore: 0, rate: 8.9 }] },
  { _id: goodLenderId, name: 'Alpine CU', active: true, minScore: 600, maxLtv: 140, rateTiers: [{ minScore: 0, rate: 6.9 }] },
];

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

describe('Deal Builder structures a normal deal and names real gaps', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSettings.mockResolvedValue({
      aiEnabled: true,
      defaultTaxRate: 7.45,
      defaultDocFee: 299,
      maxRateMarkup: 2,
      dealershipState: 'UT',
    });
    mockLenderFind.mockReturnValue({ lean: async () => lenders });
    mockExtract.mockResolvedValue(null);
    mockPostOnce.mockResolvedValue({});
    mockPost.mockResolvedValue({});
    mockTransition.mockImplementation(async (deal: any, stage: string) => ({ ...deal, stage }));
  });

  test('worksheet money and percents are numbers, not NaN', () => {
    expect(enteredNumber('$18,000')).toBe(18000);
    expect(enteredNumber('7.45%')).toBe(7.45);
    expect(enteredNumber('5,000')).toBe(5000);
    const structured = computeStructure({
      salePrice: '$18,000' as any,
      docFee: '299' as any,
      taxRate: '7.45%' as any,
      downPayment: '$1,000' as any,
      tradeAllowance: '4,000' as any,
      tradePayoff: '$1,500' as any,
    });
    expect(structured.taxAmount).toBeCloseTo(((18000 + 299 - 4000) * 7.45) / 100, 2);
    expect(Number.isFinite(structured.amountFinanced)).toBe(true);
    expect(structured.amountFinanced).toBeGreaterThan(0);
    expect(missingItems({
      ...baseDeal,
      fourSquare: { ...baseDeal.fourSquare, salePrice: '$18,000' },
      creditApp: { ...baseDeal.creditApp, grossMonthlyIncome: '5,200' },
    }).map((item) => item.code)).not.toEqual(expect.arrayContaining(['sale_price', 'gross_monthly_income']));
  });

  test('a finance deal with a bad lender id still moves to Structured', async () => {
    let stage = 'picked_up';
    const deal = { ...baseDeal, stage };
    mockFindById.mockImplementation(() => findByIdResult({ ...deal, stage }));
    mockTransition.mockImplementation(async (_deal: any, next: string, _actor: unknown, opts: any) => {
      stage = next;
      return { ...deal, stage: next, ...(opts?.set || {}) };
    });

    await startAnalysis('deal-375', actor);
    await flushPipeline();

    const structured = mockTransition.mock.calls.find((call) => call[1] === 'structured');
    expect(structured).toBeTruthy();
    expect(structured[3].action).toBe('analysis_completed');
    expect(structured[3].set.analysis.amountFinanced).toEqual(expect.any(Number));
    const saved = structured[3].set.lenderMatches as any[];
    expect(saved.map((match) => match.name).sort()).toEqual(['Alpine CU', 'Partner Sheet']);
    expect(saved.find((match) => match.name === 'Partner Sheet').lenderId).toBeUndefined();
    expect(String(saved.find((match) => match.name === 'Alpine CU').lenderId)).toBe(String(goodLenderId));
    expect(mockPost.mock.calls.some((call) => /hit an error/i.test(String(call[1] || '')))).toBe(false);
    expect(mockTransition.mock.calls.some((call) => call[3]?.action === 'analysis_failed')).toBe(false);
  });

  test('a finance deal that still needs packet items is priced and told what to add', async () => {
    let stage = 'picked_up';
    const deal = {
      ...baseDeal,
      stage,
      creditApp: { creditScore: 640 },
      documents: [{ kind: 'drivers_license', name: 'dl.pdf' }],
    };
    mockFindById.mockImplementation(() => findByIdResult({ ...deal, stage }));
    mockTransition.mockImplementation(async (_deal: any, next: string, _actor: unknown, opts: any) => {
      stage = next;
      return { ...deal, stage: next };
    });

    await startAnalysis('deal-375', actor);
    await flushPipeline();

    expect(mockTransition.mock.calls.some((call) => call[1] === 'structured')).toBe(false);
    const held = mockTransition.mock.calls.find((call) => call[1] === 'picked_up' && call[3]?.action === 'analysis_completed');
    expect(held).toBeTruthy();
    expect(held[3].set.analysis.amountFinanced).toEqual(expect.any(Number));
    expect(held[3].set.lenderMatches.length).toBeGreaterThan(0);
    expect(held[3].set['autoAdvance.builderResult']).toBe('held');
    expect(held[3].set['autoAdvance.waitingOn']).toEqual(expect.arrayContaining(['Gross monthly income', 'Credit authorization', 'Credit application']));
    expect(held[3].unset).toContain('autoAdvance.builderError');
    const message = String(mockPostOnce.mock.calls.find((call) => /Structured|income|authorization/i.test(String(call[1] || '')))?.[1] || '');
    expect(message).toMatch(/Gross monthly income/);
    expect(message).toMatch(/Credit authorization/);
    expect(message).toMatch(/Credit application/);
    expect(message).not.toMatch(/needs a change before it can structure/i);
    expect(mockPost.mock.calls.some((call) => /hit an error/i.test(String(call[1] || '')))).toBe(false);
  });

  test('the hold copy names the open finance items', () => {
    expect(structureHoldMessage(
      [{ code: 'gross_monthly_income', label: 'Gross monthly income' }, { code: 'credit_authorization', label: 'Credit authorization' }],
      { fourSquare: { purchaseType: 'finance' } },
    )).toBe('Deal Builder finished. Still needed: Gross monthly income, Credit authorization.');
  });
});
