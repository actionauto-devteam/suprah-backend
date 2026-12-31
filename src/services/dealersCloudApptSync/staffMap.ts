import type { StaffMapping } from './types';

export class StaffMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaffMapError';
  }
}

export function parseStaffMap(raw: string | undefined): Record<string, StaffMapping> {
  const text = String(raw || '').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StaffMapError('DEALERSCLOUD_APPT_SYNC_STAFF_MAP must be JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StaffMapError('DEALERSCLOUD_APPT_SYNC_STAFF_MAP must be a JSON object.');
  }
  const out: Record<string, StaffMapping> = {};
  for (const [dcAttendeeId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!dcAttendeeId.trim()) continue;
    if (typeof value === 'string' && value.trim()) {
      out[dcAttendeeId] = { dcAttendeeId, userId: value.trim(), name: dcAttendeeId };
      continue;
    }
    if (value && typeof value === 'object') {
      const row = value as Record<string, unknown>;
      const userId = String(row.userId || '').trim();
      if (!userId) throw new StaffMapError(`Staff map entry ${dcAttendeeId} is missing userId.`);
      out[dcAttendeeId] = {
        dcAttendeeId,
        userId,
        crmUserId: row.crmUserId ? String(row.crmUserId) : null,
        name: String(row.name || dcAttendeeId),
      };
      continue;
    }
    throw new StaffMapError(`Staff map entry ${dcAttendeeId} is invalid.`);
  }
  return out;
}

export function parseLocationMap(raw: string | undefined): Record<string, string> {
  const text = String(raw || '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed || {})) {
      if (typeof value === 'string' && value.trim()) out[key.trim().toLowerCase()] = value.trim();
    }
    return out;
  } catch {
    throw new StaffMapError('DEALERSCLOUD_APPT_SYNC_LOCATION_MAP must be JSON.');
  }
}

export function mapLocation(location: string, locationMap: Record<string, string>): string {
  const key = location.trim().toLowerCase();
  return locationMap[key] || location.trim();
}

export function salespersonKeyFromStaff(mapping: StaffMapping | null | undefined, fallback: string): string {
  if (mapping?.userId) return mapping.userId;
  return fallback.trim();
}

export function resolveStaff(
  attendeeId: string | null | undefined,
  attendeeName: string | null | undefined,
  staffByDcAttendeeId: Record<string, StaffMapping>,
): StaffMapping | null {
  const id = String(attendeeId || '').trim();
  if (id && staffByDcAttendeeId[id]) return staffByDcAttendeeId[id];
  const name = String(attendeeName || '').trim().toLowerCase();
  if (!name) return null;
  const matches = Object.values(staffByDcAttendeeId).filter((row) => row.name.trim().toLowerCase() === name);
  return matches.length === 1 ? matches[0] : null;
}
