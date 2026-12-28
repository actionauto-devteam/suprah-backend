import { ApiError } from '../../utils/ApiError';
import { WeekdayKey } from '../../models/EmployeeShiftSchedule.model';

export const DEFAULT_TIMEZONE = 'America/Denver';
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const WEEKDAY_KEYS: WeekdayKey[] = ['0', '1', '2', '3', '4', '5', '6'];

export function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

export function requireDateString(value: unknown, field: string): string {
  if (!isValidDateString(value)) {
    throw new ApiError(400, `${field} must be a valid YYYY-MM-DD date.`);
  }
  return value;
}

export function isValidTimeString(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value);
}

export function optionalTimeString(value: unknown, field: string): string | undefined {
  if (value == null || value === '') return undefined;
  if (!isValidTimeString(value)) {
    throw new ApiError(400, `${field} must be a HH:MM time.`);
  }
  return value;
}

export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function resolveTimezone(value?: string | null): string {
  if (value && isValidTimezone(value)) return value.trim();
  return DEFAULT_TIMEZONE;
}

function zonedParts(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(now);
  const read = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
  };
}

export function todayInTimezone(timeZone: string, now: Date = new Date()): string {
  const parts = zonedParts(now, resolveTimezone(timeZone));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function currentTimeInTimezone(timeZone: string, now: Date = new Date()): string {
  const parts = zonedParts(now, resolveTimezone(timeZone));
  return `${parts.hour.padStart(2, '0')}:${parts.minute.padStart(2, '0')}`;
}

export function weekdayKeyForDate(date: string): WeekdayKey {
  const [year, month, day] = date.split('-').map(Number);
  return String(new Date(Date.UTC(year, month - 1, day)).getUTCDay()) as WeekdayKey;
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  const yyyy = next.getUTCFullYear();
  const mm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(next.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function eachDate(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    dates.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return dates;
}

export function rangesOverlap(startA: string, endA: string, startB: string, endB: string): boolean {
  return startA <= endB && startB <= endA;
}

export function timeFallsInRange(nowTime: string, startTime?: string, endTime?: string): boolean {
  if (!startTime || !endTime) return false;
  if (startTime === endTime) return true;
  if (startTime < endTime) return nowTime >= startTime && nowTime < endTime;
  return nowTime >= startTime || nowTime < endTime;
}
