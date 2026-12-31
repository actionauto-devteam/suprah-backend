export const OLD_VISIT_MS = 72 * 60 * 60 * 1000;

const VISIT_RESULT_EVENTS = new Set(['appointment_completed', 'appointment_no_show', 'appointment_cancelled']);

export function recentVisitSince(now: Date): Date {
  return new Date(now.getTime() - OLD_VISIT_MS);
}

export function isOldVisitResult(event: string, startTime: Date | string | null | undefined, changedAt: Date | string): boolean {
  if (!VISIT_RESULT_EVENTS.has(event) || !startTime) return false;
  return new Date(changedAt).getTime() - new Date(startTime).getTime() > OLD_VISIT_MS;
}
