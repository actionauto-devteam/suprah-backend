/**
 * Batch of 2026-12-01: payout schedules for dealerships (Phase 3). A super
 * admin sets each dealership to weekly, every two weeks or monthly; Send only
 * works from the payout day (overdue payouts stay sendable); super admins get
 * a bell notification and an email on payout days. Stripe, the database,
 * notifications and email are stand-ins.
 */
jest.mock('stripe', () => {
  const instance = {
    accounts: { retrieve: jest.fn(), create: jest.fn() },
    accountLinks: { create: jest.fn() },
    transfers: { create: jest.fn() },
  };
  return { __esModule: true, default: jest.fn(() => instance), instance };
});
jest.mock('../../src/models/Payment.model', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), find: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(() => Promise.resolve()) },
}));
jest.mock('../../src/models/DealershipPayout.model', () => ({
  __esModule: true,
  default: { aggregate: jest.fn(), create: jest.fn(), updateOne: jest.fn(() => Promise.resolve()), findById: jest.fn(), find: jest.fn() },
}));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/models/SystemConfig.model', () => ({ __esModule: true, default: { updateOne: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/services/email.service', () => ({ __esModule: true, default: { sendEmail: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/services/suprahPaySettings.service', () => ({
  __esModule: true,
  getPlatformSettings: jest.fn(() => Promise.resolve({ feePercent: 0 })),
}));
jest.mock('../../src/utils/safeNotification', () => ({ safeCreateNotification: jest.fn(), notifyOrgAdmins: jest.fn() }));

import Payment from '../../src/models/Payment.model';
import Organization from '../../src/models/Organization.model';
import DealershipPayout from '../../src/models/DealershipPayout.model';
import SystemConfig from '../../src/models/SystemConfig.model';
import User from '../../src/models/User.model';
import emailService from '../../src/services/email.service';
import { notifyOrgAdmins, safeCreateNotification } from '../../src/utils/safeNotification';
import {
  DEFAULT_PAYOUT_SCHEDULE,
  describePayoutSchedule,
  normalizePayoutSchedule,
  parsePayoutScheduleInput,
  payoutCutoff,
  payoutDayLabel,
  payoutDays,
  payoutScheduleView,
  weekStartUtah,
} from '../../src/utils/dealershipPayouts';
import {
  owedByDealership,
  sendDealershipPayout,
  sendPayoutDayNotices,
  setPayoutSchedule,
} from '../../src/services/dealershipPayouts.service';

const stripe = (jest.requireMock('stripe') as { instance: any }).instance;
const payments = Payment as unknown as Record<string, jest.Mock>;
const orgs = Organization as unknown as Record<string, jest.Mock>;
const payouts = DealershipPayout as unknown as Record<string, jest.Mock>;
const configs = SystemConfig as unknown as Record<string, jest.Mock>;
const users = User as unknown as Record<string, jest.Mock>;
const sendEmail = (emailService as unknown as { sendEmail: jest.Mock }).sendEmail;

/** A stand-in for mongoose's query chain (select, sort, limit, then lean). */
function chain(value: unknown) {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.sort = () => q;
  q.limit = () => q;
  q.lean = () => Promise.resolve(value);
  return q;
}

/** Only the clock is faked, so promises still run. */
function at(iso: string) {
  jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'hrtime', 'performance'] });
}

const ORG_ID = '64b7f0c2a1b2c3d4e5f6a001';
const OTHER_ID = '64b7f0c2a1b2c3d4e5f6a002';
const START = new Date('2026-10-01T00:00:00Z');
const READY_ACCOUNT = {
  id: 'acct_dealer', details_submitted: true, payouts_enabled: true, charges_enabled: false,
  capabilities: { transfers: 'active' }, requirements: { currently_due: [], past_due: [] },
};
let paymentNumber = 0;
const paid = (orgId: string, iso: string, amount = 100) => ({
  _id: `64b7f0c2a1b2c3d4e5f6c${String(++paymentNumber).padStart(3, '0')}`,
  organizationId: orgId, status: 'succeeded', amount, suprahFeePercent: 0, paidAt: new Date(iso),
});

beforeEach(() => {
  jest.clearAllMocks();
  payouts.aggregate.mockResolvedValue([]);
});
afterEach(() => jest.useRealTimers());

