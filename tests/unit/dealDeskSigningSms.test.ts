/**
 * Signing SMS opt-out. The flag stays off unless a test turns it on.
 * Nothing here talks to Telnyx or Mongo.
 */
const mockIsSmsOptedOut = jest.fn();
const mockSendAutomatedSms = jest.fn();
const mockSendSmsFromUser = jest.fn();
const mockHasActiveSmsConsent = jest.fn();
const mockWithinHours = jest.fn();

jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));
jest.mock('../../src/services/communication.service', () => ({
  isSmsOptedOut: (...args: unknown[]) => mockIsSmsOptedOut(...args),
  sendAutomatedSms: (...args: unknown[]) => mockSendAutomatedSms(...args),
  sendSmsFromUser: (...args: unknown[]) => mockSendSmsFromUser(...args),
}));
jest.mock('../../src/services/smsConsent', () => ({
  hasActiveSmsConsent: (...args: unknown[]) => mockHasActiveSmsConsent(...args),
}));
jest.mock('../../src/utils/sendingWindow', () => ({
  isWithinSendingHours: (...args: unknown[]) => mockWithinHours(...args),
}));

import { sendSigningSms } from '../../src/services/dealDesk/autoAdvance';
import { deliverSigningDraft } from '../../src/services/dealDesk/autoAdvanceDecision';
import { autoSigningTextEnabled } from '../../src/services/dealDesk/flags';

const deal = {
  organizationId: 'org1',
  customer: { firstName: 'Dana', lastName: 'Cole', phone: '8015550142', leadId: 'lead1' },
  salesperson: { id: 'sp1', name: 'Sam Sales' },
};

beforeEach(() => {
  delete process.env.DEAL_DESK_AUTO_SIGNING_TEXT;
  mockIsSmsOptedOut.mockReset().mockResolvedValue(false);
  mockSendAutomatedSms.mockReset().mockResolvedValue(true);
  mockSendSmsFromUser.mockReset().mockResolvedValue({});
  mockHasActiveSmsConsent.mockReset().mockResolvedValue(true);
  mockWithinHours.mockReset().mockReturnValue(true);
});

afterEach(() => {
  delete process.env.DEAL_DESK_AUTO_SIGNING_TEXT;
});

describe('signing SMS opt-out', () => {
  test('the signing text flag stays off by default and sends nothing', async () => {
    expect(autoSigningTextEnabled()).toBe(false);
    await expect(sendSigningSms(deal, 'Come in to sign.')).resolves.toBe(false);
    expect(mockIsSmsOptedOut).not.toHaveBeenCalled();
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(mockSendSmsFromUser).not.toHaveBeenCalled();
  });

  test('an opted-out number is not texted when the flag is on', async () => {
    process.env.DEAL_DESK_AUTO_SIGNING_TEXT = 'true';
    mockIsSmsOptedOut.mockResolvedValue(true);
    await expect(sendSigningSms(deal, 'Come in to sign.')).resolves.toBe(false);
    expect(mockIsSmsOptedOut).toHaveBeenCalledWith('org1', '8015550142');
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(mockSendSmsFromUser).not.toHaveBeenCalled();
  });

  test('a number that has not opted out is sent through sendAutomatedSms', async () => {
    process.env.DEAL_DESK_AUTO_SIGNING_TEXT = 'on';
    await expect(sendSigningSms(deal, 'Come in to sign.')).resolves.toBe(true);
    expect(mockIsSmsOptedOut).toHaveBeenCalledWith('org1', '8015550142');
    expect(mockSendAutomatedSms).toHaveBeenCalledWith({
      orgId: 'org1',
      toPhone: '8015550142',
      body: 'Come in to sign.',
      customerName: 'Dana Cole',
      leadId: 'lead1',
    });
    expect(mockSendSmsFromUser).not.toHaveBeenCalled();
  });

  test('sendAutomatedSms returning false is treated as not sent', async () => {
    process.env.DEAL_DESK_AUTO_SIGNING_TEXT = 'yes';
    mockSendAutomatedSms.mockResolvedValue(false);
    await expect(sendSigningSms(deal, 'Come in to sign.')).resolves.toBe(false);
  });

  test('no consent means the signing text is not sent', async () => {
    process.env.DEAL_DESK_AUTO_SIGNING_TEXT = 'true';
    mockHasActiveSmsConsent.mockResolvedValue(false);
    await expect(sendSigningSms(deal, 'Come in to sign.')).resolves.toBe(false);
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  test('a skipped send leaves the signing draft pending', async () => {
    const saved: any[] = [];
    const result = await deliverSigningDraft(
      { ...deal, vehicle: { year: 2020, make: 'Honda', model: 'Civic' }, selectedLender: { name: 'Credit Union A' } },
      { save: async (draft) => void saved.push(draft), send: async () => false },
      { enabled: true },
    );
    expect(result.sent).toBe(false);
    expect(result.status).toBe('pending');
    expect(saved[0].status).toBe('pending');
    expect(saved[0].sentAt).toBeUndefined();
  });
});
