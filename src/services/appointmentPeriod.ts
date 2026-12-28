import { ApiError } from '../utils/ApiError';
import { COMPANY_TZ, getCompanyDayRange, toCompanyDateStr } from '../utils/companyTimezone';
import { getPayPeriodBounds, PayPeriodBounds } from '../utils/payPeriod';

/**
 * Appointment lists and summary counts default to the current semi-monthly
 * pay period in America/Denver: the 1st–15th, then the 16th through the last
 * day of the month. The window is the whole period, including days still
 * ahead, so upcoming visits stay on the Appointments page.
 *
 * Query params (first match wins):
 * - startDate / endDate: existing ISO instants. Calendar and older clients
 *   keep this contract. Either bound may be omitted.
 * - from / to: YYYY-MM-DD days in America/Denver, inclusive.
 * - period=all: no date window (full history).
 * - period=last_pay_period: the previous 1st–15th or 16th–EOM window.
 * - period=pay_period, or no period and no dates: the current pay period.
 */
export type AppointmentPeriodKey = 'pay_period' | 'last_pay_period' | 'all' | 'custom' | 'instant';

export interface ResolvedAppointmentPeriod {
  key: AppointmentPeriodKey;
  timezone: string;
  from: string | null;
  to: string | null;
  /** Inclusive UTC start. Null when the list is unbounded (`period=all`). */
  start: Date | null;
  /** Exclusive UTC end for pay-period and from/to windows. Inclusive `$lte` instant when `instant` is true. */
  end: Date | null;
  instant: boolean;
  label: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_KEYS = new Set(['pay_period', 'last_pay_period', 'all']);

function validDateStr(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function periodLabel(bounds: PayPeriodBounds): { from: string; to: string; label: string } {
  const from = toCompanyDateStr(bounds.periodStart);
  const to = toCompanyDateStr(new Date(bounds.periodEnd.getTime() - 1));
  return { from, to, label: `${from} – ${to}` };
}

export function currentPayPeriodBounds(now: Date = new Date()): PayPeriodBounds {
  return getPayPeriodBounds(now);
}

export function lastPayPeriodBounds(now: Date = new Date()): PayPeriodBounds {
  const current = getPayPeriodBounds(now);
  return getPayPeriodBounds(new Date(current.periodStart.getTime() - 1));
}

export function payPeriodWindow(bounds: PayPeriodBounds, key: 'pay_period' | 'last_pay_period'): ResolvedAppointmentPeriod {
  const { from, to, label } = periodLabel(bounds);
  return {
    key,
    timezone: COMPANY_TZ,
    from,
    to,
    start: bounds.periodStart,
    end: bounds.periodEnd,
    instant: false,
    label,
  };
}

function customDayWindow(from: string, to: string): ResolvedAppointmentPeriod {
  if (!validDateStr(from) || !validDateStr(to)) throw new ApiError(400, 'Pick a start and end date as YYYY-MM-DD');
  if (from > to) throw new ApiError(400, 'The start date must be before the end date');
  return {
    key: 'custom',
    timezone: COMPANY_TZ,
    from,
    to,
    start: getCompanyDayRange(from).start,
    end: getCompanyDayRange(to).end,
    instant: false,
    label: `${from} – ${to}`,
  };
}

function asInstant(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return date;
}

function instantWindow(startDate: unknown, endDate: unknown): ResolvedAppointmentPeriod {
  const start = asInstant(startDate);
  const end = asInstant(endDate);
  if (start && Number.isNaN(start.getTime())) throw new ApiError(400, 'Invalid startDate');
  if (end && Number.isNaN(end.getTime())) throw new ApiError(400, 'Invalid endDate');
  return {
    key: 'instant',
    timezone: COMPANY_TZ,
    from: start ? toCompanyDateStr(start) : null,
    to: end ? toCompanyDateStr(end) : null,
    start,
    end,
    instant: true,
    label: 'custom',
  };
}

export function resolveAppointmentPeriod(
  query: { period?: unknown; from?: unknown; to?: unknown; startDate?: unknown; endDate?: unknown } = {},
  now: Date = new Date(),
): ResolvedAppointmentPeriod {
  if (query.startDate || query.endDate) return instantWindow(query.startDate, query.endDate);

  const from = query.from != null && String(query.from).trim() !== '' ? String(query.from).trim() : '';
  const to = query.to != null && String(query.to).trim() !== '' ? String(query.to).trim() : '';
  if (from || to) {
    const today = toCompanyDateStr(now);
    return customDayWindow(from || to, to || from || today);
  }

  const raw = query.period == null || String(query.period).trim() === '' ? 'pay_period' : String(query.period).trim();
  if (!PERIOD_KEYS.has(raw)) throw new ApiError(400, 'Unknown period');
  if (raw === 'all') {
    return {
      key: 'all',
      timezone: COMPANY_TZ,
      from: null,
      to: null,
      start: null,
      end: null,
      instant: false,
      label: 'All appointments',
    };
  }
  if (raw === 'last_pay_period') return payPeriodWindow(lastPayPeriodBounds(now), 'last_pay_period');
  return payPeriodWindow(currentPayPeriodBounds(now), 'pay_period');
}

/** Apply the resolved window onto a Mongo filter. Unbounded (`all`) leaves startTime alone. */
export function applyAppointmentPeriod(
  filter: Record<string, any>,
  query: { period?: unknown; from?: unknown; to?: unknown; startDate?: unknown; endDate?: unknown } = {},
  now: Date = new Date(),
): ResolvedAppointmentPeriod {
  const period = resolveAppointmentPeriod(query, now);
  if (period.key === 'all' || (!period.start && !period.end)) return period;
  filter.startTime = {};
  if (period.instant) {
    if (period.start) filter.startTime.$gte = period.start;
    if (period.end) filter.startTime.$lte = period.end;
  } else {
    if (period.start) filter.startTime.$gte = period.start;
    if (period.end) filter.startTime.$lt = period.end;
  }
  return period;
}

