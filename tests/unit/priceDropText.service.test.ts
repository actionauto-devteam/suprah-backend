const mockConfig = { frontendUrl: 'https://cars.example.com/' };
const mockOrgFindById = jest.fn();
const mockAutomationExists = jest.fn();
const mockLogCreate = jest.fn();
const mockLogUpdateOne = jest.fn();
const mockLogExists = jest.fn();
const mockSendAutomatedSms = jest.fn();
const mockIsSmsOptedOut = jest.fn();
const mockCheckContactForSend = jest.fn();
const mockIsWithinSendingHours = jest.fn();
const mockStampLeadCampaign = jest.fn();

jest.mock('../../src/config', () => ({ __esModule: true, default: mockConfig }));
jest.mock('../../src/models/Organization.model', () => ({ __esModule: true, default: { findById: mockOrgFindById } }));
jest.mock('../../src/models/CrmAutomation.model', () => ({ __esModule: true, default: { exists: mockAutomationExists } }));
jest.mock('../../src/models/PriceDropTextLog.model', () => ({
  __esModule: true,
  default: { create: mockLogCreate, updateOne: mockLogUpdateOne, exists: mockLogExists },
}));
jest.mock('../../src/services/communication.service', () => ({
  sendAutomatedSms: mockSendAutomatedSms,
  isSmsOptedOut: mockIsSmsOptedOut,
  SmsDeliveryUncertainError: class SmsDeliveryUncertainError extends Error {},
}));
jest.mock('../../src/services/contactRestriction.service', () => ({
  ...jest.requireActual('../../src/services/contactRestriction.service'),
  checkContactForSend: mockCheckContactForSend,
}));
jest.mock('../../src/utils/sendingWindow', () => ({ isWithinSendingHours: mockIsWithinSendingHours }));
jest.mock('../../src/utils/leadActivity', () => ({ stampLeadCampaign: mockStampLeadCampaign }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import {
  PRICE_DROP_TEXT_COOLDOWN_MS,
  PRICE_DROP_TEXT_SENDER,
  PRICE_DROP_TEXT_SKIP,
  buildPriceDropText,
  sendPriceDropTexts,
} from '../../src/services/priceDropText.service';
import { ContactRestrictedError } from '../../src/services/contactRestriction.service';
import { SmsDeliveryUncertainError } from '../../src/services/communication.service';

const changedAt = new Date('2026-12-03T17:00:00.000Z');

function org(metadata: Record<string, unknown> = { priceDropTexts: { enabled: true } }, name = 'Action Auto Sales and Finance') {
  mockOrgFindById.mockReturnValue({ select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue({ name, metadata }) })) });
}

function input(leads: any[]) {
  return {
    vehicle: { _id: 'vehicle-1', organizationId: 'org-1' } as any,
    matches: leads.map((lead) => ({ lead, matchMethod: 'vin' as const })),
    vehicleLabel: '2022 Toyota Camry SE',
    previousPrice: 18995,
    newPrice: 17495.4,
    priceChangedAt: changedAt,
  };
}

const lead = (extra: Record<string, unknown> = {}) => ({ _id: 'lead-1', firstName: 'Maria', lastName: 'Lopez', email: 'maria@example.com', phone: '+13035551234', ...extra });

describe('buildPriceDropText', () => {
  afterEach(() => {
    mockConfig.frontendUrl = 'https://cars.example.com/';
  });

  it('writes a short plain text with the old and new price, a link, and the STOP line', () => {
    expect(buildPriceDropText({
      firstName: 'Maria',
      dealerName: 'Action Auto Sales and Finance',
      vehicleLabel: '2022 Toyota Camry SE',
      vehicleId: 'vehicle-1',
      previousPrice: 18995,
      newPrice: 17495.4,
    })).toBe([
      'Hi Maria, this is Action Auto Sales and Finance.',
      'Price drop: the 2022 Toyota Camry SE you asked about went from $18,995 to $17,495.',
      'See it here: https://cars.example.com/vehicle/vehicle-1',
      'Reply STOP to opt out.',
    ].join('\n'));
  });

  it('keeps the text plain: accents become plain letters and emoji are dropped', () => {
    const text = buildPriceDropText({ firstName: 'José', dealerName: 'Action Auto 🚗', vehicleLabel: 'Citroën C4', vehicleId: 'v', previousPrice: 1000, newPrice: 500 });
    expect(text).toContain('Hi Jose, this is Action Auto.');
    expect(text).toContain('the Citroen C4 you asked');
    expect(/^[\x20-\x7E\n]*$/.test(text)).toBe(true);
  });

  it.each([['Unknown'], ['customer'], ['Pat2'], ['pat@example.com'], [''], ['A'.repeat(31)]])('greets %p as "there"', (firstName) => {
    expect(buildPriceDropText({ firstName, dealerName: 'Dealer', vehicleLabel: 'Car', vehicleId: 'v', previousPrice: 1000, newPrice: 500 }))
      .toMatch(/^Hi there, this is Dealer\./);
  });

  it('leaves the link out when the site address is not set', () => {
    mockConfig.frontendUrl = '';
    const text = buildPriceDropText({ firstName: 'Maria', dealerName: 'Dealer', vehicleLabel: 'Car', vehicleId: 'v', previousPrice: 1000, newPrice: 500 });
    expect(text).not.toContain('See it here');
    expect(text.endsWith('Reply STOP to opt out.')).toBe(true);
  });
});

