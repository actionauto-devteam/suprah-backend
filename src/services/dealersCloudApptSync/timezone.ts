import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { DEFAULT_APPOINTMENT_MINUTES, SYNC_TIMEZONE } from './types';

export class TimezoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimezoneError';
  }
}

const DATE_ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_US = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const TIME_24 = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const TIME_12 = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])$/;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function parseDcDate(raw: string): { year: number; month: number; day: number } {
  const value = String(raw || '').trim();
  const iso = DATE_ISO.exec(value);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const us = DATE_US.exec(value);
  if (us) return { year: Number(us[3]), month: Number(us[1]), day: Number(us[2]) };
  throw new TimezoneError(`Unrecognized DealersCloud date: ${value || '(empty)'}`);
}

export function parseDcTime(raw: string | null | undefined): { hour: number; minute: number } {
  const value = String(raw || '').trim();
  if (!value) return { hour: 9, minute: 0 };
  const twelve = TIME_12.exec(value);
  if (twelve) {
    let hour = Number(twelve[1]) % 12;
    if (twelve[4].toUpperCase() === 'PM') hour += 12;
    return { hour, minute: Number(twelve[2]) };
  }
  const twentyFour = TIME_24.exec(value);
  if (twentyFour) return { hour: Number(twentyFour[1]), minute: Number(twentyFour[2]) };
  throw new TimezoneError(`Unrecognized DealersCloud time: ${value}`);
}

function zonedWallTimeExists(year: number, month: number, day: number, hour: number, minute: number): boolean {
  const stamp = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`;
  const utc = fromZonedTime(stamp, SYNC_TIMEZONE);
  const back = formatInTimeZone(utc, SYNC_TIMEZONE, "yyyy-MM-dd'T'HH:mm:ss");
  return back === stamp;
}

/** Convert DealersCloud local America/Denver date+time into a UTC Date. DST gaps are rejected. */
export function dcLocalToUtc(dateRaw: string, timeRaw?: string | null): Date {
  const date = parseDcDate(dateRaw);
  const time = parseDcTime(timeRaw);
  if (!zonedWallTimeExists(date.year, date.month, date.day, time.hour, time.minute)) {
    throw new TimezoneError(
      `DealersCloud local time ${dateRaw} ${timeRaw || ''} does not exist in ${SYNC_TIMEZONE} (DST gap).`,
    );
  }
  const stamp = `${date.year}-${pad(date.month)}-${pad(date.day)}T${pad(time.hour)}:${pad(time.minute)}:00`;
  return fromZonedTime(stamp, SYNC_TIMEZONE);
}

export function utcToDcLocal(utc: Date): { date: string; time: string; time12: string } {
  return {
    date: formatInTimeZone(utc, SYNC_TIMEZONE, 'MM/dd/yyyy'),
    time: formatInTimeZone(utc, SYNC_TIMEZONE, 'HH:mm'),
    time12: formatInTimeZone(utc, SYNC_TIMEZONE, 'h:mm a'),
  };
}

export function toUtcIsoMinute(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TimezoneError(`Invalid UTC timestamp: ${String(value)}`);
  const iso = date.toISOString();
  return `${iso.slice(0, 16)}:00.000Z`;
}

export function addMinutesUtc(start: Date, minutes = DEFAULT_APPOINTMENT_MINUTES): Date {
  return new Date(start.getTime() + minutes * 60 * 1000);
}

export function denverOffsetLabel(utc: Date): string {
  return formatInTimeZone(utc, SYNC_TIMEZONE, 'XXX');
}
