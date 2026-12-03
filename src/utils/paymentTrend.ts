/**
 * Revenue Trend on the staff Payments page (2026-11-19): money kept from paid
 * payments in each of the last few months.
 *
 * Since 2026-12-02 each payment counts in the Utah calendar month it was PAID
 * (payments from before paid dates were saved count by the day the invoice
 * was made). Before, it was the month the invoice was requested, in UTC, so a
 * November invoice paid in December, or one paid on a Utah evening at the end
 * of a month, landed in the wrong month. A later refund or lost dispute still
 * comes off the month the payment was paid, the same as Total Revenue.
 */

export const TREND_TIME_ZONE = 'America/Denver';

export type MonthKey = { year: number; month: number };
export type MonthlyRevenue = MonthKey & { revenue: number };

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TREND_TIME_ZONE,
  year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', second: 'numeric',
  hourCycle: 'h23',
});

function utahParts(instant: Date) {
  const parts = partsFormatter.formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** Minutes Utah time is ahead of UTC at that moment (-420 in winter, -360 in summer). */
function utahOffsetMinutes(instant: Date): number {
  const p = utahParts(instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

/** The Utah calendar month a moment falls in. */
export function utahMonthOf(instant: Date): MonthKey {
  const { year, month } = utahParts(instant);
  return { year, month };
}

/** Midnight Utah time on the 1st of a month. */
export function utahMonthStart({ year, month }: MonthKey): Date {
  const localAsUtc = Date.UTC(year, month - 1, 1, 0, 0, 0);
  let instant = localAsUtc - utahOffsetMinutes(new Date(localAsUtc)) * 60000;
  // Once more at the found moment, in case daylight saving changed in between.
  instant = localAsUtc - utahOffsetMinutes(new Date(instant)) * 60000;
  return new Date(instant);
}

/** The last `count` Utah months up to and including the one `now` is in, oldest first. */
export function lastMonths(now: Date, count: number): { months: MonthKey[]; start: Date } {
  const current = utahMonthOf(now);
  const months: MonthKey[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const index = current.year * 12 + (current.month - 1) - i;
    months.push({ year: Math.floor(index / 12), month: (index % 12) + 1 });
  }
  return { months, start: utahMonthStart(months[0]) };
}

/** The day a payment counts as paid: its paid date, or for older payments the day it was made. */
export const PAID_DAY = { $ifNull: ['$paidAt', '$createdAt'] };

/** Paid on or after `start` (older payments without a paid date: made on or after it). */
export function paidSince(start: Date) {
  return { $or: [{ paidAt: { $gte: start } }, { paidAt: null, createdAt: { $gte: start } }] };
}

/** The Utah year and month a payment was paid, for grouping. */
export const PAID_MONTH = {
  year: { $year: { date: PAID_DAY, timezone: TREND_TIME_ZONE } },
  month: { $month: { date: PAID_DAY, timezone: TREND_TIME_ZONE } },
};

/** One entry per month, with 0 for months that had no paid payments. */
export function fillMonthlyRevenue(
  months: MonthKey[],
  rows: Array<{ _id: MonthKey; revenue: number }>,
): MonthlyRevenue[] {
  const byKey = new Map(rows.map((r) => [`${r._id.year}-${r._id.month}`, Number(r.revenue) || 0]));
  return months.map((m) => ({
    ...m,
    revenue: Math.round((byKey.get(`${m.year}-${m.month}`) ?? 0) * 100) / 100,
  }));
}
