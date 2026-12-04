import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { CALENDAR_TZ } from '../constants/calendarTimezone';

const SEND_START_HOUR = 9;
const SEND_END_HOUR = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export function nextSendingDayStart(after: Date = new Date()): Date {
  const todayNoon = fromZonedTime(`${formatInTimeZone(after, CALENDAR_TZ, 'yyyy-MM-dd')}T12:00:00`, CALENDAR_TZ);
  const tomorrow = formatInTimeZone(new Date(todayNoon.getTime() + DAY_MS), CALENDAR_TZ, 'yyyy-MM-dd');
  return fromZonedTime(`${tomorrow}T${String(SEND_START_HOUR).padStart(2, '0')}:00:00`, CALENDAR_TZ);
}

export function isWithinSendingHours(date: Date = new Date()): boolean {
  const hour =
    parseInt(
      date.toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: CALENDAR_TZ }),
      10,
    ) % 24;
  return hour >= SEND_START_HOUR && hour < SEND_END_HOUR;
}
