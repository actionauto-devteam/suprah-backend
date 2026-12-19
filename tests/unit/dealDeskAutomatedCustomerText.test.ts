/**
 * Automated customer texts send only with the flag, active consent, no STOP, and sending hours.
 */
const mockHasConsent = jest.fn();
const mockOptedOut = jest.fn();
const mockSend = jest.fn();
const mockWithinHours = jest.fn();

jest.mock('../../src/services/smsConsent', () => ({
  hasActiveSmsConsent: (...args: unknown[]) => mockHasConsent(...args),
}));
jest.mock('../../src/utils/sendingWindow', () => ({
  isWithinSendingHours: (...args: unknown[]) => mockWithinHours(...args),
}));

import { gateAutomatedCustomerText, sendGatedAutomatedCustomerText } from '../../src/services/dealDesk/automatedCustomerText';

const base = {
  flagEnabled: true,
  organizationId: 'org1',
  phone: '8015550142',
  isOptedOut: (...args: unknown[]) => mockOptedOut(...args),
  hasConsent: (...args: unknown[]) => mockHasConsent(...args),
};

beforeEach(() => {
  mockHasConsent.mockReset().mockResolvedValue(true);
  mockOptedOut.mockReset().mockResolvedValue(false);
  mockSend.mockReset().mockResolvedValue(true);
  mockWithinHours.mockReset().mockReturnValue(true);
});

describe('automated customer text gate', () => {
  test('flag off sends nothing', async () => {
    const result = await sendGatedAutomatedCustomerText({ ...base, flagEnabled: false, body: 'Hi', send: mockSend });
    expect(result).toMatchObject({ allowed: false, reason: 'flag_off', sent: false });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('no consent means no automated text', async () => {
    mockHasConsent.mockResolvedValue(false);
    const result = await sendGatedAutomatedCustomerText({ ...base, body: 'Hi', send: mockSend });
    expect(result).toMatchObject({ allowed: false, reason: 'no_consent', sent: false });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('STOP / opted out blocks the send', async () => {
    mockOptedOut.mockResolvedValue(true);
    await expect(gateAutomatedCustomerText(base)).resolves.toEqual({ allowed: false, reason: 'opted_out' });
  });

  test('quiet hours defer the send', async () => {
    mockWithinHours.mockReturnValue(false);
    await expect(gateAutomatedCustomerText(base)).resolves.toEqual({ allowed: false, reason: 'quiet_hours' });
  });

  test('flag, consent, no STOP, and sending hours allow the text', async () => {
    const result = await sendGatedAutomatedCustomerText({ ...base, body: 'Hi', send: mockSend });
    expect(result).toMatchObject({ allowed: true, sent: true });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