describe('payout schedules: payout days and what each payout covers', () => {
  // Tuesday, December 1, 2026, 8 am Utah (MST).
  const TUESDAY = new Date('2026-12-01T15:00:00Z');

  it('no schedule saved is weekly on Mondays, exactly like before', () => {
    for (const iso of ['2026-12-01T15:00:00Z', '2026-11-23T06:30:00Z', '2026-11-23T07:30:00Z', '2026-03-11T18:00:00Z', '2026-11-02T08:00:00Z']) {
      const now = new Date(iso);
      expect(payoutCutoff(normalizePayoutSchedule(undefined), now).toISOString()).toBe(weekStartUtah(now).toISOString());
    }
    expect(normalizePayoutSchedule(undefined)).toEqual(DEFAULT_PAYOUT_SCHEDULE);
  });

  it('weekly on a chosen day: the payout day itself counts, the cutoff is 00:00 Utah time that day', () => {
    const friday = { frequency: 'weekly' as const, weekday: 5, monthDay: 1, anchor: null };
    expect(payoutDays(friday, TUESDAY)).toEqual({ last: '2026-11-27', next: '2026-12-04' });
    // Friday Dec 4, 10 am Utah: today is the payout day.
    expect(payoutDays(friday, new Date('2026-12-04T17:00:00Z'))).toEqual({ last: '2026-12-04', next: '2026-12-11' });
    expect(payoutCutoff(friday, TUESDAY).toISOString()).toBe('2026-11-27T07:00:00.000Z');
  });

  it('every two weeks starts on the next chosen weekday, then every 14 days', () => {
    const schedule = parsePayoutScheduleInput({ frequency: 'biweekly', weekday: 1 }, TUESDAY);
    expect(schedule).toEqual({ frequency: 'biweekly', weekday: 1, monthDay: 1, anchor: '2026-12-07' });
    const s = schedule as Exclude<typeof schedule, string>;
    expect(payoutDays(s, TUESDAY)).toEqual({ last: '2026-11-23', next: '2026-12-07' });
    expect(payoutDays(s, new Date('2026-12-07T17:00:00Z'))).toEqual({ last: '2026-12-07', next: '2026-12-21' });
    expect(payoutDays(s, new Date('2026-12-20T17:00:00Z'))).toEqual({ last: '2026-12-07', next: '2026-12-21' });
    // Chosen on the weekday itself: today is the first payout day.
    expect((parsePayoutScheduleInput({ frequency: 'biweekly', weekday: 2 }, TUESDAY) as { anchor: string }).anchor).toBe('2026-12-01');
  });

  it('monthly on a date from the 1st to the 28th, across months, years and daylight saving', () => {
    const fifteenth = { frequency: 'monthly' as const, weekday: 1, monthDay: 15, anchor: null };
    expect(payoutDays(fifteenth, new Date('2026-12-14T17:00:00Z'))).toEqual({ last: '2026-11-15', next: '2026-12-15' });
    expect(payoutDays(fifteenth, new Date('2026-12-15T17:00:00Z'))).toEqual({ last: '2026-12-15', next: '2027-01-15' });
    expect(payoutDays(fifteenth, new Date('2027-01-10T17:00:00Z'))).toEqual({ last: '2026-12-15', next: '2027-01-15' });
    // July is daylight saving time: 00:00 MDT is 06:00 UTC.
    expect(payoutCutoff(fifteenth, new Date('2026-07-20T12:00:00Z')).toISOString()).toBe('2026-07-15T06:00:00.000Z');
  });

  it('only sensible schedules are saved; anything unreadable falls back to weekly on Mondays', () => {
    expect(parsePayoutScheduleInput({ frequency: 'daily' }, TUESDAY)).toBe('Choose weekly, every two weeks or monthly.');
    expect(parsePayoutScheduleInput({ frequency: 'weekly', weekday: 8 }, TUESDAY)).toBe('Choose a day of the week.');
    expect(parsePayoutScheduleInput({ frequency: 'monthly', monthDay: 29 }, TUESDAY)).toBe('Choose a date from the 1st to the 28th.');
    expect(parsePayoutScheduleInput({ frequency: 'monthly', monthDay: '12' }, TUESDAY)).toEqual({ frequency: 'monthly', weekday: 1, monthDay: 12, anchor: null });
    expect(normalizePayoutSchedule({ frequency: 'monthly', monthDay: 31 })).toEqual(DEFAULT_PAYOUT_SCHEDULE);
    // An every-two-weeks anchor on the wrong weekday is not trusted.
    expect(normalizePayoutSchedule({ frequency: 'biweekly', weekday: 1, anchor: '2026-12-08' })).toEqual({ ...DEFAULT_PAYOUT_SCHEDULE, weekday: 1 });
  });

  it('plain words for the screens', () => {
    expect(describePayoutSchedule({ frequency: 'weekly', weekday: 1, monthDay: 1, anchor: null })).toBe('Weekly on Mondays');
    expect(describePayoutSchedule({ frequency: 'biweekly', weekday: 5, monthDay: 1, anchor: '2026-12-04' })).toBe('Every two weeks on Fridays');
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 28].map((d) => describePayoutSchedule({ frequency: 'monthly', weekday: 1, monthDay: d, anchor: null })))
      .toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '28th'].map((d) => `Monthly on the ${d}`));
    expect(payoutDayLabel('2026-12-07')).toBe('Mon, Dec 7');
    expect(payoutScheduleView(undefined, new Date('2026-11-30T17:00:00Z'))).toMatchObject({ label: 'Weekly on Mondays', payoutDayToday: true, lastPayoutDay: '2026-11-30', nextPayoutDay: '2026-12-07' });
  });
});

