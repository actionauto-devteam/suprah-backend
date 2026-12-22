import { ApiError } from '../../utils/ApiError';
import {
  IShiftDayPattern,
  WeeklyPattern,
  WeekdayKey,
} from '../../models/EmployeeShiftSchedule.model';
import { optionalTimeString, WEEKDAY_KEYS } from './dates';

export function parseWeeklyPattern(raw: unknown): WeeklyPattern {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'weeklyPattern must be an object keyed by day of week 0 through 6.');
  }
  const source = raw as Record<string, unknown>;
  const pattern = {} as WeeklyPattern;
  for (const key of WEEKDAY_KEYS) {
    const day = source[key];
    if (!day || typeof day !== 'object' || Array.isArray(day)) {
      throw new ApiError(400, `weeklyPattern['${key}'] is required.`);
    }
    const entry = day as Record<string, unknown>;
    if (entry.status !== 'on_shift' && entry.status !== 'day_off') {
      throw new ApiError(400, `weeklyPattern['${key}'].status must be on_shift or day_off.`);
    }
    const parsed: IShiftDayPattern = { status: entry.status };
    const startTime = optionalTimeString(entry.startTime, `weeklyPattern['${key}'].startTime`);
    const endTime = optionalTimeString(entry.endTime, `weeklyPattern['${key}'].endTime`);
    if (startTime) parsed.startTime = startTime;
    if (endTime) parsed.endTime = endTime;
    if (typeof entry.label === 'string' && entry.label.trim()) {
      parsed.label = entry.label.trim().slice(0, 80);
    }
    pattern[key as WeekdayKey] = parsed;
  }
  return pattern;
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
