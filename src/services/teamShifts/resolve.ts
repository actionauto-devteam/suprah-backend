import {
  IShiftDayPattern,
  ShiftDayStatus,
  WeeklyPattern,
  WeekdayKey,
} from '../../models/EmployeeShiftSchedule.model';
import { TimeOffPartialDay, TimeOffType } from '../../models/TimeOffRequest.model';
import {
  currentTimeInTimezone,
  timeFallsInRange,
  todayInTimezone,
  weekdayKeyForDate,
} from './dates';

export type BoardStatus = ShiftDayStatus | 'time_off' | 'unscheduled';
export type ShiftSource = 'time_off' | 'override' | 'weekly' | 'unscheduled';

export interface TimeOffCover {
  id: string;
  type: TimeOffType;
  partialDay: TimeOffPartialDay;
  startDate: string;
  endDate: string;
}

export interface OverrideCover {
  status: ShiftDayStatus;
  startTime?: string;
  endTime?: string;
  note?: string;
}

export interface ResolvedShiftDay {
  status: BoardStatus;
  source: ShiftSource;
  startTime?: string;
  endTime?: string;
  note?: string;
  timeOff?: TimeOffCover;
  isOnShiftNow: boolean;
}

export function resolveEmployeeDay(input: {
  date: string;
  timezone: string;
  now?: Date;
  timeOff?: TimeOffCover | null;
  override?: OverrideCover | null;
  weeklyPattern?: WeeklyPattern | Record<string, IShiftDayPattern> | null;
}): ResolvedShiftDay {
  const now = input.now || new Date();
  const today = todayInTimezone(input.timezone, now);
  const nowTime = currentTimeInTimezone(input.timezone, now);

  if (input.timeOff) {
    return {
      status: 'time_off',
      source: 'time_off',
      timeOff: input.timeOff,
      isOnShiftNow: false,
    };
  }

  if (input.override) {
    const startTime = input.override.startTime;
    const endTime = input.override.endTime;
    return {
      status: input.override.status,
      source: 'override',
      startTime,
      endTime,
      note: input.override.note,
      isOnShiftNow:
        input.override.status === 'on_shift'
        && input.date === today
        && timeFallsInRange(nowTime, startTime, endTime),
    };
  }

  const weekday = weekdayKeyForDate(input.date) as WeekdayKey;
  const weekly = input.weeklyPattern?.[weekday];
  if (weekly?.status === 'on_shift' || weekly?.status === 'day_off') {
    return {
      status: weekly.status,
      source: 'weekly',
      startTime: weekly.startTime,
      endTime: weekly.endTime,
      note: weekly.label,
      isOnShiftNow:
        weekly.status === 'on_shift'
        && input.date === today
        && timeFallsInRange(nowTime, weekly.startTime, weekly.endTime),
    };
  }

  return {
    status: 'unscheduled',
    source: 'unscheduled',
    isOnShiftNow: false,
  };
}
