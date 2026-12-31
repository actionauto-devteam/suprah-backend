import { ApiError } from '../../utils/ApiError';
import {
  IShiftDayPattern,
  ShiftDayStatus,
  WeeklyPattern,
  WeekdayKey,
} from '../../models/EmployeeShiftSchedule.model';
import { optionalTimeString, WEEKDAY_KEYS } from './dates';

const WEEKDAY_ALIASES: Record<WeekdayKey, string[]> = {
  '0': ['0', 'sun', 'sunday'],
  '1': ['1', 'mon', 'monday'],
  '2': ['2', 'tue', 'tuesday'],
  '3': ['3', 'wed', 'wednesday'],
  '4': ['4', 'thu', 'thursday'],
  '5': ['5', 'fri', 'friday'],
  '6': ['6', 'sat', 'saturday'],
};

const UI_WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export type UiDaySchedule = {
  off: boolean;
  startTime: string | null;
  endTime: string | null;
};

export type UiWeeklySchedule = Record<(typeof UI_WEEKDAY_KEYS)[number], UiDaySchedule>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function findDayEntry(source: Record<string, unknown>, key: WeekdayKey): unknown {
  if (Object.prototype.hasOwnProperty.call(source, key) && source[key] != null) {
    return source[key];
  }
  const aliases = new Set(WEEKDAY_ALIASES[key]);
  for (const [rawKey, value] of Object.entries(source)) {
    if (value == null) continue;
    if (aliases.has(rawKey.trim().toLowerCase())) return value;
  }
  return undefined;
}

function resolveDayStatus(entry: Record<string, unknown>, key: WeekdayKey): ShiftDayStatus {
  if (entry.status != null && entry.status !== '') {
    if (entry.status !== 'on_shift' && entry.status !== 'day_off') {
      throw new ApiError(400, `weeklyPattern['${key}'].status must be on_shift or day_off.`);
    }
    return entry.status;
  }
  if (entry.off === true || entry.isOff === true) return 'day_off';
  if (entry.off === false || entry.isOff === false) return 'on_shift';
  throw new ApiError(400, `weeklyPattern['${key}'].status must be on_shift or day_off.`);
}

export function weeklyPatternFromBody(body: Record<string, unknown> | null | undefined): unknown {
  if (!body) return undefined;
  if (body.weeklyPattern !== undefined) return body.weeklyPattern;
  return body.weekly;
}

export function parseWeeklyPattern(raw: unknown): WeeklyPattern {
  if (!isPlainObject(raw)) {
    throw new ApiError(400, 'weeklyPattern must be an object keyed by day of week 0 through 6.');
  }
  const pattern = {} as WeeklyPattern;
  for (const key of WEEKDAY_KEYS) {
    const day = findDayEntry(raw, key);
    if (!isPlainObject(day)) {
      throw new ApiError(400, `weeklyPattern['${key}'] is required.`);
    }
    const parsed: IShiftDayPattern = { status: resolveDayStatus(day, key) };
    const startTime = optionalTimeString(day.startTime, `weeklyPattern['${key}'].startTime`);
    const endTime = optionalTimeString(day.endTime, `weeklyPattern['${key}'].endTime`);
    if (startTime) parsed.startTime = startTime;
    if (endTime) parsed.endTime = endTime;
    if (typeof day.label === 'string' && day.label.trim()) {
      parsed.label = day.label.trim().slice(0, 80);
    }
    pattern[key] = parsed;
  }
  return pattern;
}

export function toUiWeeklySchedule(pattern?: WeeklyPattern | Record<string, IShiftDayPattern> | null): UiWeeklySchedule | null {
  if (!pattern || typeof pattern !== 'object') return null;
  const weekly = {} as UiWeeklySchedule;
  WEEKDAY_KEYS.forEach((key, index) => {
    const day = pattern[key];
    weekly[UI_WEEKDAY_KEYS[index]] = {
      off: day?.status !== 'on_shift',
      startTime: day?.startTime || null,
      endTime: day?.endTime || null,
    };
  });
  return weekly;
}

export function defaultWeekdayPattern(): WeeklyPattern {
  return {
    '0': { status: 'day_off' },
    '1': { status: 'on_shift', startTime: '09:00', endTime: '18:00' },
    '2': { status: 'on_shift', startTime: '09:00', endTime: '18:00' },
    '3': { status: 'on_shift', startTime: '09:00', endTime: '18:00' },
    '4': { status: 'on_shift', startTime: '09:00', endTime: '18:00' },
    '5': { status: 'on_shift', startTime: '09:00', endTime: '18:00' },
    '6': { status: 'day_off' },
  };
}
