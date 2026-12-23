import { createHash } from 'crypto';
import { toUtcIsoMinute } from './timezone';
import type { SyncedAppointmentFields } from './types';

function norm(value: string | null | undefined): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function canonicalSyncedPayload(fields: SyncedAppointmentFields): Record<string, string> {
  return {
    title: norm(fields.title),
    startTime: toUtcIsoMinute(fields.startTimeUtc),
    status: norm(fields.status),
    location: norm(fields.location),
    description: norm(fields.description),
    salesperson: norm(fields.salespersonKey),
  };
}

export function hashSyncedFields(fields: SyncedAppointmentFields): string {
  const payload = canonicalSyncedPayload(fields);
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function fieldsEqual(a: SyncedAppointmentFields, b: SyncedAppointmentFields): boolean {
  return hashSyncedFields(a) === hashSyncedFields(b);
}
