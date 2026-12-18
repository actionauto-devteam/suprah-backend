/**
 * Who sees and who changes appointments on the CRM Appointments page (2026-12-15).
 *
 * Every staff member can see, edit, mark and cancel the dealership's customer
 * appointments (2026-12-19). Deleting removes the appointment and its history
 * for good, so that stays with the person who booked it, the person it's
 * assigned to, or a manager or admin. A test drive booked on the website
 * belongs to nobody until a salesperson is assigned, so anyone can delete it
 * until then. Other people's personal items (events, tasks, reminders and
 * anything synced from their own Google Calendar) never show to anyone else,
 * and only the people on them can change them.
 */
import mongoose from 'mongoose';
import Appointment from '../models/Appointment.model';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import { leaderboardRole, leaderboardViewer } from './leaderboardAccess.service';
import { loadPeople } from './leaderboardStats.service';

const STAFF_ROLES = ['employee', 'admin', 'super_admin'];
const DELETE_ALL_ROLES = ['admin', 'manager'];
const CHOOSE_TEAM_MEMBER = 'Choose someone from your team.';
const FINISHED = ['cancelled', 'completed', 'no-show'];
/** What the change rules read. */
const ACCESS_FIELDS = 'createdBy participants salesperson customerBooking.isCustomerBooking changeHistory.action changeHistory.byName changeHistory.byUserId';

/** The name the public test-drive page saves in an appointment's history. */
export const WEBSITE_BOOKING_NAME = 'Website booking';
export const NOT_YOURS_MESSAGE =
  "Only the person who booked this appointment, the person it's assigned to, or a manager can delete it. You can cancel it instead.";

export const NOT_YOUR_ITEM_MESSAGE = 'Only the person who created this can cancel or delete it.';

export interface AppointmentViewer {
  /** The viewer's sign-in ids: their CRM account and main account (same email). */
  ids: string[];
  /** Managers and admins can delete everyone's appointments. */
  canDeleteAll: boolean;
}

export interface AppointmentAccess {
  /** Edit it, or mark it Completed or No-show. */
  canChange: boolean;
  canCancel: boolean;
  /** Delete it for good. */
  canRemove: boolean;
}

export type AppointmentAction = 'change' | 'cancel' | 'remove';

export interface AppointmentStaffMember {
  id: string;
  name: string;
  /** The person asking: "My appointments" already covers them. */
  isMe: boolean;
}

interface StaffIdentity {
  _id?: unknown;
  email?: string | null;
  role?: string | null;
}

const idOf = (value: unknown): string => {
  if (!value) return '';
  if (typeof value === 'object' && '_id' in (value as Record<string, unknown>)) {
    return String((value as { _id?: unknown })._id ?? '');
  }
  return String(value);
};

/** One person can sign in with a CRM account and a main account that share an email. */
async function staffIdsFor(orgId: string, id: string, email?: string | null): Promise<string[]> {
  const ids = new Set<string>([id]);
  const address = String(email || '').trim().toLowerCase();
  if (address) {
    const [main, crm] = await Promise.all([
      User.findOne({ email: address, organizationId: orgId, role: { $in: STAFF_ROLES } }).select('_id').lean(),
      CrmUser.findOne({ email: address, organizationId: orgId }).select('_id').lean(),
    ]);
    if (main) ids.add(idOf(main));
    if (crm) ids.add(idOf(crm));
  }
  return [...ids];
}

/** On the appointment's calendar: takes part in it, or is its salesperson. */
const onAppointment = (ids: string[]) => {
  const people = ids.map((id) => (mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : id));
  return [
    { participants: { $in: people } },
    { 'salesperson.userId': { $in: people } },
    { 'salesperson.crmUserId': { $in: people } },
  ];
};

