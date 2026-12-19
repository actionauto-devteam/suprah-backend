/**
 * SMS consent capture, payload mapping, STOP revocation, and the public-form contract.
 */
const mockUpdateOne = jest.fn();
const mockFindOne = jest.fn();
const mockLeadUpdateMany = jest.fn();
const mockLeadUpdateOne = jest.fn();
const mockCustomerUpdateMany = jest.fn();
const mockDealUpdateMany = jest.fn();

jest.mock('../../src/models/SmsConsent.model', () => ({
  __esModule: true,
  default: {
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
    findOne: (...args: unknown[]) => mockFindOne(...args),
  },
}));
jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: {
    updateMany: (...args: unknown[]) => mockLeadUpdateMany(...args),
    updateOne: (...args: unknown[]) => mockLeadUpdateOne(...args),
  },
}));
jest.mock('../../src/models/Customer.model', () => ({
  __esModule: true,
  default: { updateMany: (...args: unknown[]) => mockCustomerUpdateMany(...args) },
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { updateMany: (...args: unknown[]) => mockDealUpdateMany(...args) },
}));

import {
  SMS_CONSENT_TEXT,
  SMS_CONSENT_TEXT_VERSION,
  applyImportedSmsConsent,
  captureSmsConsentFromRequest,
  hasActiveSmsConsent,
  readPayloadSmsConsent,
  readSmsConsentInput,
  recordSmsConsent,
  revokeSmsConsentOnStop,
  smsConsentPublicFields,
} from '../../src/services/smsConsent';

const ORG = '507f1f77bcf86cd799439011';
const PHONE = '8015550142';

beforeEach(() => {
  mockUpdateOne.mockReset().mockResolvedValue({});
  mockFindOne.mockReset().mockReturnValue({ lean: async () => null });
  mockLeadUpdateMany.mockReset().mockResolvedValue({});
  mockLeadUpdateOne.mockReset().mockResolvedValue({});
  mockCustomerUpdateMany.mockReset().mockResolvedValue({});
  mockDealUpdateMany.mockReset().mockResolvedValue({});
});

describe('canonical consent text', () => {
  test('exports the approved wording and version for the frontend', () => {
    expect(SMS_CONSENT_TEXT_VERSION).toBe('2026.12.1');
    expect(SMS_CONSENT_TEXT).toContain('automated text messages from Action Auto Utah');
    expect(SMS_CONSENT_TEXT).toContain('Consent is not a condition of purchase');
    expect(SMS_CONSENT_TEXT).toContain('Reply STOP to opt out, HELP for help.');
    expect(smsConsentPublicFields()).toEqual({
      smsConsentText: SMS_CONSENT_TEXT,
      smsConsentTextVersion: SMS_CONSENT_TEXT_VERSION,
    });
  });
});

describe('request fields', () => {
  test('reads optional smsConsent and consentTextVersion', () => {
    expect(readSmsConsentInput({})).toEqual({});
    expect(readSmsConsentInput({ smsConsent: true, consentTextVersion: '2026.12.1' })).toEqual({
      smsConsent: true,
      consentTextVersion: '2026.12.1',
    });
    expect(readSmsConsentInput({ smsConsent: false })).toEqual({ smsConsent: false });
  });
});

describe('record and lookup', () => {
  test('a checked box stores a grant with source, version, IP, and user agent', async () => {
    const badge = await recordSmsConsent({
      organizationId: ORG,
      phone: PHONE,
      consented: true,
      source: 'public_deal_desk',
      textVersion: SMS_CONSENT_TEXT_VERSION,
      ip: '203.0.113.10',
      userAgent: 'TestBrowser',
    });
    expect(badge.status).toBe('granted');
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { organizationId: ORG, phone: '+18015550142' },
      expect.objectContaining({
        $set: expect.objectContaining({
          consented: true,
          status: 'granted',
          source: 'public_deal_desk',
          textVersion: SMS_CONSENT_TEXT_VERSION,
          ip: '203.0.113.10',
          userAgent: 'TestBrowser',
        }),
      }),
      { upsert: true },
    );
  });

  test('capture from a public request stores the grant', async () => {
    const req: any = {
      body: { smsConsent: true, consentTextVersion: SMS_CONSENT_TEXT_VERSION },
      ip: '203.0.113.10',
      headers: { 'user-agent': 'FormAgent' },
    };
    const badge = await captureSmsConsentFromRequest(req, {
      organizationId: ORG,
      phone: PHONE,
      source: 'public_deal_desk',
    });
    expect(badge?.status).toBe('granted');
    expect(mockUpdateOne).toHaveBeenCalled();
  });

  test('an omitted checkbox does not write a grant', async () => {
    const req: any = { body: {}, ip: '203.0.113.10', headers: {} };
    await expect(captureSmsConsentFromRequest(req, { organizationId: ORG, phone: PHONE, source: 'public_deal_desk' })).resolves.toBeNull();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('active consent requires a granted record that is not revoked', async () => {
    mockFindOne.mockReturnValue({ lean: async () => ({ consented: true, status: 'granted', revokedAt: null }) });
    await expect(hasActiveSmsConsent(ORG, PHONE)).resolves.toBe(true);
    mockFindOne.mockReturnValue({ lean: async () => ({ consented: false, status: 'unknown' }) });
    await expect(hasActiveSmsConsent(ORG, PHONE)).resolves.toBe(false);
  });
});

describe('STOP', () => {
  test('STOP revokes consent for that phone', async () => {
    await revokeSmsConsentOnStop(ORG, PHONE, 'STOP');
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { organizationId: ORG, phone: '+18015550142' },
      expect.objectContaining({
        $set: expect.objectContaining({
          consented: false,
          status: 'revoked',
          source: 'stop',
          revokeKeyword: 'STOP',
        }),
      }),
      { upsert: true },
    );
  });
});

describe('DealersCloud / ADF payload', () => {
  test('maps a TCPA opt-in when the payload carries one', () => {
    expect(readPayloadSmsConsent('<tcpaoptin>true</tcpaoptin>')).toBe(true);
    expect(readPayloadSmsConsent('TCPA Opt-In: yes')).toBe(true);
    expect(readPayloadSmsConsent('<smsConsent>false</smsConsent>')).toBe(false);
  });

  test('returns null when the DealersCloud payload has no SMS consent field', () => {
    expect(readPayloadSmsConsent('<adf><prospect><customer><contact><phone>8015550142</phone></contact></customer></prospect></adf>')).toBeNull();
  });

  test('records no consent when the import payload has no SMS field', async () => {
    const result = await applyImportedSmsConsent({
      organizationId: ORG,
      phone: PHONE,
      rawPayload: '<adf><prospect></prospect></adf>',
      source: 'dealerscloud_credit_app',
    });
    expect(result).toEqual({ mapped: false, consented: false });
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { organizationId: ORG, phone: '+18015550142' },
      expect.objectContaining({
        $set: expect.objectContaining({ consented: false, status: 'unknown', source: 'dealerscloud_credit_app' }),
      }),
      { upsert: true },
    );
  });
});
