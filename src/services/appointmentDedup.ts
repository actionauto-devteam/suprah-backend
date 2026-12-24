import mongoose from 'mongoose';
import Appointment from '../models/Appointment.model';
import { ApiError } from '../utils/ApiError';

/**
 * One customer visit is the same lead (or the same customer email/phone)
 * at the same start minute with the same salesperson. Two different
 * salespeople may book the same customer at the same time; that is not a
 * duplicate. Extra Mongo documents for the same visit must not inflate
 * list totals. Appointments with no customer identity stay unique by id
 * so staff events at the same hour are not collapsed.
 */
export interface AppointmentDedupRow {
  _id?: unknown;
  organizationId?: unknown;
  leadId?: unknown;
  startTime?: Date | string | null;
  createdAt?: Date | string | null;
  status?: string;
  endTime?: Date | string | null;
  salesperson?: {
    userId?: unknown;
    crmUserId?: unknown;
  } | null;
  customerBooking?: {
    email?: string | null;
    phone?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    isCustomerBooking?: boolean;
  } | null;
}

export interface AppointmentCountSummary {
  total: number;
  open: number;
  upcoming: number;
  completed: number;
  cancelled: number;
  noShow: number;
  pastOpen: number;
  duplicatesDropped: number;
}

const OPEN = new Set(['scheduled', 'confirmed']);

function idStr(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'object' && value !== null && '_id' in (value as any)) return String((value as any)._id);
  return String(value);
}

function startMinute(value: Date | string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return String(Math.floor(date.getTime() / 60_000));
}

function emailOf(row: AppointmentDedupRow): string {
  return String(row.customerBooking?.email || '').trim().toLowerCase();
}

function phoneDigits(row: AppointmentDedupRow): string {
  return String(row.customerBooking?.phone || '').replace(/\D/g, '');
}

function nameOf(row: AppointmentDedupRow): string {
  const first = String(row.customerBooking?.firstName || '').trim().toLowerCase();
  const last = String(row.customerBooking?.lastName || '').trim().toLowerCase();
  if (!first && !last) return '';
  return `${first}|${last}`;
}

function salespersonKey(row: AppointmentDedupRow): string {
  return idStr(row.salesperson?.userId) || idStr(row.salesperson?.crmUserId) || 'none';
}

function isCustomerVisit(row: AppointmentDedupRow): boolean {
  return Boolean(row.customerBooking?.isCustomerBooking) || Boolean(emailOf(row)) || phoneDigits(row).length >= 7;
}

export function appointmentDedupKey(row: AppointmentDedupRow): string {
  const minute = startMinute(row.startTime);
  const salesperson = salespersonKey(row);
  const leadId = idStr(row.leadId);
  const email = emailOf(row);
  const phone = phoneDigits(row);
  if (!isCustomerVisit(row)) {
    return `id:${idStr(row._id) || `${minute}|${email}|${phone}|${nameOf(row)}`}`;
  }
  if (leadId && minute) return `lead:${leadId}|${minute}|sp:${salesperson}`;
  if (email && minute) return `email:${email}|${minute}|sp:${salesperson}`;
  if (phone.length >= 7 && minute) return `phone:${phone.slice(-10)}|${minute}|sp:${salesperson}`;
  const name = nameOf(row);
  if (name && minute && row.customerBooking?.isCustomerBooking) return `name:${name}|${minute}|sp:${salesperson}`;
  return `id:${idStr(row._id) || `${minute}|${email}|${phone}|${name}`}`;
}

function createdAtMs(row: AppointmentDedupRow): number {
  const value = row.createdAt ? new Date(row.createdAt).getTime() : Number.POSITIVE_INFINITY;
  return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value;
}

/** Keep the earliest created copy of each visit. */
export function dedupeAppointments<T extends AppointmentDedupRow>(rows: T[]): T[] {
  const winners = new Map<string, T>();
  for (const row of rows) {
    const key = appointmentDedupKey(row);
    const current = winners.get(key);
    if (!current || createdAtMs(row) < createdAtMs(current)) winners.set(key, row);
  }
  const keep = new Set(winners.values());
  return rows.filter((row) => keep.has(row));
}

