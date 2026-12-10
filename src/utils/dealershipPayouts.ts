import { keptAmount } from './paymentDispute';

/**
 * What Suprah owes each dealership (2026-11-21, decisions A4, A5, A6, B6).
 *
 * For each customer payment, the dealership's share is what the payment kept
 * (after refunds and a lost dispute) less Suprah's fee recorded on the invoice:
 * its percentage plus its fixed amount (2026-12-11), never more than the
 * payment kept, so a fully refunded payment has no fee. Stripe's own fees are
 * Suprah's cost and never come off; Suprah's fee can be set to cover them. A
 * payment under an open dispute is held until the bank decides. What a
 * dealership is owed is each share minus what earlier payouts already sent for
 * that payment, so a refund after a payout comes off the next one.
 */

const cents = (n: number) => Math.round(n * 100) / 100;

export const PAYOUT_TIME_ZONE = 'America/Denver';
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function zonedParts(instant: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: PAYOUT_TIME_ZONE,
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
    weekday: 'short', hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
    hour: Number(get('hour')), minute: Number(get('minute')), second: Number(get('second')),
    weekday: get('weekday'),
  };
}

/** Minutes Utah time is ahead of UTC at that moment (negative: -420 or -360). */
function utahOffsetMinutes(instant: Date): number {
  const p = zonedParts(instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

/**
 * The start of this week, Monday 00:00 Utah time. Each weekly payout covers
 * payments paid before it ("up to Sunday night").
 */
export function weekStartUtah(now: Date): Date {
  const p = zonedParts(now);
  const daysSinceMonday = Math.max(0, WEEKDAYS.indexOf(p.weekday));
  const localMidnightAsUtc = Date.UTC(p.year, p.month - 1, p.day - daysSinceMonday, 0, 0, 0);
  let instant = localMidnightAsUtc - utahOffsetMinutes(new Date(localMidnightAsUtc)) * 60000;
  // Once more at the found moment, in case daylight saving changed in between.
  instant = localMidnightAsUtc - utahOffsetMinutes(new Date(instant)) * 60000;
  return new Date(instant);
}

/* ─────────────────────── Payout schedules (Phase 3, 2026-12-01) ───────────────────────
 * A super admin sets each dealership's payout schedule: weekly or every two
 * weeks on a weekday, or monthly on a date from the 1st to the 28th. A payout
 * covers card payments paid before the start of its payout day (Utah time).
 * Send appears from the payout day and stays until the payout is sent, so an
 * overdue payout can still be sent. No schedule saved means weekly on Mondays,
 * which is how payouts worked before.
 */

export type PayoutFrequency = 'weekly' | 'biweekly' | 'monthly';

export interface PayoutSchedule {
  frequency: PayoutFrequency;
  /** 1 Monday … 7 Sunday (weekly and every two weeks). */
  weekday: number;
  /** 1–28 (monthly). */
  monthDay: number;
  /** The first payout day of an every-two-weeks schedule (YYYY-MM-DD, Utah). */
  anchor: string | null;
}

export const DEFAULT_PAYOUT_SCHEDULE: PayoutSchedule = { frequency: 'weekly', weekday: 1, monthDay: 1, anchor: null };

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A Utah calendar date, counted in days since 1970-01-01. */
function utahDayNumber(now: Date): number {
  const p = zonedParts(now);
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
}
const isoOfDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const dayOfIso = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
/** 1 Monday … 7 Sunday. */
const weekdayOfDay = (day: number) => ((new Date(day * DAY_MS).getUTCDay() + 6) % 7) + 1;

/** 00:00 Utah time on that Utah calendar day. */
function utahMidnightOfDay(day: number): Date {
  const localMidnightAsUtc = day * DAY_MS;
  let instant = localMidnightAsUtc - utahOffsetMinutes(new Date(localMidnightAsUtc)) * 60000;
  instant = localMidnightAsUtc - utahOffsetMinutes(new Date(instant)) * 60000;
  return new Date(instant);
}

/** Today's date in Utah (YYYY-MM-DD). */
export function utahToday(now: Date): string {
  return isoOfDay(utahDayNumber(now));
}

const isWhole = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

/** A saved schedule, or weekly on Mondays when none is saved (or it is unreadable). */
export function normalizePayoutSchedule(raw: unknown): PayoutSchedule {
  const s = (raw ?? {}) as Partial<PayoutSchedule>;
  const frequency = s.frequency;
  if (frequency === 'monthly' && isWhole(s.monthDay, 1, 28)) {
    return { frequency, weekday: 1, monthDay: s.monthDay, anchor: null };
  }
  if ((frequency === 'weekly' || frequency === 'biweekly') && isWhole(s.weekday, 1, 7)) {
    const anchor = frequency === 'biweekly' && typeof s.anchor === 'string' && ISO_DATE.test(s.anchor) && weekdayOfDay(dayOfIso(s.anchor)) === s.weekday
      ? s.anchor
      : null;
    if (frequency === 'biweekly' && !anchor) return { ...DEFAULT_PAYOUT_SCHEDULE, weekday: s.weekday };
    return { frequency, weekday: s.weekday, monthDay: 1, anchor };
  }
  return { ...DEFAULT_PAYOUT_SCHEDULE };
}

/**
 * A schedule a super admin sent, checked. Every two weeks starts on the next
 * chosen weekday (today, if today is that weekday). Returns the reason when the
 * input can't be used.
 */
export function parsePayoutScheduleInput(body: unknown, now: Date): PayoutSchedule | string {
  const input = (body ?? {}) as Record<string, unknown>;
  const frequency = input.frequency;
  if (frequency !== 'weekly' && frequency !== 'biweekly' && frequency !== 'monthly') {
    return 'Choose weekly, every two weeks or monthly.';
  }
  if (frequency === 'monthly') {
    const monthDay = Number(input.monthDay);
    if (!isWhole(monthDay, 1, 28)) return 'Choose a date from the 1st to the 28th.';
    return { frequency, weekday: 1, monthDay, anchor: null };
  }
  const weekday = Number(input.weekday);
  if (!isWhole(weekday, 1, 7)) return 'Choose a day of the week.';
  if (frequency === 'weekly') return { frequency, weekday, monthDay: 1, anchor: null };
  const today = utahDayNumber(now);
  const first = today + ((weekday - weekdayOfDay(today) + 7) % 7);
  return { frequency, weekday, monthDay: 1, anchor: isoOfDay(first) };
}

/** The latest payout day on or before today, and the next one after today (YYYY-MM-DD, Utah). */
export function payoutDays(schedule: PayoutSchedule, now: Date): { last: string; next: string } {
  const today = utahDayNumber(now);
  if (schedule.frequency === 'monthly') {
    const p = zonedParts(now);
    const d = schedule.monthDay;
    const lastMonthIndex = p.day >= d ? p.month - 1 : p.month - 2;
    const last = Math.floor(Date.UTC(p.year, lastMonthIndex, d) / DAY_MS);
    const next = Math.floor(Date.UTC(p.year, lastMonthIndex + 1, d) / DAY_MS);
    return { last: isoOfDay(last), next: isoOfDay(next) };
  }
  if (schedule.frequency === 'biweekly' && schedule.anchor) {
    const anchor = dayOfIso(schedule.anchor);
    const last = anchor + 14 * Math.floor((today - anchor) / 14);
    return { last: isoOfDay(last), next: isoOfDay(last + 14) };
  }
  const last = today - ((weekdayOfDay(today) - schedule.weekday + 7) % 7);
  return { last: isoOfDay(last), next: isoOfDay(last + 7) };
}

/** A payout covers payments paid before 00:00 Utah time on its latest payout day. */
export function payoutCutoff(schedule: PayoutSchedule, now: Date): Date {
  return utahMidnightOfDay(dayOfIso(payoutDays(schedule, now).last));
}

const ordinal = (n: number) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
};

/** "Weekly on Mondays", "Every two weeks on Fridays", "Monthly on the 15th". */
export function describePayoutSchedule(schedule: PayoutSchedule): string {
  if (schedule.frequency === 'monthly') return `Monthly on the ${ordinal(schedule.monthDay)}`;
  const day = `${WEEKDAY_NAMES[schedule.weekday - 1]}s`;
  return schedule.frequency === 'biweekly' ? `Every two weeks on ${day}` : `Weekly on ${day}`;
}

/** "Mon, Dec 8" for a Utah date (YYYY-MM-DD). */
export function payoutDayLabel(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** Everything the screens need about a dealership's schedule today. */
export function payoutScheduleView(raw: unknown, now: Date) {
  const schedule = normalizePayoutSchedule(raw);
  const { last, next } = payoutDays(schedule, now);
  return {
    frequency: schedule.frequency,
    weekday: schedule.weekday,
    monthDay: schedule.monthDay,
    label: describePayoutSchedule(schedule),
    lastPayoutDay: last,
    nextPayoutDay: next,
    payoutDayToday: last === utahToday(now),
  };
}

export interface PayoutPayment {
  _id: unknown;
  organizationId?: unknown;
  status: string;
  amount: number;
  refundedAmount?: number | null;
  disputeStatus?: string | null;
  disputedAmount?: number | null;
  suprahFeePercent?: number | null;
  /** Missing on invoices made before the fixed fee (2026-12-11): $0. */
  suprahFeeFixed?: number | null;
}

export interface PaymentShare {
  kept: number;
  fee: number;
  share: number;
}

/** What the dealership gets from one payment in total; null while a dispute is open. */
export function dealershipShare(payment: PayoutPayment, currentFeePercent: number): PaymentShare | null {
  if (payment.disputeStatus === 'open') return null;
  const kept = keptAmount(payment);
  const rate = typeof payment.suprahFeePercent === 'number' && Number.isFinite(payment.suprahFeePercent)
    ? payment.suprahFeePercent
    : currentFeePercent;
  const percentPart = cents((kept * Math.min(100, Math.max(0, rate))) / 100);
  const fixed = typeof payment.suprahFeeFixed === 'number' && Number.isFinite(payment.suprahFeeFixed)
    ? Math.max(0, payment.suprahFeeFixed)
    : 0;
  // The fixed part only applies to money the payment kept: never more than that.
  const fee = cents(Math.min(kept, percentPart + fixed));
  return { kept, fee, share: cents(kept - fee) };
}

export interface OwedSummary {
  /** What to send now (can be zero or less: then nothing is sent and it carries on). */
  amount: number;
  /** New payments covered: what they kept, and Suprah's fee on them. */
  paymentsTotal: number;
  suprahFee: number;
  /** Refunds and lost disputes on payments an earlier payout covered (zero or less). */
  adjustments: number;
  paymentCount: number;
  /** Payments held because of an open dispute. */
  heldCount: number;
  allocations: Array<{ paymentId: string; amount: number }>;
}

/** What one dealership is owed from these payments, given what was already sent for each. */
export function owedFor(
  payments: PayoutPayment[],
  alreadySent: Map<string, number>,
  currentFeePercent: number,
): OwedSummary {
  const owed: OwedSummary = {
    amount: 0, paymentsTotal: 0, suprahFee: 0, adjustments: 0, paymentCount: 0, heldCount: 0, allocations: [],
  };
  for (const payment of payments) {
    const id = String(payment._id);
    const result = dealershipShare(payment, currentFeePercent);
    if (!result) {
      owed.heldCount += 1;
      continue;
    }
    const sent = alreadySent.get(id) ?? 0;
    const delta = cents(result.share - sent);
    if (delta === 0) continue;
    if (sent === 0) {
      owed.paymentsTotal = cents(owed.paymentsTotal + result.kept);
      owed.suprahFee = cents(owed.suprahFee + result.fee);
    } else {
      owed.adjustments = cents(owed.adjustments + delta);
    }
    owed.amount = cents(owed.amount + delta);
    owed.paymentCount += 1;
    owed.allocations.push({ paymentId: id, amount: delta });
  }
  return owed;
}

/* ─────────────────────────── Payout account safety ──────────────────────── */

/**
 * Why a dealership's payouts are on hold (2026-11-23): its payout account was
 * set up and no super admin has confirmed it yet ('new'), it was replaced by
 * another account since it was confirmed ('replaced'), or its bank details
 * changed in Stripe since then ('bank_changed'). Null when payouts can go.
 */
export type PayoutAccountHold = 'new' | 'replaced' | 'bank_changed';

export function payoutAccountHold(suprahPay?: {
  stripeAccountId?: string | null;
  payoutConfirmedAccountId?: string | null;
  payoutBankChangedAt?: Date | null;
} | null): PayoutAccountHold | null {
  if (!suprahPay?.stripeAccountId) return null;
  if (!suprahPay.payoutConfirmedAccountId) return 'new';
  if (suprahPay.payoutConfirmedAccountId !== suprahPay.stripeAccountId) return 'replaced';
  if (suprahPay.payoutBankChangedAt) return 'bank_changed';
  return null;
}

/** What a super admin is told when a payout is held, and what to do. */
export function payoutHoldMessage(hold: PayoutAccountHold): string {
  if (hold === 'replaced') {
    return 'This dealership set up a different payout account since it was confirmed. Check it with the dealership, then press Confirm account.';
  }
  if (hold === 'bank_changed') {
    return "This dealership's bank details changed in Stripe since they were confirmed. Check them with the dealership, then press Confirm account.";
  }
  return "This dealership's payout account hasn't been confirmed yet. Check it with the dealership, then press Confirm account.";
}

/**
 * The bank account Stripe pays a connected account out to (its default for
 * US dollars), when Stripe shares it with Suprah. Null when it doesn't.
 */
export function payoutBankOf(account: {
  external_accounts?: { data?: Array<{ id?: string; object?: string; bank_name?: string | null; last4?: string | null; default_for_currency?: boolean | null }> } | null;
}): { id: string; bankName: string | null; last4: string | null } | null {
  const list = account.external_accounts?.data ?? [];
  const bank = list.find((item) => item?.default_for_currency) ?? list[0];
  if (!bank?.id) return null;
  return { id: bank.id, bankName: bank.bank_name ?? null, last4: bank.last4 ?? null };
}