describe('payout schedules: owed amounts and sending', () => {
  it('each dealership is owed up to its own payout day, from one read of payments', async () => {
    payments.find.mockReturnValue(chain([paid(ORG_ID, '2026-11-25T18:00:00Z'), paid(OTHER_ID, '2026-11-25T18:00:00Z'), paid(OTHER_ID, '2026-11-18T18:00:00Z', 40)]));
    const owed = await owedByDealership(
      [
        { _id: ORG_ID, payoutsStartAt: START, cutoff: new Date('2026-11-30T07:00:00Z') },
        { _id: OTHER_ID, payoutsStartAt: START, cutoff: new Date('2026-11-20T07:00:00Z') },
      ],
      new Date('2026-11-23T07:00:00Z'),
    );
    expect(payments.find).toHaveBeenCalledTimes(1);
    expect(payments.find.mock.calls[0][0].paidAt).toEqual({ $lt: new Date('2026-11-30T07:00:00Z') });
    expect(owed.get(ORG_ID)?.amount).toBe(100);
    expect(owed.get(OTHER_ID)?.amount).toBe(40);
  });

  function dealership(schedule: unknown) {
    orgs.findById.mockReturnValue(chain({
      _id: ORG_ID, name: 'Action Auto Utah',
      suprahPay: { stripeAccountId: 'acct_dealer', payoutConfirmedAccountId: 'acct_dealer', payoutsStartAt: START, payoutSchedule: schedule },
    }));
    orgs.findOneAndUpdate.mockReturnValue(chain({ _id: ORG_ID }));
    stripe.accounts.retrieve.mockResolvedValue(READY_ACCOUNT);
    payouts.create.mockImplementation((doc: any) => Promise.resolve({ _id: 'po-1', createdAt: new Date(), ...doc }));
    payouts.findById.mockReturnValue(chain({ _id: 'po-1', status: 'sent' }));
  }

  it('the server refuses to send before the payout day, and says when it is', async () => {
    at('2026-12-10T18:00:00Z'); // Thursday Dec 10, Utah
    dealership({ frequency: 'monthly', monthDay: 15 });
    // Paid after the last payout day (Nov 15): it waits for Dec 15.
    payments.find.mockReturnValue(chain([paid(ORG_ID, '2026-11-20T18:00:00Z')]));
    await expect(sendDealershipPayout(ORG_ID, 100, 'sa-1')).rejects.toMatchObject({
      statusCode: 409,
      message: 'There is nothing to send to this dealership until its next payout day, Tue, Dec 15.',
    });
    expect(stripe.transfers.create).not.toHaveBeenCalled();
    expect(payouts.create).not.toHaveBeenCalled();
  });

  it('an overdue payout can still be sent, covering payments before the payout day', async () => {
    at('2026-12-10T18:00:00Z');
    dealership({ frequency: 'monthly', monthDay: 15 });
    payments.find.mockReturnValue(chain([paid(ORG_ID, '2026-11-10T18:00:00Z'), paid(ORG_ID, '2026-11-20T18:00:00Z', 55)]));
    stripe.transfers.create.mockResolvedValueOnce({ id: 'tr_1' });
    await sendDealershipPayout(ORG_ID, 100, 'sa-1');
    expect(payouts.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 100, cutoff: new Date('2026-11-15T07:00:00.000Z') }));
    expect(stripe.transfers.create).toHaveBeenCalledTimes(1);
  });
});