export function summarizeAppointmentCounts(rows: AppointmentDedupRow[], now: Date = new Date()): AppointmentCountSummary {
  const unique = dedupeAppointments(rows);
  const summary: AppointmentCountSummary = {
    total: unique.length,
    open: 0,
    upcoming: 0,
    completed: 0,
    cancelled: 0,
    noShow: 0,
    pastOpen: 0,
    duplicatesDropped: Math.max(0, rows.length - unique.length),
  };
  for (const row of unique) {
    const status = String(row.status || 'scheduled');
    const start = row.startTime ? new Date(row.startTime).getTime() : NaN;
    if (status === 'completed') summary.completed += 1;
    else if (status === 'cancelled') summary.cancelled += 1;
    else if (status === 'no-show') summary.noShow += 1;
    if (OPEN.has(status)) {
      summary.open += 1;
      if (!Number.isNaN(start) && start >= now.getTime()) summary.upcoming += 1;
      else summary.pastOpen += 1;
    }
  }
  return summary;
}

export function groupDuplicateAppointments(rows: AppointmentDedupRow[]): Array<{ key: string; ids: string[]; count: number }> {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const key = appointmentDedupKey(row);
    if (key.startsWith('id:')) continue;
    const ids = groups.get(key) || [];
    ids.push(idStr(row._id));
    groups.set(key, ids);
  }
  return [...groups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ key, ids, count: ids.length }));
}

function minuteRange(startTime: Date): { start: Date; end: Date } {
  const startMs = Math.floor(startTime.getTime() / 60_000) * 60_000;
  return { start: new Date(startMs), end: new Date(startMs + 60_000) };
}

function salespersonMatch(salespersonUserId: unknown): Record<string, unknown> {
  const id = idStr(salespersonUserId);
  if (id && mongoose.isValidObjectId(id)) {
    return { 'salesperson.userId': new mongoose.Types.ObjectId(id) };
  }
  return {
    $or: [
      { salesperson: null },
      { salesperson: { $exists: false } },
      { 'salesperson.userId': null },
      { 'salesperson.userId': { $exists: false } },
    ],
  };
}

export async function findDuplicateVisit(input: {
  organizationId: string;
  startTime: Date;
  leadId?: unknown;
  email?: string | null;
  phone?: string | null;
  salespersonUserId?: unknown;
  excludeAppointmentId?: unknown;
}): Promise<AppointmentDedupRow | null> {
  const identity: Record<string, unknown>[] = [];
  const leadId = idStr(input.leadId);
  if (leadId && mongoose.isValidObjectId(leadId)) identity.push({ leadId });
  const email = String(input.email || '').trim().toLowerCase();
  if (email) identity.push({ 'customerBooking.email': email });
  const phone = String(input.phone || '').trim();
  if (phone) identity.push({ 'customerBooking.phone': phone });
  if (!identity.length) return null;

  const range = minuteRange(input.startTime);
  const filter: Record<string, unknown> = {
    organizationId: input.organizationId,
    status: { $ne: 'cancelled' },
    startTime: { $gte: range.start, $lt: range.end },
    'customerBooking.isCustomerBooking': true,
    $and: [{ $or: identity }, salespersonMatch(input.salespersonUserId)],
  };
  if (input.excludeAppointmentId && mongoose.isValidObjectId(idStr(input.excludeAppointmentId))) {
    filter._id = { $ne: input.excludeAppointmentId };
  }
  return Appointment.findOne(filter).select('_id leadId startTime status customerBooking salesperson createdAt').lean();
}

export async function assertNoDuplicateVisit(input: {
  organizationId: string;
  startTime: Date;
  leadId?: unknown;
  email?: string | null;
  phone?: string | null;
  salespersonUserId?: unknown;
  excludeAppointmentId?: unknown;
}): Promise<void> {
  const existing = await findDuplicateVisit(input);
  if (existing) throw new ApiError(409, 'This customer already has an appointment at that time.');
}

export const APPOINTMENT_COUNT_FIELDS = 'leadId startTime endTime createdAt status customerBooking salesperson organizationId';
