import { ApiError } from '../../utils/ApiError';
import { COMPANY_TZ, addDaysToDateStr, isValidTimeZone, zoneDateStr, zoneDayRange } from '../../utils/companyTimezone';
import { PerformancePeriodKey, ResolvedPerformancePeriod } from './performanceTypes';

export const PERFORMANCE_PERIODS: PerformancePeriodKey[] = [
  'today',
  'week_to_date',
  'month_to_date',
  'last_month',
  'last_7_days',
  'pay_period',
  'last_pay_period',
  'custom',
];

const PERIOD_LABELS: Record<PerformancePeriodKey, string> = {
  today: 'Today',
  week_to_date: 'Week to Date',
  month_to_date: 'Month to Date',
  last_month: 'Last Month',
  last_7_days: 'Last 7 Days',
  pay_period: 'Pay Period',
  last_pay_period: 'Last Pay Period',
  custom: 'Custom',
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 366;

function weekdayIndex(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
}

function mondayOf(dateStr: string): string {
  return addDaysToDateStr(dateStr, -((weekdayIndex(dateStr) + 6) % 7));
}

function daysBetween(fromDate: string, toDate: string): number {
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86400000) + 1;
}

function validDateStr(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function shortDate(dateStr: string): string {
  return new Date(`${dateStr}T12:00:00.000Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function resolvePerformancePeriod(
  input: { period?: unknown; from?: unknown; to?: unknown },
  timeZone: string,
  now: Date = new Date(),
): ResolvedPerformancePeriod {
  const raw = String(input.period || 'pay_period');
  if (!(PERFORMANCE_PERIODS as readonly string[]).includes(raw)) throw new ApiError(400, 'Unknown period');
  const preset = raw as PerformancePeriodKey;
  const tz = isValidTimeZone(timeZone) ? timeZone : COMPANY_TZ;
  const today = zoneDateStr(now, tz);
  const day = Number(today.slice(8, 10));
  const firstOfMonth = `${today.slice(0, 8)}01`;
  let fromDate = today;
  let toDate = today;

  if (preset === 'week_to_date') {
    fromDate = mondayOf(today);
  } else if (preset === 'month_to_date') {
    fromDate = firstOfMonth;
  } else if (preset === 'last_month') {
    toDate = addDaysToDateStr(firstOfMonth, -1);
    fromDate = `${toDate.slice(0, 8)}01`;
  } else if (preset === 'last_7_days') {
    fromDate = addDaysToDateStr(today, -6);
  } else if (preset === 'pay_period') {
    fromDate = day <= 15 ? firstOfMonth : `${today.slice(0, 8)}16`;
    toDate = today;
  } else if (preset === 'last_pay_period') {
    if (day <= 15) {
      const lastDayPrev = addDaysToDateStr(firstOfMonth, -1);
      fromDate = `${lastDayPrev.slice(0, 8)}16`;
      toDate = lastDayPrev;
    } else {
      fromDate = firstOfMonth;
      toDate = `${today.slice(0, 8)}15`;
    }
  } else if (preset === 'custom') {
    fromDate = String(input.from || '');
    toDate = String(input.to || '');
    if (!validDateStr(fromDate) || !validDateStr(toDate)) throw new ApiError(400, 'Pick a start and end date');
    if (fromDate > toDate) throw new ApiError(400, 'The start date must be before the end date');
    if (toDate > today) throw new ApiError(400, 'The end date cannot be in the future');
    if (daysBetween(fromDate, toDate) > MAX_RANGE_DAYS) throw new ApiError(400, 'Pick a range of one year or less');
  }

  const days = daysBetween(fromDate, toDate);
  return {
    key: preset,
    label: `${PERIOD_LABELS[preset]} (${fromDate === toDate ? shortDate(fromDate) : `${shortDate(fromDate)} - ${shortDate(toDate)}`})`,
    from: fromDate,
    to: toDate,
    timezone: tz,
    start: zoneDayRange(fromDate, tz).start,
    end: zoneDayRange(toDate, tz).end,
    days,
  };
}

export function eachDateInclusive(fromDate: string, toDate: string): string[] {
  const dates: string[] = [];
  let cursor = fromDate;
  while (cursor <= toDate) {
    dates.push(cursor);
    cursor = addDaysToDateStr(cursor, 1);
  }
  return dates;
}
