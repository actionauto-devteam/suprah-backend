/**
 * Missing-item reminders: flag, 3-send cap, quiet hours, and stop on receipt.
 */
const mockUpdateOne = jest.fn();
const mockFind = jest.fn();
const mockFindById = jest.fn();
const mockGate = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
    find: (...args: unknown[]) => mockFind(...args),
    findById: (...args: unknown[]) => mockFindById(...args),
  },
}));
jest.mock('../../src/services/dealDesk/automatedCustomerText', () => ({
  gateAutomatedCustomerText: (...args: unknown[]) => mockGate(...args),
  sendGatedAutomatedCustomerText: jest.fn(),
}));

import {
  MISSING_ITEM_REMINDER_LIMIT,
  dealStillCollectingItems,
  deliverMissingItemReminder,
  missingItemReminderBody,
  nextDayTenAm,
  nextMissingItemDueAt,
} from '../../src/services/dealDesk/missingItemAutoText';
import { missingItemAutoTextEnabled } from '../../src/services/dealDesk/flags';

const NOON = new Date('2026-01-15T19:00:00.000Z');

function collectingDeal(extra: Record<string, unknown> = {}) {
  return {
    _id: 'deal1',
    organizationId: 'org1',
    stage: 'submitted',
    customer: { firstName: 'Dana', lastName: 'Cole', phone: '8015550142' },
    fourSquare: { purchaseType: 'finance' },
    documents: [],
    missingItemReminders: { sentCount: 0, nextDueAt: NOON },
    ...extra,
  };
}

beforeEach(() => {
  delete process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT;
  mockUpdateOne.mockReset().mockResolvedValue({});
  mockFind.mockReset();
  mockFindById.mockReset();
  mockGate.mockReset().mockResolvedValue({ allowed: true, reason: 'ok' });
});

afterEach(() => {
  delete process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT;
});

describe('missing item reminder flag and copy', () => {
  test('the flag stays off unless it is exactly true', () => {
    expect(missingItemAutoTextEnabled()).toBe(false);
    process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT = 'yes';
    expect(missingItemAutoTextEnabled()).toBe(false);
    process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT = 'true';
    expect(missingItemAutoTextEnabled()).toBe(true);
  });

  test('the reminder never asks for SSN or date of birth', () => {
    const body = missingItemReminderBody(collectingDeal());
    expect(body).toMatch(/still need/i);
    expect(body).toContain('Reply STOP to opt out.');
    expect(body).not.toMatch(/ssn|social security|date of birth|\bdob\b/i);
  });
});

describe('schedule', () => {
  test('second reminder is two hours later and the third is next day 10 AM Denver', () => {
    const first = new Date('2026-01-15T18:00:00.000Z');
    expect(nextMissingItemDueAt(1, first, first)?.getTime()).toBe(first.getTime() + 2 * 60 * 60 * 1000);
    const third = nextDayTenAm(first);
    expect(third.toISOString()).toBe('2026-01-16T17:00:00.000Z');
    expect(nextMissingItemDueAt(2, first, first)?.toISOString()).toBe(third.toISOString());
    expect(MISSING_ITEM_REMINDER_LIMIT).toBe(3);
  });
});

describe('delivery', () => {
  test('flag off sends nothing', async () => {
    const send = jest.fn();
    await expect(deliverMissingItemReminder(collectingDeal(), { now: NOON, send })).resolves.toEqual({
      action: 'skip',
      reason: 'flag_off',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('quiet hours defer the reminder', async () => {
    process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT = 'true';
    mockGate.mockResolvedValue({ allowed: false, reason: 'quiet_hours' });
    const send = jest.fn();
    await expect(deliverMissingItemReminder(collectingDeal(), { now: new Date('2026-01-16T05:00:00.000Z'), send })).resolves.toEqual({
      action: 'defer',
      reason: 'quiet_hours',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('stops as soon as the items are received', async () => {
    process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT = 'true';
    const deal = collectingDeal({
      fourSquare: { purchaseType: 'cash', downPaymentMethod: 'cash' },
      documents: [{ kind: 'drivers_license' }],
      customer: { firstName: 'Dana', lastName: 'Cole', phone: '8015550142' },
    });
    expect(dealStillCollectingItems(deal)).toBe(false);
    const send = jest.fn();
    await expect(deliverMissingItemReminder(deal, { now: NOON, send })).resolves.toEqual({
      action: 'skip',
      reason: 'stopped',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('stops when the deal moves on', async () => {
    process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT = 'true';
    const send = jest.fn();
    await expect(deliverMissingItemReminder(collectingDeal({ stage: 'structured' }), { now: NOON, send })).resolves.toEqual({
      action: 'skip',
      reason: 'stopped',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('sends at most 3 reminders', async () => {
    process.env.DEAL_DESK_MISSING_ITEM_AUTO_TEXT = 'true';
    const send = jest.fn().mockResolvedValue(true);
    const first = await deliverMissingItemReminder(collectingDeal(), { now: NOON, send });
    expect(first).toEqual({ action: 'send', sentCount: 1 });

    const second = await deliverMissingItemReminder(
      collectingDeal({ missingItemReminders: { sentCount: 1, lastSentAt: NOON, nextDueAt: NOON } }),
      { now: NOON, send },
    );
    expect(second).toEqual({ action: 'send', sentCount: 2 });

    const third = await deliverMissingItemReminder(
      collectingDeal({ missingItemReminders: { sentCount: 2, lastSentAt: NOON, nextDueAt: NOON } }),
      { now: NOON, send },
    );
    expect(third).toEqual({ action: 'send', sentCount: 3 });

    const fourth = await deliverMissingItemReminder(
      collectingDeal({ missingItemReminders: { sentCount: 3, lastSentAt: NOON, nextDueAt: NOON } }),
      { now: NOON, send },
    );
    expect(fourth).toEqual({ action: 'skip', reason: 'limit' });
    expect(send).toHaveBeenCalledTimes(3);
  });
});
