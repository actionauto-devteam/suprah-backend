/**
 * What one edit of an appointment may write, and what happens when two people
 * change the same appointment (2026-12-22). Every staff member can edit a
 * customer's appointment, so the server decides which details an edit can
 * touch, keeps the people both of them added, and says when someone else
 * already changed the same detail.
 */
import type { AppointmentChange } from './appointmentHistory.service';

/** Anything else in an edit is ignored: the lead, the calendar link and the message records are the server's. */
const EDITABLE_FIELDS = [
  'title', 'description', 'startTime', 'endTime', 'type', 'customTypeDetails', 'status', 'notes', 'outcomeNotes', 'meetingLink',
  'location', 'storeCode', 'locationTyped', 'generateMeetingRoom',
  'vehicleIds', 'carLocations',
  'participants', 'guestEmails', 'customerBooking', 'salespersonUserId',
  'customerMessagesOff', 'notifyCustomer', 'allowDoubleBooking',
] as const;

/** The records a new appointment starts without, whatever was sent. */
const SERVER_WRITTEN = [
  '_id', 'organizationId', 'createdBy', 'createdByModel', 'participantModel', 'salesperson', 'statusHistory', 'changeHistory',
  'googleCalendarEventId', 'syncedWithGoogleCalendar', 'lastSyncedAt', 'transparency',
];

const CONTACT_FIELDS = ['firstName', 'lastName', 'email', 'phone'] as const;

export const APPOINTMENT_CHANGED = 'APPOINTMENT_CHANGED';

export function editableFields<T extends object>(data: T): Partial<T> {
  const given = (data || {}) as Record<string, unknown>;
  return Object.fromEntries(
    EDITABLE_FIELDS.filter((field) => given[field] !== undefined).map((field) => [field, given[field]]),
  ) as Partial<T>;
}

export function withoutServerWritten<T extends object>(data: T): T {
  const copy = { ...data } as Record<string, unknown>;
  for (const field of SERVER_WRITTEN) delete copy[field];
  return copy as T;
}

/** An edit can correct the customer's contact details, but not turn a customer's visit into a private one or back. */
export function customerContact(saved: unknown, given: unknown): Record<string, unknown> | null {
  if (!saved || !given || typeof given !== 'object') return null;
  const source = saved as { toObject?: () => Record<string, unknown> } & Record<string, unknown>;
  const current = typeof source.toObject === 'function' ? source.toObject() : { ...source };
  const next = given as Record<string, unknown>;
  for (const field of CONTACT_FIELDS) if (next[field] !== undefined) current[field] = next[field];
  return current;
}

const idOf = (value: unknown): string => String((value as { _id?: unknown } | null)?._id ?? value ?? '');
const emailOf = (value: unknown): string => String((value as { email?: unknown } | null)?.email ?? value ?? '').toLowerCase().trim();

/**
 * The list after an edit. `seen` is the list that person was looking at: what
 * someone else added since stays, and what someone else removed stays removed.
 */
function mergedList(current: string[], requested: string[], seen: unknown[] | null): string[] {
  if (!seen) return [...new Set(requested)];
  const kept = requested.filter((item) => current.includes(item) || !seen.includes(item));
  return [...new Set([...kept, ...current.filter((item) => !seen.includes(item))])];
}

export function mergedParticipants(current: unknown[], requested: unknown, seen: unknown): string[] | undefined {
  if (!Array.isArray(requested)) return undefined;
  return mergedList(current.map(idOf), requested.map(idOf).filter(Boolean), Array.isArray(seen) ? seen.map(idOf) : null);
}

/** Guests keep the answer the server has for them; a new one starts as pending. */
export function mergedGuests<T>(current: T[], requested: unknown, seen: unknown): Array<T | { email: string; status: 'pending' }> | undefined {
  if (!Array.isArray(requested)) return undefined;
  const byEmail = new Map(current.map((guest) => [emailOf(guest), guest]));
  return mergedList([...byEmail.keys()], requested.map(emailOf).filter(Boolean), Array.isArray(seen) ? seen.map(emailOf) : null)
    .map((email) => byEmail.get(email) ?? { email, status: 'pending' as const });
}

export interface AppointmentClash {
  code: typeof APPOINTMENT_CHANGED;
  field: string;
  label: string;
  /** Who changed it first, and what it is now. */
  by: string;
  now: string;
  /** This edit changes the same detail. false: someone cancelled it meanwhile. */
  same: boolean;
  /** The newest history entry. Sending it back as seen saves this edit over the other one. */
  historyId: string;
}

interface HistoryEntry {
  _id?: unknown;
  action?: string;
  byName?: string;
  changes?: AppointmentChange[];
}

/**
 * The details in this edit that someone else changed after it was opened.
 * `seen` is the last history entry the editor's window knew ('' when it had
 * none). Without it, or when it can't be found, nothing is compared.
 */
export function editClashes(history: unknown, seen: unknown, changes: AppointmentChange[]): AppointmentClash[] {
  if (typeof seen !== 'string' || !Array.isArray(history)) return [];
  const at = seen ? history.findIndex((entry: HistoryEntry) => idOf(entry) === seen) : -1;
  if (seen && at < 0) return [];

  const first = new Map<string, string>();
  const last = new Map<string, { by: string; label: string; now: string }>();
  for (const entry of history.slice(at + 1) as HistoryEntry[]) {
    const by = entry.byName || 'Someone';
    // The Cancel button records the action without listing the status.
    const listed = entry.changes ?? [];
    const made = entry.action === 'cancelled' && !listed.some((change) => change.field === 'status')
      ? [...listed, { field: 'status', label: 'Status', to: 'Cancelled' }]
      : listed;
    for (const change of made as AppointmentChange[]) {
      if (!first.has(change.field)) first.set(change.field, change.from ?? '');
      last.set(change.field, { by, label: change.label, now: change.to || 'none' });
    }
  }

  const mine = new Set(changes.map((change) => change.field));
  // An appointment moves its end with its start, so the start says it all.
  if (mine.has('startTime') && last.has('startTime')) last.delete('endTime');
  const historyId = idOf(history[history.length - 1]);
  const clashes: AppointmentClash[] = [];
  for (const [field, { by, label, now }] of last) {
    if (first.get(field) === now) continue; // changed and changed back
    const same = mine.has(field);
    const cancelled = field === 'status' && now === 'Cancelled';
    if (same || (cancelled && changes.length > 0)) clashes.push({ code: APPOINTMENT_CHANGED, field, label, by, now, same, historyId });
  }
  return clashes;
}

const shortened = (value: string): string => (value.length > 120 ? `${value.slice(0, 119).trimEnd()}…` : value);

export const clashMessage = (clashes: AppointmentClash[]): string => {
  const [{ by, label, now, same }] = clashes;
  if (!same) return `${by} cancelled this appointment while you were editing it.`;
  return `${by} already changed ${label} to ${shortened(now)} while you were editing.`;
};
