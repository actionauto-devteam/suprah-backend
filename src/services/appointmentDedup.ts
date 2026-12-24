import mongoose from 'mongoose';
import Appointment from '../models/Appointment.model';
import { ApiError } from '../utils/ApiError';

/**
 * One customer visit is the same person at the same start minute with the
 * same salesperson. The person matches when any of lead, email, or phone
 * overlap — a lead-linked booking and an email-only copy of that customer
 * are the same visit. Two different salespeople may book the same customer
 * at the same time; that is not a duplicate. An unassigned copy joins the
 * assigned visit when that customer has only one salesperson at that minute.
 *
 * Vehicle rules (read-side only):
 * - One copy with a vehicle and one with none collapse to a single visit.
 *   The visible row is the copy that has the vehicle.
 * - Two copies with different vehicles stay separate (two test drives).
 * Extra Mongo documents for the same visit must not inflate list totals.
 * Appointments with no customer identity stay unique by id so staff events
 * at the same hour are not collapsed. Stored documents are never rewritten.
 */
export interface AppointmentDedupRow {
  _id?: unknown;
  organizationId?: unknown;
  leadId?: unknown;
  startTime?: Date | string | null;
  createdAt?: Date | string | null;
  status?: string;
  endTime?: Date | string | null;
  notes?: string | null;
  description?: string | null;
  outcomeNotes?: string | null;
  storeCode?: string | null;
  vehicleId?: unknown;
  vehicleIds?: unknown;
  salesperson?: {
    userId?: unknown;
    crmUserId?: unknown;
    name?: string | null;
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

function salespersonIds(row: AppointmentDedupRow): string[] {
  return [...new Set([idStr(row.salesperson?.userId), idStr(row.salesperson?.crmUserId)].filter(Boolean))];
}

function salespersonKey(row: AppointmentDedupRow): string {
  return salespersonIds(row)[0] || 'none';
}

function isCustomerVisit(row: AppointmentDedupRow): boolean {
  return Boolean(row.customerBooking?.isCustomerBooking) || Boolean(emailOf(row)) || phoneDigits(row).length >= 7;
}

function isCancelled(row: AppointmentDedupRow): boolean {
  return String(row.status || '') === 'cancelled';
}

function storeOf(row: AppointmentDedupRow): string {
  return String(row.storeCode || '').trim().toLowerCase();
}

function vehicleIdsOf(row: AppointmentDedupRow): string[] {
  const list = Array.isArray(row.vehicleIds) ? row.vehicleIds : [];
  return [...new Set([...list, row.vehicleId].map(idStr).filter(Boolean))].sort();
}

function vehicleSignature(row: AppointmentDedupRow): string {
  return vehicleIdsOf(row).join(',');
}

function customerTokens(row: AppointmentDedupRow): string[] {
  const tokens: string[] = [];
  const leadId = idStr(row.leadId);
  if (leadId) tokens.push(`lead:${leadId}`);
  const email = emailOf(row);
  if (email) tokens.push(`email:${email}`);
  const phone = phoneDigits(row);
  if (phone.length >= 7) tokens.push(`phone:${phone.slice(-10)}`);
  if (!tokens.length) {
    const name = nameOf(row);
    if (name && row.customerBooking?.isCustomerBooking) tokens.push(`name:${name}`);
  }
  return tokens;
}

function storesCompatible(a: AppointmentDedupRow, b: AppointmentDedupRow): boolean {
  const left = storeOf(a);
  const right = storeOf(b);
  return !left || !right || left === right;
}

function salespeopleOverlap(a: AppointmentDedupRow, b: AppointmentDedupRow): boolean {
  const left = salespersonIds(a);
  const right = salespersonIds(b);
  if (!left.length && !right.length) return true;
  if (!left.length || !right.length) return false;
  return left.some((id) => right.includes(id));
}

function salespeopleCompatible(a: AppointmentDedupRow, b: AppointmentDedupRow): boolean {
  const left = salespersonIds(a);
  const right = salespersonIds(b);
  if (!left.length || !right.length) return true;
  return left.some((id) => right.includes(id));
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

function richness(row: AppointmentDedupRow): number {
  let score = 0;
  if (vehicleSignature(row)) score += 8;
  if (idStr(row.leadId)) score += 4;
  if (salespersonIds(row).length) score += 2;
  if (String(row.notes || '').trim() || String(row.description || '').trim() || String(row.outcomeNotes || '').trim()) score += 1;
  return score;
}

function isPlainRow(row: AppointmentDedupRow): boolean {
  return Boolean(row) && typeof row === 'object' && typeof (row as any).toObject !== 'function';
}

function fillEmpty(target: Record<string, unknown>, source: Record<string, unknown>, field: string): void {
  const current = target[field];
  const next = source[field];
  const currentEmpty = current == null || current === '' || (Array.isArray(current) && current.length === 0);
  const nextPresent = next != null && next !== '' && !(Array.isArray(next) && next.length === 0);
  if (currentEmpty && nextPresent) target[field] = next;
}

/** Keep the richer copy, then fill blank notes and ids from the hidden copies. */
function visibleWinner<T extends AppointmentDedupRow>(members: T[]): T {
  const ranked = [...members].sort((a, b) =>
    richness(b) - richness(a)
    || createdAtMs(a) - createdAtMs(b)
    || idStr(a._id).localeCompare(idStr(b._id)));
  const winner = ranked[0];
  if (members.length === 1 || !isPlainRow(winner)) return winner;
  const merged: Record<string, unknown> = { ...(winner as Record<string, unknown>) };
  for (const member of ranked.slice(1)) {
    if (!isPlainRow(member)) continue;
    const source = member as Record<string, unknown>;
    for (const field of ['notes', 'description', 'outcomeNotes', 'leadId', 'vehicleId', 'vehicleIds', 'storeCode', 'salesperson']) {
      fillEmpty(merged, source, field);
    }
    const winnerBooking = (merged.customerBooking && typeof merged.customerBooking === 'object')
      ? { ...(merged.customerBooking as Record<string, unknown>) }
      : {};
    const sourceBooking = (source.customerBooking && typeof source.customerBooking === 'object')
      ? source.customerBooking as Record<string, unknown>
      : null;
    if (sourceBooking) {
      for (const field of ['firstName', 'lastName', 'email', 'phone']) fillEmpty(winnerBooking, sourceBooking, field);
      if (sourceBooking.isCustomerBooking) winnerBooking.isCustomerBooking = true;
      merged.customerBooking = winnerBooking;
    }
  }
  return merged as T;
}

function sameCustomerSlot(a: AppointmentDedupRow, b: AppointmentDedupRow): boolean {
  if (!isCustomerVisit(a) || !isCustomerVisit(b)) return false;
  if (isCancelled(a) !== isCancelled(b)) return false;
  const minute = startMinute(a.startTime);
  if (!minute || minute !== startMinute(b.startTime)) return false;
  if (!storesCompatible(a, b)) return false;
  const right = new Set(customerTokens(b));
  return customerTokens(a).some((token) => right.has(token));
}

function canJoinVisit(a: AppointmentDedupRow, b: AppointmentDedupRow): boolean {
  return sameCustomerSlot(a, b) && salespeopleOverlap(a, b);
}

function clusterCustomerVisits<T extends AppointmentDedupRow>(rows: T[]): T[][] {
  const parent = rows.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const union = (a: number, b: number) => {
    const left = find(a);
    const right = find(b);
    if (left !== right) parent[right] = left;
  };

  for (let i = 0; i < rows.length; i += 1) {
    if (!isCustomerVisit(rows[i])) continue;
    for (let j = i + 1; j < rows.length; j += 1) {
      if (canJoinVisit(rows[i], rows[j])) union(i, j);
    }
  }

  const groups = new Map<number, T[]>();
  rows.forEach((row, index) => {
    if (!isCustomerVisit(row)) return;
    const root = find(index);
    const list = groups.get(root) || [];
    list.push(row);
    groups.set(root, list);
  });

  // Unassigned copies join the assigned visit only when that customer has
  // exactly one salesperson at this minute. Two salespeople stay separate.
  const clusters = [...groups.values()];
  const used = new Set<number>();
  const merged: T[][] = [];
  for (let i = 0; i < clusters.length; i += 1) {
    if (used.has(i)) continue;
    const assigned = clusters[i].some((row) => salespersonIds(row).length);
    if (!assigned) continue;
    const partners: number[] = [];
    for (let j = 0; j < clusters.length; j += 1) {
      if (i === j || used.has(j)) continue;
      if (clusters[j].some((row) => salespersonIds(row).length)) continue;
      if (clusters[i].some((left) => clusters[j].some((right) => sameCustomerSlot(left, right) && salespeopleCompatible(left, right)))) {
        partners.push(j);
      }
    }
    const assignedPartners = clusters.filter((members, index) =>
      index !== i
      && members.some((row) => salespersonIds(row).length)
      && clusters[i].some((left) => members.some((right) => sameCustomerSlot(left, right))));
    if (partners.length && assignedPartners.length === 0) {
      const combined = [...clusters[i], ...partners.flatMap((index) => clusters[index])];
      const vehicles = new Set(combined.map(vehicleSignature).filter(Boolean));
      if (vehicles.size <= 1) {
        used.add(i);
        partners.forEach((index) => used.add(index));
        merged.push(combined);
      }
    }
  }
  clusters.forEach((members, index) => {
    if (!used.has(index)) merged.push(members);
  });
  return merged.flatMap(splitByVehicle);
}

/** Two different cars stay two visits. A blank car joins the only car in the group. */
function splitByVehicle<T extends AppointmentDedupRow>(members: T[]): T[][] {
  const signatures = [...new Set(members.map(vehicleSignature).filter(Boolean))];
  if (signatures.length <= 1) return [members];
  const byVehicle = new Map<string, T[]>();
  const blank: T[] = [];
  for (const row of members) {
    const signature = vehicleSignature(row);
    if (!signature) {
      blank.push(row);
      continue;
    }
    const list = byVehicle.get(signature) || [];
    list.push(row);
    byVehicle.set(signature, list);
  }
  return [...byVehicle.values(), ...(blank.length ? [blank] : [])];
}

/**
 * Collapse duplicate customer visits for lists and counts.
 * Winner rule: prefer the copy with a vehicle, then a lead, then a
 * salesperson, then notes; ties keep the earliest created document.
 * Hidden copies stay in Mongo. Unique notes on a hidden copy are copied
 * onto the returned plain object when the winner's field is empty.
 */
export function dedupeAppointments<T extends AppointmentDedupRow>(rows: T[]): T[] {
  const winners = new Set<T>();
  const replacements = new Map<T, T>();
  for (const members of clusterCustomerVisits(rows)) {
    const winner = visibleWinner(members);
    const original = members.includes(winner) ? winner : members.find((row) => idStr(row._id) === idStr(winner._id)) || members[0];
    winners.add(original);
    if (winner !== original) replacements.set(original, winner);
  }
  return rows.flatMap((row) => {
    if (!isCustomerVisit(row)) return [row];
    if (!winners.has(row)) return [];
    return [replacements.get(row) || row];
  });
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
  return clusterCustomerVisits(rows)
    .filter((members) => members.length > 1)
    .map((members) => ({
      key: appointmentDedupKey(visibleWinner(members)),
      ids: members.map((row) => idStr(row._id)),
      count: members.length,
    }));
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

export const APPOINTMENT_COUNT_FIELDS = 'leadId startTime endTime createdAt status customerBooking salesperson organizationId vehicleId vehicleIds storeCode notes description outcomeNotes';
