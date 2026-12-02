/**
 * SuprahPay fixes from the new Stripe account's testing (2026-12-02).
 * Revenue Trend: each payment counts in the Utah month it was paid.
 * Live refresh: open SuprahPay screens get a signal that carries nothing.
 */
import { PAID_DAY, PAID_MONTH, fillMonthlyRevenue, lastMonths, paidSince, utahMonthOf, utahMonthStart } from '../../src/utils/paymentTrend';
import { SUPRAHPAY_CHANGED, signalSuprahPayChange } from '../../src/utils/suprahPayLive';
import { emitToOrg } from '../../src/utils/socketEmitter';

jest.mock('../../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn() }));

describe('Open SuprahPay screens refresh themselves', () => {
  beforeEach(() => jest.clearAllMocks());

  it("tells the dealership's room to reload, with no amount, name or id", () => {
    signalSuprahPayChange('org-1');
    expect(emitToOrg).toHaveBeenCalledWith('org-1', SUPRAHPAY_CHANGED, {});
    expect(SUPRAHPAY_CHANGED).toBe('suprahpay:changed');
  });

  it("sends nothing without a dealership, or for Suprah's own billing", () => {
    for (const id of ['', '   ', null, undefined, 'suprah']) signalSuprahPayChange(id);
    expect(emitToOrg).not.toHaveBeenCalled();
  });

  it('a failed signal never stops the payment change', () => {
    (emitToOrg as jest.Mock).mockImplementationOnce(() => { throw new Error('socket down'); });
    expect(() => signalSuprahPayChange('org-1')).not.toThrow();
  });
});

describe('Revenue Trend: Utah months, by the day a payment was paid', () => {
  it('a Utah evening at the end of November is still November (UTC already says December)', () => {
    const lateNov30 = new Date('2026-12-01T05:00:00Z'); // 10 PM on November 30 in Utah
    expect(utahMonthOf(lateNov30)).toEqual({ year: 2026, month: 11 });
    expect(lastMonths(lateNov30, 2).months).toEqual([{ year: 2026, month: 10 }, { year: 2026, month: 11 }]);
    expect(utahMonthOf(new Date('2026-12-01T07:30:00Z'))).toEqual({ year: 2026, month: 12 }); // 12:30 AM December 1
  });

  it('the year turns over at midnight in Utah', () => {
    const newYearsEve = new Date('2027-01-01T03:00:00Z'); // 8 PM December 31 in Utah
    expect(lastMonths(newYearsEve, 3).months).toEqual([
      { year: 2026, month: 10 }, { year: 2026, month: 11 }, { year: 2026, month: 12 },
    ]);
  });

  it('a month starts at midnight Utah time, winter and summer', () => {
    expect(utahMonthStart({ year: 2026, month: 12 }).toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(utahMonthStart({ year: 2026, month: 7 }).toISOString()).toBe('2026-07-01T06:00:00.000Z');
    expect(utahMonthStart({ year: 2026, month: 3 }).toISOString()).toBe('2026-03-01T07:00:00.000Z');
    expect(lastMonths(new Date('2026-12-02T15:00:00Z'), 6).start.toISOString()).toBe('2026-07-01T06:00:00.000Z');
  });

  it('a payment counts on its paid day; older ones without a paid day count on the day they were made', () => {
    expect(PAID_DAY).toEqual({ $ifNull: ['$paidAt', '$createdAt'] });
    expect(PAID_MONTH).toEqual({
      year: { $year: { date: PAID_DAY, timezone: 'America/Denver' } },
      month: { $month: { date: PAID_DAY, timezone: 'America/Denver' } },
    });
    const start = new Date('2026-07-01T06:00:00Z');
    expect(paidSince(start)).toEqual({ $or: [{ paidAt: { $gte: start } }, { paidAt: null, createdAt: { $gte: start } }] });
  });

  it('months still fill with 0 and the money is rounded to cents', () => {
    const { months } = lastMonths(new Date('2026-12-02T15:00:00Z'), 2);
    expect(fillMonthlyRevenue(months, [{ _id: { year: 2026, month: 12 }, revenue: 80.005 }])).toEqual([
      { year: 2026, month: 11, revenue: 0 },
      { year: 2026, month: 12, revenue: 80.01 },
    ]);
  });
});