export async function appointmentViewer(crmUser: unknown, orgId: string): Promise<AppointmentViewer> {
  const me = (crmUser || {}) as StaffIdentity;
  const id = idOf(me);
  const ids = await staffIdsFor(orgId, id, me.email);
  let canDeleteAll = DELETE_ALL_ROLES.includes(String(me.role || ''));
  if (!canDeleteAll) {
    // The same manager/admin rule as "Appointments booked today" (main or CRM role).
    canDeleteAll = await leaderboardViewer(id, orgId)
      .then(leaderboardRole)
      .then((role) => role.view)
      .catch((error) => {
        // Not an active staff member: no extra rights. Anything else is a real failure.
        if (error instanceof ApiError) return false;
        throw error;
      });
  }
  return { ids, canDeleteAll };
}

/** A test drive from the website that no salesperson has been given yet. */
export function isOpenWebsiteBooking(appointment: unknown): boolean {
  const apt = (appointment || {}) as {
    salesperson?: { userId?: unknown } | null;
    changeHistory?: Array<{ action?: string; byName?: string; byUserId?: string | null }>;
  };
  if (apt.salesperson?.userId) return false;
  const created = (Array.isArray(apt.changeHistory) ? apt.changeHistory : []).find((entry) => entry?.action === 'created');
  return Boolean(created) && !created?.byUserId && created?.byName === WEBSITE_BOOKING_NAME;
}

/** Booked it, is on it, or is its salesperson. */
export function ownsAppointment(appointment: unknown, ids: string[]): boolean {
  const apt = (appointment || {}) as {
    createdBy?: unknown;
    participants?: unknown[];
    salesperson?: { userId?: unknown; crmUserId?: unknown } | null;
  };
  const people = [
    apt.createdBy,
    ...(Array.isArray(apt.participants) ? apt.participants : []),
    apt.salesperson?.userId,
    apt.salesperson?.crmUserId,
  ].map(idOf).filter(Boolean);
  return people.some((person) => ids.includes(person));
}

const isCustomerAppointment = (appointment: unknown): boolean =>
  Boolean((appointment as { customerBooking?: { isCustomerBooking?: boolean } | null } | null)?.customerBooking?.isCustomerBooking);

const createdIt = (appointment: unknown, viewer: AppointmentViewer): boolean =>
  viewer.ids.includes(idOf((appointment as { createdBy?: unknown } | null)?.createdBy));

/** Edit it, or mark it Completed or No-show: any staff member, for a customer's appointment. */
export function canChangeAppointment(appointment: unknown, viewer: AppointmentViewer): boolean {
  return isCustomerAppointment(appointment) || ownsAppointment(appointment, viewer.ids);
}

/**
 * Cancel it: any staff member, for a customer's appointment. A meeting, event
 * or task without a customer ends for everyone on it, so only the person who
 * made it can, as before.
 */
export function canCancelAppointment(appointment: unknown, viewer: AppointmentViewer): boolean {
  return isCustomerAppointment(appointment) || createdIt(appointment, viewer);
}

/** Delete it for good. */
export function canRemoveAppointment(appointment: unknown, viewer: AppointmentViewer): boolean {
  if (!isCustomerAppointment(appointment)) return createdIt(appointment, viewer);
  return ownsAppointment(appointment, viewer.ids) || viewer.canDeleteAll || isOpenWebsiteBooking(appointment);
}

const CHECKS: Record<AppointmentAction, (appointment: unknown, viewer: AppointmentViewer) => boolean> = {
  change: canChangeAppointment,
  cancel: canCancelAppointment,
  remove: canRemoveAppointment,
};

async function findForAccess(orgId: string, appointmentId: unknown) {
  const id = String(appointmentId || '');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Appointment not found');
  const appointment = await Appointment.findOne({ _id: id, organizationId: orgId }).select(ACCESS_FIELDS).lean();
  if (!appointment) throw new ApiError(404, 'Appointment not found');
  return appointment;
}

