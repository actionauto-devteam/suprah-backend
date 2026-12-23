import { hashSyncedFields } from './hash';
import { resolveStaff, salespersonKeyFromStaff, mapLocation } from './staffMap';
import { dcStatusToSuprah } from './statusMap';
import { addMinutesUtc, dcLocalToUtc, toUtcIsoMinute } from './timezone';
import type { DcAppointmentSnapshot, StaffMapping, SyncedAppointmentFields } from './types';

export interface RawDcAppointment {
  taskId: string;
  leadId?: string | null;
  customerId?: string | null;
  attendeeId?: string | null;
  attendeeName?: string | null;
  title?: string | null;
  date?: string | null;
  time?: string | null;
  startIso?: string | null;
  endIso?: string | null;
  statusId?: string | null;
  location?: string | null;
  description?: string | null;
}

export function fieldsFromRawDc(
  raw: RawDcAppointment,
  staffByDcAttendeeId: Record<string, StaffMapping>,
  locationMap: Record<string, string> = {},
): SyncedAppointmentFields {
  const start = raw.startIso
    ? new Date(raw.startIso)
    : dcLocalToUtc(String(raw.date || ''), raw.time);
  if (Number.isNaN(start.getTime())) {
    throw new Error(`DealersCloud appointment ${raw.taskId} is missing a usable start time.`);
  }
  const end = raw.endIso ? new Date(raw.endIso) : addMinutesUtc(start);
  const staff = resolveStaff(raw.attendeeId, raw.attendeeName, staffByDcAttendeeId);
  return {
    title: String(raw.title || 'Appointment').trim() || 'Appointment',
    startTimeUtc: toUtcIsoMinute(start),
    endTimeUtc: toUtcIsoMinute(end),
    status: dcStatusToSuprah(raw.statusId),
    location: mapLocation(String(raw.location || ''), locationMap),
    description: String(raw.description || '').trim(),
    salespersonKey: salespersonKeyFromStaff(staff, String(raw.attendeeId || raw.attendeeName || '')),
  };
}

export function snapshotFromRawDc(
  raw: RawDcAppointment,
  staffByDcAttendeeId: Record<string, StaffMapping>,
  locationMap: Record<string, string> = {},
): DcAppointmentSnapshot {
  if (!String(raw.taskId || '').trim()) throw new Error('DealersCloud appointment is missing a task id.');
  return {
    taskId: String(raw.taskId).trim(),
    leadId: raw.leadId ? String(raw.leadId) : null,
    customerId: raw.customerId ? String(raw.customerId) : null,
    attendeeId: raw.attendeeId ? String(raw.attendeeId) : null,
    attendeeName: raw.attendeeName ? String(raw.attendeeName) : null,
    rawStatusId: String(raw.statusId || ''),
    fields: fieldsFromRawDc(raw, staffByDcAttendeeId, locationMap),
  };
}

export function parseDcSnapshotFile(
  raw: unknown,
  staffByDcAttendeeId: Record<string, StaffMapping>,
  locationMap: Record<string, string> = {},
): DcAppointmentSnapshot[] {
  const rows = Array.isArray(raw) ? raw : (raw as { appointments?: unknown })?.appointments;
  if (!Array.isArray(rows)) throw new Error('DealersCloud snapshot file must be an array or { appointments: [] }.');
  return rows.map((row) => {
    const item = row as RawDcAppointment & { fields?: SyncedAppointmentFields; rawStatusId?: string };
    if (item.fields && item.taskId) {
      return {
        taskId: String(item.taskId),
        leadId: item.leadId ? String(item.leadId) : null,
        customerId: item.customerId ? String(item.customerId) : null,
        attendeeId: item.attendeeId ? String(item.attendeeId) : null,
        attendeeName: item.attendeeName ? String(item.attendeeName) : null,
        rawStatusId: String(item.rawStatusId || item.statusId || ''),
        fields: item.fields,
      };
    }
    return snapshotFromRawDc(item, staffByDcAttendeeId, locationMap);
  });
}

export function snapshotHash(snapshot: DcAppointmentSnapshot): string {
  return hashSyncedFields(snapshot.fields);
}