describe('payout schedules: setting one (super admins)', () => {
  it('checks the schedule, saves it, and tells the dealership its next payout day', async () => {
    at('2026-12-01T15:00:00Z');
    orgs.findOneAndUpdate.mockReturnValue(chain({ _id: ORG_ID, name: 'Action Auto Utah' }));
    const view = await setPayoutSchedule(ORG_ID, { frequency: 'weekly', weekday: 5 }, '64b7f0c2a1b2c3d4e5f6b001');
    expect(view).toMatchObject({ label: 'Weekly on Fridays', nextPayoutDay: '2026-12-04' });
    const update = orgs.findOneAndUpdate.mock.calls[0][1].$set['suprahPay.payoutSchedule'];
    expect(update).toMatchObject({ frequency: 'weekly', weekday: 5, monthDay: 1, anchor: null });
    expect(notifyOrgAdmins).toHaveBeenCalledWith(
      ORG_ID,
      'admin_broadcast',
      'SuprahPay payout schedule changed',
      "Suprah now sends your dealership's payouts weekly on Fridays. Your next payout day is Fri, Dec 4.",
      { route: '/billing' },
    );
  });

  it('refuses a bad schedule or dealership without saving', async () => {
    await expect(setPayoutSchedule(ORG_ID, { frequency: 'monthly', monthDay: 30 }, 'sa-1')).rejects.toMatchObject({ statusCode: 400 });
    await expect(setPayoutSchedule('not-an-id', { frequency: 'weekly', weekday: 1 }, 'sa-1')).rejects.toMatchObject({ statusCode: 400 });
    expect(orgs.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('payout schedules: the payout day notice', () => {
  // Monday Dec 7, 2026, 8 am Utah.
  const MONDAY = new Date('2026-12-07T15:00:00Z');
  const dealerships = [
    { _id: ORG_ID, name: 'Action Auto Utah', status: 'active', suprahPay: { stripeAccountId: 'acct_a', payoutConfirmedAccountId: 'acct_a', payoutsStartAt: START } },
    // Monthly on the 15th: not today.
    { _id: OTHER_ID, name: 'Second Dealer', status: 'active', suprahPay: { stripeAccountId: 'acct_b', payoutConfirmedAccountId: 'acct_b', payoutsStartAt: START, payoutSchedule: { frequency: 'monthly', monthDay: 15 } } },
  ];

  function setUp(claimed: boolean) {
    orgs.find.mockReturnValue(chain(dealerships));
    payments.find.mockReturnValue(chain([paid(ORG_ID, '2026-12-02T18:00:00Z', 250), paid(OTHER_ID, '2026-12-02T18:00:00Z')]));
    configs.updateOne.mockResolvedValue({ upsertedCount: claimed ? 1 : 0 });
    users.find.mockReturnValue(chain([{ _id: 'sa-1', email: 'admin1@example.com' }, { _id: 'sa-2', email: 'admin2@example.com' }]));
  }

  it('tells every super admin once, by bell and email, about dealerships due today', async () => {
    setUp(true);
    const result = await sendPayoutDayNotices(MONDAY);
    expect(result).toEqual({ sent: true, dueToday: 1, overdue: 0 });
    expect(configs.updateOne).toHaveBeenCalledWith(
      { key: 'payout_day_notice:2026-12-07' },
      expect.anything(),
      { upsert: true },
    );
    expect(safeCreateNotification).toHaveBeenCalledTimes(2);
    expect((safeCreateNotification as jest.Mock).mock.calls[0][0]).toMatchObject({
      title: 'Payout day: 1 dealership to pay',
      message: 'Action Auto Utah: $250.00. Total $250.00. Open Admin, SuprahPay to review and send.',
    });
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'admin1@example.com', subject: 'Suprah AI payout day: 1 dealership to pay (Mon, Dec 7)' });
    expect(sendEmail.mock.calls[0][0].html).not.toMatch(/Second Dealer/);
  });

  it('sends nothing twice on the same day, and nothing on days without a payout due', async () => {
    setUp(false);
    expect(await sendPayoutDayNotices(MONDAY)).toMatchObject({ sent: false, alreadySent: true });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(safeCreateNotification).not.toHaveBeenCalled();

    jest.clearAllMocks();
    payouts.aggregate.mockResolvedValue([]);
    setUp(true);
    // Tuesday: nobody's payout day.
    expect(await sendPayoutDayNotices(new Date('2026-12-08T15:00:00Z'))).toMatchObject({ sent: false, dueToday: 0 });
    expect(configs.updateOne).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('dealership names are made safe in the email', async () => {
    setUp(true);
    orgs.find.mockReturnValue(chain([{ ...dealerships[0], name: '<b>Bad & Co</b>' }]));
    await sendPayoutDayNotices(MONDAY);
    expect(sendEmail.mock.calls[0][0].html).toContain('&lt;b&gt;Bad &amp; Co&lt;/b&gt;');
    expect(sendEmail.mock.calls[0][0].html).not.toContain('<b>Bad');
  });
});