describe('sendPriceDropTexts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    org();
    mockAutomationExists.mockResolvedValue(null);
    mockLogCreate.mockImplementation(async (entry: any) => ({ _id: 'log-1', ...entry }));
    mockLogUpdateOne.mockResolvedValue({ modifiedCount: 1 });
    mockLogExists.mockResolvedValue(null);
    mockSendAutomatedSms.mockResolvedValue(true);
    mockIsSmsOptedOut.mockResolvedValue(false);
    mockCheckContactForSend.mockResolvedValue({ status: 'allowed' });
    mockIsWithinSendingHours.mockReturnValue(true);
    mockStampLeadCampaign.mockResolvedValue(undefined);
  });

  it('does nothing while the admin switch is off', async () => {
    org({});
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(mockLogCreate).not.toHaveBeenCalled();
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('does nothing while an active price drop automation exists', async () => {
    mockAutomationExists.mockResolvedValue({ _id: 'automation-1' });
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(mockAutomationExists).toHaveBeenCalledWith({ organizationId: 'org-1', status: 'active', 'trigger.event': 'vehicle_price_dropped' });
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('does nothing when it cannot tell whether such an automation exists', async () => {
    mockAutomationExists.mockRejectedValue(new Error('db down'));
    await sendPriceDropTexts(input([lead()]));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('does nothing when the setting cannot be read', async () => {
    mockOrgFindById.mockImplementation(() => { throw new Error('db down'); });
    await sendPriceDropTexts(input([lead()]));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('saves the text as sending first, sends it from the dealership number, then marks it sent', async () => {
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 1, skipped: 0, failed: 0 });

    const claim = mockLogCreate.mock.calls[0][0];
    expect(claim).toMatchObject({
      organizationId: 'org-1',
      vehicleId: 'vehicle-1',
      leadId: 'lead-1',
      leadPhone: '+13035551234',
      phoneKey: '+13035551234',
      priceChangedAt: changedAt,
      matchMethod: 'vin',
      status: 'sending',
    });
    expect(claim.message).toContain('went from $18,995 to $17,495.');
    expect(mockSendAutomatedSms).toHaveBeenCalledWith({
      orgId: 'org-1',
      toPhone: '+13035551234',
      body: claim.message,
      leadId: 'lead-1',
      customerName: 'Maria Lopez',
      senderName: PRICE_DROP_TEXT_SENDER,
      uncertainOnTransportError: true,
    });
    expect(mockLogCreate.mock.invocationCallOrder[0]).toBeLessThan(mockSendAutomatedSms.mock.invocationCallOrder[0]);
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'sent', sentAt: expect.any(Date) } });
    expect(mockStampLeadCampaign).toHaveBeenCalledWith('lead-1', 'price_drop', expect.any(Date));
    expect(mockCheckContactForSend).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', phone: '+13035551234', leadId: 'lead-1' }),
      expect.objectContaining({ channel: 'sms', purpose: 'price_drop' }),
    );
  });

  it('skips leads with no phone without saving anything', async () => {
    await sendPriceDropTexts(input([lead({ phone: '  ' })]));
    expect(mockLogCreate).not.toHaveBeenCalled();
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('texts the same phone number only once per price drop', async () => {
    const stats = await sendPriceDropTexts(input([lead(), lead({ _id: 'lead-2', phone: '(303) 555-1234' })]));
    expect(stats).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
  });

  it('skips a number that already got a price drop text in the last 7 days', async () => {
    mockLogExists.mockResolvedValue({ _id: 'older' });
    const before = Date.now();

    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });

    const query = mockLogExists.mock.calls[0][0];
    expect(query).toMatchObject({ organizationId: 'org-1', phoneKey: '+13035551234', status: { $in: ['sending', 'sent'] } });
    const cutoff = query.createdAt.$gte.getTime();
    expect(cutoff).toBeGreaterThanOrEqual(before - PRICE_DROP_TEXT_COOLDOWN_MS - 1000);
    expect(cutoff).toBeLessThanOrEqual(Date.now() - PRICE_DROP_TEXT_COOLDOWN_MS + 1000);
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.recentText }));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it.each([
    ['replied STOP', () => mockIsSmsOptedOut.mockResolvedValue(true), PRICE_DROP_TEXT_SKIP.optedOut],
    ['is outside texting hours', () => mockIsWithinSendingHours.mockReturnValue(false), PRICE_DROP_TEXT_SKIP.outsideHours],
  ])('skips a lead who %s', async (_label, arrange, reason) => {
    arrange();
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', skippedReason: reason }));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('skips a demo number', async () => {
    await sendPriceDropTexts(input([lead({ phone: '+18015550123' })]));
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.demo }));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('skips a number that cannot get texts and says why', async () => {
    await sendPriceDropTexts(input([lead({ phone: '555-0100' })]));
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', skippedReason: 'The phone number is missing digits.', phoneKey: '5550100' }));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('skips a customer marked Do Not Contact', async () => {
    mockCheckContactForSend.mockResolvedValue({ status: 'restricted', leadIds: ['lead-1'], onThisLead: true });
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', skippedReason: expect.stringContaining('Do Not Contact') }));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('records a failure, and sends nothing, when the Do Not Contact check is unavailable', async () => {
    mockCheckContactForSend.mockResolvedValue({ status: 'unavailable' });
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(mockLogCreate).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', failureReason: expect.any(String) }));
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('sends nothing when another run already saved this text', async () => {
    mockLogCreate.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
  });

  it('marks the text skipped when the sender reports the customer opted out', async () => {
    mockSendAutomatedSms.mockResolvedValue(false);
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.optedOut } });
    expect(mockStampLeadCampaign).not.toHaveBeenCalled();
  });

  it('marks the text skipped when the sender blocks it for Do Not Contact', async () => {
    mockSendAutomatedSms.mockRejectedValue(new ContactRestrictedError({ status: 'restricted', leadIds: ['lead-1'], onThisLead: true }));
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'skipped', skippedReason: expect.stringContaining('Do Not Contact') } });
  });

  it('counts a text the carrier accepted as sent even when saving the message record failed, so the 7-day limit still holds', async () => {
    mockSendAutomatedSms.mockRejectedValue(new (SmsDeliveryUncertainError as any)('accepted but not saved', { messageId: 'm-1', providerMessageId: 'p-1' }));
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'sent', sentAt: expect.any(Date) } });
    expect(mockLogUpdateOne).not.toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ status: 'failed' }) });
    expect(mockStampLeadCampaign).toHaveBeenCalledWith('lead-1', 'price_drop', expect.any(Date));
  });

  it('never marks a text failed after the carrier took it, even if saving the result breaks', async () => {
    mockLogUpdateOne.mockRejectedValueOnce(new Error('db blip'));
    await sendPriceDropTexts(input([lead()]));
    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
    expect(mockLogUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'sent', sentAt: expect.any(Date) } });
    expect(mockLogUpdateOne).not.toHaveBeenCalledWith(expect.anything(), { $set: expect.objectContaining({ status: 'failed' }) });
  });

  it('skips the text when another run claimed the same number at the same moment', async () => {
    mockLogExists.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: 'other-run' });
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(mockLogExists.mock.calls[1][0]).toMatchObject({
      _id: { $ne: 'log-1' },
      organizationId: 'org-1',
      phoneKey: '+13035551234',
      status: { $in: ['sending', 'sent'] },
    });
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'skipped', skippedReason: PRICE_DROP_TEXT_SKIP.recentText } });
  });

  it('marks the text failed, and sends nothing, when the check right after the claim breaks, so the number is not blocked for 7 days', async () => {
    mockLogExists.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('db blip'));
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'failed', failureReason: 'db blip' } });
  });

  it('marks the text failed, and sends nothing, when saving the skip after another claim breaks', async () => {
    mockLogExists.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: 'other-run' });
    mockLogUpdateOne.mockRejectedValueOnce(new Error('db blip')).mockResolvedValueOnce({ modifiedCount: 1 });
    await expect(sendPriceDropTexts(input([lead()]))).resolves.toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(mockSendAutomatedSms).not.toHaveBeenCalled();
    expect(mockLogUpdateOne).toHaveBeenLastCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'failed', failureReason: 'db blip' } });
  });

  it('marks the text failed and keeps going with the next lead when sending breaks', async () => {
    mockSendAutomatedSms.mockRejectedValueOnce(new Error('carrier down')).mockResolvedValueOnce(true);
    mockLogCreate
      .mockImplementationOnce(async (entry: any) => ({ _id: 'log-1', ...entry }))
      .mockImplementationOnce(async (entry: any) => ({ _id: 'log-2', ...entry }));

    const stats = await sendPriceDropTexts(input([lead(), lead({ _id: 'lead-2', phone: '+14155552671' })]));

    expect(stats).toEqual({ sent: 1, skipped: 0, failed: 1 });
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-1', status: 'sending' }, { $set: { status: 'failed', failureReason: 'carrier down' } });
    expect(mockLogUpdateOne).toHaveBeenCalledWith({ _id: 'log-2', status: 'sending' }, { $set: { status: 'sent', sentAt: expect.any(Date) } });
  });
});
