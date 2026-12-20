const mockLeadFindOneAndUpdate = jest.fn();
const mockDealExists = jest.fn();
const mockOptOutFindOne = jest.fn();
const mockConversationFindOne = jest.fn();
const mockCheckContact = jest.fn();
const mockResolveSalesRep = jest.fn();
const mockWithinHours = jest.fn();
const mockHasConsent = jest.fn();

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOneAndUpdate: mockLeadFindOneAndUpdate },
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { exists: mockDealExists },
}));
jest.mock('../../src/models/SmsOptOut.model', () => ({
  __esModule: true,
  default: { findOne: mockOptOutFindOne },
}));
jest.mock('../../src/models/communication.model', () => ({
  __esModule: true,
  Conversation: { findOne: mockConversationFindOne },
}));
jest.mock('../../src/services/contactRestriction.service', () => ({
  checkContactForSend: (...args: unknown[]) => mockCheckContact(...args),
}));
jest.mock('../../src/services/aiSalesRepSettings.service', () => ({
  resolveSalesRepSettings: (...args: unknown[]) => mockResolveSalesRep(...args),
}));
jest.mock('../../src/utils/sendingWindow', () => ({
  isWithinSendingHours: (...args: unknown[]) => mockWithinHours(...args),
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/smsConsent', () => ({
  hasActiveSmsConsent: (...args: unknown[]) => mockHasConsent(...args),
}));

import { canSendAutomatedText, checkTextConsentIfPresent } from '../../src/services/aiSalesRepGate.service';

const lead = { _id: 'lead-1', organizationId: 'org-1', phone: '+13855550100', email: 'a@example.test' };

function chain(value: any) {
  return { select: () => ({ lean: () => Promise.resolve(value) }) };
}

describe('AI sales rep outbound gates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveSalesRep.mockResolvedValue({ active: true, enabled: true, mode: 'live', displayName: 'Alex', envOn: true });
    mockConversationFindOne.mockReturnValue(chain(null));
    mockOptOutFindOne.mockReturnValue(chain(null));
    mockCheckContact.mockResolvedValue({ status: 'allowed' });
    mockDealExists.mockResolvedValue(null);
    mockWithinHours.mockReturnValue(true);
    mockHasConsent.mockResolvedValue(true);
  });

  it('blocks every send when the sales rep switch is off', async () => {
    mockResolveSalesRep.mockResolvedValue({ active: false, enabled: false, mode: 'draft', displayName: 'Alex', envOn: false });
    await expect(canSendAutomatedText(lead, { proactive: false })).resolves.toMatchObject({ ok: false, code: 'sales_rep_off' });
  });

  it('blocks opted-out numbers', async () => {
    mockOptOutFindOne.mockReturnValue(chain({ optedOut: true }));
    await expect(canSendAutomatedText(lead, { proactive: false })).resolves.toMatchObject({ ok: false, code: 'opted_out' });
  });

  it('blocks paused leads', async () => {
    await expect(canSendAutomatedText({ ...lead, aiPausedAt: new Date() }, { proactive: false })).resolves.toMatchObject({ ok: false, code: 'paused' });
  });

  it('blocks leads attached to an open Deal Desk deal', async () => {
    mockDealExists.mockResolvedValue({ _id: 'deal-1' });
    await expect(canSendAutomatedText(lead, { proactive: false })).resolves.toMatchObject({ ok: false, code: 'open_deal' });
  });

  it('blocks proactive texts outside quiet hours and allows inbound replies', async () => {
    mockWithinHours.mockReturnValue(false);
    await expect(canSendAutomatedText(lead, { proactive: true })).resolves.toMatchObject({ ok: false, code: 'quiet_hours' });
    await expect(canSendAutomatedText(lead, { proactive: false })).resolves.toMatchObject({ ok: true });
  });

  it('requires granted consent for proactive texts and not for inbound replies', async () => {
    mockHasConsent.mockResolvedValue(false);
    await expect(canSendAutomatedText(lead, { proactive: true })).resolves.toMatchObject({ ok: false, code: 'consent' });
    await expect(canSendAutomatedText(lead, { proactive: false })).resolves.toMatchObject({ ok: true });
    mockHasConsent.mockResolvedValue(true);
    await expect(checkTextConsentIfPresent(lead, { proactive: true })).resolves.toBe(true);
    await expect(canSendAutomatedText(lead, { proactive: true })).resolves.toMatchObject({ ok: true });
  });
});
