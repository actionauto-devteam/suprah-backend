import mongoose from 'mongoose';
import Appointment from '../models/Appointment.model';
import Lead from '../models/lead.model';
import { getCompanyToday } from '../utils/companyTimezone';
import { dedupeAppointments } from './appointmentDedup';
import { activeLeadStores, storeForLabel } from '../utils/leadStore';
import { keyOf, loadPeople } from './leaderboardStats.service';
import { typeLabel } from './appointmentHistory.service';

export const LOT_NOT_LISTED = 'Lot not listed';
export const NOT_ASSIGNED = 'Not assigned';
const NOT_APPOINTMENTS = ['event', 'task', 'reminder'];
const MAX_BOOKINGS = 5000;
const LIST_LIMIT = 200;

export type BookedSource = 'staff' | 'online' | 'website';

export interface BookedTodayRow {
  id: string;
  customer: string;
  leadId: string | null;
  bookedAt: string;
  startTime: string | null;
  type: string;
  cancelled: boolean;
  lot: string;
  person: string;
  source: BookedSource;
}

export interface BookedTodayCount {
  key: string;
  name: string;
  count: number;
}

export interface BookedTodaySummary {
  day: string;
  asOf: string;
  total: number;
  cancelled: number;
  byLot: BookedTodayCount[];
  byPerson: BookedTodayCount[];
  list: BookedTodayRow[];
  more: number;
}

function orgVariants(orgId: string): unknown[] {
  return mongoose.isValidObjectId(orgId) ? [orgId, new mongoose.Types.ObjectId(orgId)] : [orgId];
}

function sourceOf(appointment: any): BookedSource {
  const created = (appointment.changeHistory || []).find((entry: any) => entry?.action === 'created');
  const by = String(created?.byName || '');
  if (by === 'Customer (online booking)') return 'online';
  if (by === 'Website booking') return 'website';
  return 'staff';
}

function leadName(lead: any): string {
  if (!lead) return '';
  return [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || String(lead.phone || lead.email || '');
}

function lotOf(stores: Awaited<ReturnType<typeof activeLeadStores>>, lead: any, appointment: any): string {
  const fromLead = storeForLabel(stores, lead?.location);
  if (fromLead) return fromLead;
  const place = String(appointment.location || '').trim();
  return (place && (storeForLabel(stores, place) || storeForLabel(stores, place.split(',')[0]))) || LOT_NOT_LISTED;
}

function tally(rows: Array<{ group: string; name: string; cancelled: boolean }>, last: string): BookedTodayCount[] {
  const groups = new Map<string, BookedTodayCount>();
  for (const row of rows) {
    if (row.cancelled) continue;
    const entry = groups.get(row.group) || { key: row.group, name: row.name, count: 0 };
    entry.count += 1;
    groups.set(row.group, entry);
  }
  return [...groups.values()].sort((a, b) =>
    Number(a.name === last) - Number(b.name === last) || b.count - a.count || a.name.localeCompare(b.name));
}

export async function bookedToday(orgId: string, now: Date = new Date()): Promise<BookedTodaySummary> {
  const { todayStr, start, end } = getCompanyToday(now);
  const orgIds = orgVariants(orgId);
  const [docs, index, stores] = await Promise.all([
    Appointment.find({ organizationId: { $in: orgIds }, createdAt: { $gte: start, $lt: end }, entryType: { $nin: NOT_APPOINTMENTS } })
      .select('title type customTypeDetails status startTime createdAt createdBy salesperson customerBooking leadId location changeHistory.action changeHistory.byName')
      .sort({ createdAt: -1, _id: -1 })
      .limit(MAX_BOOKINGS)
      .lean(),
    loadPeople(orgId),
    activeLeadStores(orgId),
  ]);

  const uniqueDocs = dedupeAppointments(docs as any[]);
  const leadIds = [...new Set(uniqueDocs.map((doc) => String(doc.leadId || '')).filter((id) => mongoose.isValidObjectId(id)))];
  const leads: any[] = leadIds.length
    ? await Lead.find({ _id: { $in: leadIds }, organizationId: { $in: orgIds } }).select('firstName lastName phone email location').lean()
    : [];
  const leadById = new Map(leads.map((lead) => [String(lead._id), lead]));

  const rows = uniqueDocs.map((doc) => {
    const lead = doc.leadId ? leadById.get(String(doc.leadId)) : null;
    const key = (doc.salesperson?.crmUserId && keyOf(index, doc.salesperson.crmUserId))
      || (doc.salesperson?.userId && keyOf(index, doc.salesperson.userId))
      || keyOf(index, doc.createdBy);
    const salespersonName = String(doc.salesperson?.name || '').trim();
    const person = (key && index.people.get(key)?.name) || salespersonName || NOT_ASSIGNED;
    const booking = doc.customerBooking;
    const bookedName = booking
      ? [booking.firstName, booking.lastName]
        .map((part: unknown) => String(part || '').trim())
        .filter((part: string) => part && part !== '-' && !/^unknown$/i.test(part))
        .join(' ')
      : '';
    const lot = lotOf(stores, lead, doc);
    const row: BookedTodayRow = {
      id: String(doc._id),
      customer: bookedName || leadName(lead) || String(doc.title || 'Appointment'),
      leadId: lead ? String(lead._id) : null,
      bookedAt: new Date(doc.createdAt).toISOString(),
      startTime: doc.startTime ? new Date(doc.startTime).toISOString() : null,
      type: typeLabel(doc),
      cancelled: doc.status === 'cancelled',
      lot,
      person,
      source: sourceOf(doc),
    };
    return { row, personGroup: key || (salespersonName ? `name:${salespersonName.toLowerCase()}` : 'none') };
  });

  const counted = rows.filter(({ row }) => !row.cancelled).length;
  return {
    day: todayStr,
    asOf: now.toISOString(),
    total: counted,
    cancelled: rows.length - counted,
    byLot: tally(rows.map(({ row }) => ({ group: row.lot, name: row.lot, cancelled: row.cancelled })), LOT_NOT_LISTED),
    byPerson: tally(rows.map(({ row, personGroup }) => ({ group: personGroup, name: row.person, cancelled: row.cancelled })), NOT_ASSIGNED),
    list: rows.slice(0, LIST_LIMIT).map(({ row }) => row),
    more: Math.max(0, rows.length - LIST_LIMIT),
  };
}
