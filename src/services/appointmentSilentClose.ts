import { COMPANY_TZ, zoneDateStr } from '../utils/companyTimezone';

export const FINISHED_APPOINTMENT_STATUSES = ['completed', 'cancelled', 'no-show'] as const;

/**
 * A visit whose America/Denver calendar day is already over. Closing one of
 * these must not start automatic customer texts, emails, review requests, or
 * no-show follow-ups. Same-day visits can still be in progress.
 */
export function isPastAppointmentDay(startTime: Date | string | null | undefined, now: Date = new Date()): boolean {
  if (!startTime) return false;
  const start = new Date(startTime);
  if (Number.isNaN(start.getTime())) return false;
  return zoneDateStr(start, COMPANY_TZ) < zoneDateStr(now, COMPANY_TZ);
}

export function shouldSilencePastClose(
  startTime: Date | string | null | undefined,
  nextStatus: unknown,
  now: Date = new Date(),
): boolean {
  return FINISHED_APPOINTMENT_STATUSES.includes(nextStatus as any) && isPastAppointmentDay(startTime, now);
}
