/**
 * Public deal-desk form accepts smsConsent and records it.
 */
const mockCapture = jest.fn();
const mockCreate = jest.fn();
const mockOrgFind = jest.fn();
const mockGetSettings = jest.fn();
const mockNextDealNumber = jest.fn();

jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockOrgFind(...args) },
}));
jest.mock('../../src/services/dealDesk/access', () => ({
  getSettings: (...args: unknown[]) => mockGetSettings(...args),
}));
jest.mock('../../src/models/DealDeskSupport.model', () => ({
  nextDealNumber: (...args: unknown[]) => mockNextDealNumber(...args),
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockCreate(...args) },
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  logEvent: jest.fn().mockResolvedValue(undefined),
  postSystemMessage: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitDealChanged: jest.fn(),
  emitToStaff: jest.fn(),
}));
jest.mock('../../src/services/dealDesk/serialize', () => ({
  toDealSummary: jest.fn().mockReturnValue({}),
}));
jest.mock('../../src/services/dealDesk/localityTax', () => ({
  syncDealLocalityTax: jest.fn().mockReturnValue(false),
}));
jest.mock('../../src/services/dealDesk/pii', () => ({
  encryptPii: jest.fn(),
  ensurePiiKeysReady: jest.fn(),
  normalizeSsn: jest.fn().mockReturnValue(null),
}));
jest.mock('../../src/services/smsConsent', () => ({
  captureSmsConsentSafe: (...args: unknown[]) => mockCapture(...args),
  smsConsentPublicFields: () => ({
    smsConsentText: 'consent-text',
    smsConsentTextVersion: '2026.12.1',
  }),
}));
jest.mock('../../src/services/dealDesk/missingItemAutoText', () => ({
  scheduleMissingItemReminders: jest.fn().mockResolvedValue(undefined),
}));

import { getWidgetConfig, submitWebDeal } from '../../src/controllers/dealDeskPublic.controller';

const ORG = '507f1f77bcf86cd799439011';

function lean(result: unknown) {
  return { select: () => ({ lean: async () => result }) };
}

async function invoke(handler: any, req: any) {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  const next = jest.fn();
  handler(req, res, next);
  for (let i = 0; i < 20 && res.body === undefined && next.mock.calls.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
  return res;
}

beforeEach(() => {
  mockCapture.mockReset().mockResolvedValue(undefined);
  mockCreate.mockReset().mockResolvedValue({
    _id: 'deal1',
    dealNumber: 12,
    customer: { firstName: 'Dana' },
    save: jest.fn(),
  });
  mockOrgFind.mockReset().mockReturnValue(lean({ _id: ORG, name: 'Wasatch Motors', slug: 'wasatch', status: 'active' }));
  mockGetSettings.mockReset().mockResolvedValue({
    widget: { enabled: true, depositAmount: 500 },
    defaultTaxRate: 7.25,
    defaultDocFee: 399,
  });
  mockNextDealNumber.mockReset().mockResolvedValue(12);
});

const form = {
  customer: { firstName: 'Dana', lastName: 'Cole', email: 'dana@example.com', phone: '8015550142' },
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', price: 18000 },
  financing: { creditBand: 'good' },
  creditApp: { grossMonthlyIncome: 4000 },
  consent: true,
  smsConsent: true,
  consentTextVersion: '2026.12.1',
};

describe('public deal desk consent', () => {
  test('widget config exposes the SMS consent text for the form', async () => {
    const res = await invoke(getWidgetConfig, { params: { orgKey: 'wasatch' } });
    expect(res.body.data.smsConsentText).toBe('consent-text');
    expect(res.body.data.smsConsentTextVersion).toBe('2026.12.1');
  });

  test('a checked smsConsent box is captured on submit', async () => {
    const req = {
      params: { orgKey: 'wasatch' },
      body: form,
      ip: '203.0.113.10',
      headers: { 'user-agent': 'FormAgent', origin: 'https://dealer.example' },
    };
    const res = await invoke(submitWebDeal, req);
    expect(res.statusCode).toBe(201);
    expect(mockCapture).toHaveBeenCalledWith(req, expect.objectContaining({
      organizationId: expect.anything(),
      phone: '8015550142',
      source: 'public_deal_desk',
      dealId: 'deal1',
    }));
  });
});