/** What the signed-in staff member can do with one appointment, so the page shows only those buttons. */
export async function appointmentAccess(crmUser: unknown, orgId: string, appointmentId: unknown): Promise<AppointmentAccess> {
  const appointment = await findForAccess(orgId, appointmentId);
  const viewer = await appointmentViewer(crmUser, orgId);
  return {
    canChange: canChangeAppointment(appointment, viewer),
    canCancel: canCancelAppointment(appointment, viewer),
    canRemove: canRemoveAppointment(appointment, viewer),
  };
}

/** Stops anyone who may not edit, mark, cancel or delete it. */
export async function assertMayChangeAppointment(
  crmUser: unknown,
  orgId: string,
  appointmentId: unknown,
  action: AppointmentAction = 'change',
): Promise<void> {
  const appointment = await findForAccess(orgId, appointmentId);
  const viewer = await appointmentViewer(crmUser, orgId);
  if (CHECKS[action](appointment, viewer)) return;
  throw new ApiError(403, isCustomerAppointment(appointment) ? NOT_YOURS_MESSAGE : NOT_YOUR_ITEM_MESSAGE);
}

/**
 * Which appointments the list shows: yours ("me" or nothing), yours plus the
 * whole team's customer appointments ("all"), or one team member's customer
 * appointments (their id). Cancelled ones stay out, as before.
 *
 * "Yours" matches both of a person's sign-in ids: an appointment saved against
 * someone's main account used to be missing from their CRM calendar.
 *
 * With `history`, the same people's customer appointments that are cancelled,
 * completed or no-show, for the History tab.
 */
export async function appointmentListFilter(
  crmUser: unknown,
  orgId: string,
  { staff, history = false }: { staff?: unknown; history?: boolean } = {},
): Promise<Record<string, unknown>> {
  const me = (crmUser || {}) as StaffIdentity;
  const myIds = await staffIdsFor(orgId, idOf(me), me.email);
  const status = history ? { status: { $in: FINISHED } } : { status: { $ne: 'cancelled' } };
  const customersOnly = { 'customerBooking.isCustomerBooking': true };
  const mine = { ...status, ...(history ? customersOnly : {}), $or: onAppointment(myIds) };

  if (staff === undefined || staff === '' || staff === 'me') return mine;
  if (staff === 'all') {
    return {
      ...status,
      organizationId: orgId,
      ...(history ? customersOnly : { $or: [...onAppointment(myIds), customersOnly] }),
    };
  }
  if (typeof staff !== 'string' || !mongoose.isValidObjectId(staff)) throw new ApiError(400, CHOOSE_TEAM_MEMBER);
  if (myIds.includes(staff)) return mine;

  const person = (await User.findOne({ _id: staff, organizationId: orgId, role: { $in: STAFF_ROLES } }).select('email').lean())
    || (await CrmUser.findOne({ _id: staff, organizationId: orgId }).select('email').lean());
  if (!person) throw new ApiError(400, CHOOSE_TEAM_MEMBER);
  return {
    ...status,
    organizationId: orgId,
    ...customersOnly,
    $or: onAppointment(await staffIdsFor(orgId, staff, (person as StaffIdentity).email)),
  };
}

/** The team for the "Show appointments for" picker: one row per person, by name. */
export async function appointmentStaff(crmUser: unknown, orgId: string): Promise<AppointmentStaffMember[]> {
  const me = (crmUser || {}) as StaffIdentity;
  const [{ people }, myIds] = await Promise.all([loadPeople(orgId), staffIdsFor(orgId, idOf(me), me.email)]);
  const active = [...people.values()].filter((person) => person.active);
  const uses = new Map<string, number>();
  for (const { name } of active) uses.set(name.toLowerCase(), (uses.get(name.toLowerCase()) || 0) + 1);
  return active
    .map((person) => ({
      id: person.primaryId,
      // Two people (or two accounts) with the same name: the email tells them apart.
      name: (uses.get(person.name.toLowerCase()) || 0) > 1 && person.email ? `${person.name} (${person.email})` : person.name,
      isMe: person.ids.some((id) => myIds.includes(id)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
