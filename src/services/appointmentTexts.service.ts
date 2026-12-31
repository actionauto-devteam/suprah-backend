import mongoose from 'mongoose';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import Appointment from '../models/Appointment.model';
import Vehicle from '../models/Vehicle.model';
import Lead from '../models/lead.model';
import BookingLink from '../models/BookingLink.model';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import { orgIdVariants } from '../utils/crmStaff';
import { isSmsDestinationError } from '../utils/smsDestination';
import {
  AppointmentTextFacts,
  buildBookedText,
  buildCancelledText,
  buildDayBeforeText,
  buildNoShowText,
  buildNotInterestedText,
  buildPickNewTimeText,
  buildPlaceChangeText,
  buildRepChangeText,
  buildSoonText,
  cleanFirstName,
  isRemoteVisit,
  placeLines,
  vinTail,
  visitLabel,
  whenText,
} from '../utils/appointmentText';
import { appointmentMessagesOff } from '../utils/appointmentType';
import { bookingSettingsView, createAppointmentBookingLink, mapsUrl, storeCodeForLead } from './onlineBooking.service';
import { sendAutomatedSms } from './communication.service';
import { isContactRestrictedError } from './contactRestriction.service';
import { notificationTemplates } from '../utils/notificationTemplates';
import type { LeadNoticeInput } from './leadNoticeRouting.service';

export const REMINDER_LEAD_MINUTES = parseInt(process.env.APPOINTMENT_REMINDER_LEAD_MINUTES || '120', 10);
export const DAY_BEFORE_FIRST_HOUR = 9;
export const DAY_BEFORE_LAST_HOUR = 20;

const DAY_MS = 24 * 60 * 60 * 1000;
const SOON_SLACK_MS = 10 * 60 * 1000;
const DAY_BEFORE_BATCH = 500;
const OPEN_STATUSES = ['scheduled', 'confirmed'];
const TEXT_FIELDS = 'organizationId title type startTime status entryType customerBooking customerMessagesOff leadId salesperson location storeCode locationTyped meetingLink meetingRoomCode vehicleId vehicleIds createdAt createdBy reminderSent';

const notifyLeadPeople = async (input: LeadNoticeInput) => (await import('./leadNoticeRouting.service')).notifyLeadPeople(input);

export function customerNameOf(booking: any): string {
  return [booking?.firstName, booking?.lastName]
    .map((part) => String(part || '').trim())
    .filter((part) => part && part !== '-' && !/^unknown$/i.test(part))
    .join(' ') || 'The customer';
}

async function loadAppointment(input: any): Promise<any | null> {
  const id = String(input?._id ?? input ?? '');
  if (!mongoose.isValidObjectId(id)) return null;
  return Appointment.findById(id).select(TEXT_FIELDS).lean();
}

function phoneOf(appointment: any): string {
  return String(appointment?.customerBooking?.phone || '').trim();
}

function isCustomerVisit(appointment: any): boolean {
  return Boolean(appointment && appointment.entryType === 'appointment' && appointment.customerBooking?.isCustomerBooking && phoneOf(appointment));
}

async function leadFor(appointment: any): Promise<any | null> {
  const leadId = String(appointment?.leadId || '');
  if (!mongoose.isValidObjectId(leadId)) return null;
  return Lead.findOne({ _id: leadId, organizationId: { $in: orgIdVariants(String(appointment.organizationId)) } })
    .select('location vehicle')
    .lean();
}

async function vehicleFacts(appointment: any, lead: any) {
  const ids = [...(appointment.vehicleIds || []), appointment.vehicleId]
    .map((id) => String(id || ''))
    .filter((id, index, all) => mongoose.isValidObjectId(id) && all.indexOf(id) === index);
  if (ids.length) {
    const orgs = orgIdVariants(String(appointment.organizationId)).map(String);
    const found: any = await Vehicle.findOne({ _id: ids[0] }).select('year make modelName trim vin organizationId').lean();
    if (found && orgs.includes(String(found.organizationId))) {
      return {
        vehicleName: [found.year, found.make, found.modelName, found.trim].filter(Boolean).join(' ').trim(),
        vinTail: vinTail(found.vin),
        moreVehicles: ids.length - 1,
      };
    }
  }
  const vehicle = lead?.vehicle;
  const vehicleName = vehicle ? [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(' ').trim() : '';
  return { vehicleName, vinTail: vehicleName ? vinTail(vehicle?.vin) : '', moreVehicles: 0 };
}

async function placeFacts(appointment: any, lead: any) {
  // "Other address" picked in the Schedule form: send what was typed (2026-12-11).
  const typed = appointment.locationTyped ? String(appointment.location || '').trim().slice(0, 200) : '';
  if (typed) return { storeName: '', address: typed, directionsUrl: mapsUrl(typed) };
  const organizationId = String(appointment.organizationId);
  const view = await bookingSettingsView(organizationId);
  const linked: any = await BookingLink.findOne({ appointmentId: appointment._id }).sort({ createdAt: 1 }).select('storeCode').lean();
  // The store picked in the Schedule form comes first (2026-12-11).
  const code = appointment.storeCode || linked?.storeCode || (lead ? await storeCodeForLead(organizationId, lead) : null);
  const ready = view.stores.filter((s) => s.ready);
  const store = (code ? view.stores.find((s) => s.code === code) : null) || (ready.length === 1 ? ready[0] : null);
  if (store) {
    return { storeName: store.name, address: store.address || '', directionsUrl: store.address ? mapsUrl(store.address) : null };
  }
  return { storeName: '', address: String(appointment.location || '').trim().slice(0, 200), directionsUrl: null };
}

/**
 * What the customer's texts say about where to go: the address and directions
 * lines, or '' for a call or when no address is known (2026-12-15).
 */
export async function customerPlaceText(appointment: any): Promise<string> {
  if (isRemoteVisit(appointment.type)) return '';
  return placeLines(await placeFacts(appointment, await leadFor(appointment))).join('\n');
}

function basicFacts(appointment: any): AppointmentTextFacts {
  return {
    firstName: cleanFirstName(appointment.customerBooking?.firstName),
    visit: visitLabel(appointment.type),
    kind: appointment.type,
    start: new Date(appointment.startTime),
    vehicleName: '',
    vinTail: '',
    moreVehicles: 0,
    storeName: '',
    address: '',
    directionsUrl: null,
    repFirstName: cleanFirstName(appointment.salesperson?.name),
    remote: isRemoteVisit(appointment.type),
    // Only links to the appointment's own Suprah Meet room go in texts (2026-12-11).
    meetingUrl: appointment.meetingRoomCode && /^https?:\/\//i.test(String(appointment.meetingLink || ''))
      ? String(appointment.meetingLink)
      : null,
  };
}

export async function appointmentTextFacts(appointment: any): Promise<AppointmentTextFacts> {
  const basic = basicFacts(appointment);
  const lead = await leadFor(appointment);
  const [vehicle, place] = await Promise.all([vehicleFacts(appointment, lead), placeFacts(appointment, lead)]);
  return { ...basic, ...vehicle, ...place };
}

async function messagesStillOn(appointment: any): Promise<boolean> {
  if (appointmentMessagesOff(appointment)) return false;
  const id = String(appointment?._id || '');
  if (!mongoose.isValidObjectId(id) || typeof Appointment.findById !== 'function') return true;
  try {
    const current: any = await Appointment.findById(id).select('customerMessagesOff').lean();
    return !appointmentMessagesOff(current || appointment);
  } catch {
    return !appointmentMessagesOff(appointment);
  }
}

export async function deliverAppointmentText(appointment: any, body: string, senderName?: string): Promise<boolean> {
  const phone = phoneOf(appointment);
  if (!phone) return false;
  if (!(await messagesStillOn(appointment))) return false;
  try {
    return await sendAutomatedSms({
      orgId: appointment.organizationId,
      toPhone: phone,
      body,
      leadId: appointment.leadId,
      customerName: customerNameOf(appointment.customerBooking),
      ...(senderName ? { senderName } : {}),
    });
  } catch (err: any) {
    if (isContactRestrictedError(err) || isSmsDestinationError(err)) {
      console.warn('[AppointmentTexts] text skipped', { appointmentId: String(appointment._id), reason: err?.message });
      return false;
    }
    throw err;
  }
}

export async function sendBookedText(input: any, options: { senderName?: string; now?: Date } = {}): Promise<boolean> {
  const appointment = await loadAppointment(input);
  if (!isCustomerVisit(appointment) || !OPEN_STATUSES.includes(appointment.status) || appointmentMessagesOff(appointment)) return false;
  const now = options.now || new Date();
  const startsIn = new Date(appointment.startTime).getTime() - now.getTime();
  if (startsIn <= 0) return false;
  const facts = await appointmentTextFacts(appointment);
  let bringList = false;
  if (startsIn <= REMINDER_LEAD_MINUTES * 60_000 + SOON_SLACK_MS) {
    const claimed = await Appointment.updateOne(
      { _id: appointment._id, reminderSent: false, startTime: appointment.startTime },
      { $set: { reminderSent: true, reminderSentAt: now } },
      { timestamps: false },
    );
    bringList = claimed.modifiedCount > 0;
  }
  let sent = false;
  try {
    sent = await deliverAppointmentText(appointment, buildBookedText(facts, { bringList }), options.senderName);
  } finally {
    if (!sent && bringList) {
      await Appointment.updateOne(
        { _id: appointment._id, reminderSentAt: now },
        { $set: { reminderSent: false }, $unset: { reminderSentAt: '' } },
        { timestamps: false },
      ).catch(() => undefined);
    }
  }
  if (sent) {
    await Appointment.updateOne({ _id: appointment._id }, { $set: { confirmationRequestedAt: now } }, { timestamps: false });
  }
  return sent;
}

export async function soonReminderText(appointment: any, now = new Date()): Promise<string> {
  const full = (await loadAppointment(appointment).catch(() => null)) || appointment;
  const facts = await appointmentTextFacts(full).catch((err: any) => {
    console.warn('[AppointmentTexts] reminder details not loaded', err?.message);
    return basicFacts(full);
  });
  return buildSoonText(facts, now);
}

function denverDayStart(now: Date, offset: number): Date {
  const noon = fromZonedTime(`${formatInTimeZone(now, CALENDAR_TZ, 'yyyy-MM-dd')}T12:00:00`, CALENDAR_TZ).getTime();
  return fromZonedTime(`${formatInTimeZone(new Date(noon + offset * DAY_MS), CALENDAR_TZ, 'yyyy-MM-dd')}T00:00:00`, CALENDAR_TZ);
}

export async function runDayBeforeReminderSweep(now = new Date()) {
  const stats = { scanned: 0, sent: 0, errors: 0 };
  const hour = Number(formatInTimeZone(now, CALENDAR_TZ, 'H'));
  if (hour < DAY_BEFORE_FIRST_HOUR || hour >= DAY_BEFORE_LAST_HOUR) return stats;
  const appointments: any[] = await Appointment.find({
    entryType: 'appointment',
    status: { $in: OPEN_STATUSES },
    'customerBooking.isCustomerBooking': true,
    'customerBooking.phone': { $exists: true, $nin: ['', null] },
    customerMessagesOff: { $ne: true },
    startTime: { $gte: denverDayStart(now, 1), $lt: denverDayStart(now, 2) },
    createdAt: { $lt: denverDayStart(now, 0) },
    'rescheduleNotice.updatedAt': { $not: { $gte: denverDayStart(now, 0) } },
    dayBeforeReminderSentAt: null,
  })
    .select(TEXT_FIELDS)
    .limit(DAY_BEFORE_BATCH)
    .lean();
  stats.scanned = appointments.length;
  for (const appointment of appointments) {
    try {
      const claimed = await Appointment.updateOne(
        { _id: appointment._id, startTime: appointment.startTime, dayBeforeReminderSentAt: null, status: { $in: OPEN_STATUSES } },
        { $set: { dayBeforeReminderSentAt: now } },
        { timestamps: false },
      );
      if (!claimed.modifiedCount) continue;
      const fresh: any = await Appointment.findById(appointment._id).select('status customerMessagesOff startTime').lean();
      if (!fresh || !OPEN_STATUSES.includes(fresh.status) || fresh.customerMessagesOff) continue;
      if (await deliverAppointmentText(appointment, buildDayBeforeText(await appointmentTextFacts(appointment)))) stats.sent++;
    } catch (err: any) {
      stats.errors++;
      console.warn('[AppointmentTexts] day-before reminder not sent', err?.message);
    }
  }
  return stats;
}

export async function noShowTextFor(appointment: any, sender: string, now = new Date()): Promise<string> {
  const full = (await loadAppointment(appointment)) || appointment;
  const url = await createAppointmentBookingLink(full).catch(() => null);
  return buildNoShowText(await appointmentTextFacts(full), sender, url, now);
}

export async function pickNewTimeReply(appointment: any): Promise<string | null> {
  const full = (await loadAppointment(appointment)) || appointment;
  const url = await createAppointmentBookingLink(full, { attach: full.status !== 'no-show' }).catch(() => null);
  return url ? buildPickNewTimeText(await appointmentTextFacts(full), url) : null;
}

function noticeMeta(appointment: any) {
  const leadId = appointment.leadId ? String(appointment.leadId) : '';
  return {
    appointmentId: String(appointment._id),
    ...(leadId ? { leadId } : {}),
    ...(/^[a-f0-9]{24}$/i.test(leadId) ? { route: `/crm/leads?leadId=${leadId}` } : {}),
  };
}

export async function cancelByCustomerText(input: any, reason: 'cancel' | 'not_interested'): Promise<void> {
  const appointment = await loadAppointment(input);
  if (!appointment) return;
  const customerName = customerNameOf(appointment.customerBooking);
  const facts = await appointmentTextFacts(appointment);
  const visit = facts.visit.toLowerCase();
  const when = whenText(facts.start);
  const { default: appointmentService } = await import('./appointment.service');
  let cancelled = false;
  try {
    await appointmentService.cancelAppointment(String(appointment._id), String(appointment.organizationId), String(appointment.createdBy), {
      staffEditor: true,
      actorName: `${customerName} (by text)`,
    });
    cancelled = true;
  } catch (err: any) {
    console.error('[AppointmentTexts] cancel by text failed', { appointmentId: String(appointment._id), reason: err?.message });
  }
  if (cancelled) {
    const url = reason === 'cancel' ? await createAppointmentBookingLink(appointment).catch(() => null) : null;
    await deliverAppointmentText(
      appointment,
      reason === 'cancel' ? buildCancelledText(facts, url) : buildNotInterestedText(facts),
    ).catch((err: any) => console.warn('[AppointmentTexts] cancel reply not sent', err?.message));
  }
  const word = reason === 'cancel' ? 'CANCEL' : 'NOT INTERESTED';
  await notifyLeadPeople({
    organizationId: appointment.organizationId,
    leadId: appointment.leadId,
    ownerIds: [appointment.salesperson?.userId],
    type: cancelled ? 'appointment_cancelled' : 'appointment_updated',
    title: !cancelled ? 'Cancel request by text' : reason === 'cancel' ? 'Cancelled by text' : 'Not interested anymore',
    message: !cancelled
      ? `${customerName} replied ${word} to their ${visit} for ${when}, but Suprah couldn't cancel it. Please cancel it from the appointment.`
      : reason === 'cancel'
        ? `${customerName} cancelled their ${visit} for ${when} by text.`
        : `${customerName} said they're not interested anymore. Their ${visit} for ${when} was cancelled.`,
    metadata: noticeMeta(appointment),
    topicText: 'appointment',
  }).catch((err: any) => console.warn('[AppointmentTexts] rep notice not sent', err?.message));
}

export async function answerNoShowReply(input: any, reason: 'reschedule' | 'not_interested'): Promise<void> {
  const appointment = await loadAppointment(input);
  if (!appointment) return;
  const customerName = customerNameOf(appointment.customerBooking);
  const facts = await appointmentTextFacts(appointment);
  const visit = facts.visit.toLowerCase();
  if (reason === 'reschedule') {
    const reply = (await pickNewTimeReply(appointment).catch(() => null))
      || "Got it! What day and time works best for you? We'll get you rebooked.";
    await deliverAppointmentText(appointment, reply).catch((err: any) => console.warn('[AppointmentTexts] no-show reply not sent', err?.message));
    const { title, message } = notificationTemplates.appointment_reschedule_requested({ customerName, appointmentTitle: appointment.title });
    await notifyLeadPeople({
      organizationId: appointment.organizationId,
      leadId: appointment.leadId,
      ownerIds: [appointment.salesperson?.userId],
      type: 'appointment_reschedule_requested',
      title,
      message,
      metadata: noticeMeta(appointment),
      topicText: 'appointment',
    }).catch((err: any) => console.warn('[AppointmentTexts] rep notice not sent', err?.message));
    return;
  }
  await deliverAppointmentText(appointment, buildNotInterestedText(facts)).catch((err: any) => console.warn('[AppointmentTexts] no-show reply not sent', err?.message));
  await notifyLeadPeople({
    organizationId: appointment.organizationId,
    leadId: appointment.leadId,
    ownerIds: [appointment.salesperson?.userId],
    type: 'appointment_updated',
    title: 'Not interested anymore',
    message: `${customerName} missed their ${visit} and said they're not interested anymore.`,
    metadata: noticeMeta(appointment),
    topicText: 'appointment',
  }).catch((err: any) => console.warn('[AppointmentTexts] rep notice not sent', err?.message));
}

export async function sendStaffCancelText(input: any, now = new Date()): Promise<boolean> {
  const appointment = await loadAppointment(input);
  if (!isCustomerVisit(appointment) || appointment.status !== 'cancelled') return false;
  if (new Date(appointment.startTime).getTime() <= now.getTime()) return false;
  const url = await createAppointmentBookingLink(appointment).catch(() => null);
  return deliverAppointmentText(appointment, buildCancelledText(await appointmentTextFacts(appointment), url, { greet: true }));
}

/** Tells the customer their visit is now somewhere else, and who will help them when that changed too (2026-12-15). */
export async function sendPlaceChangeText(
  input: any,
  options: { first?: boolean; newRep?: boolean; now?: Date } = {},
): Promise<boolean> {
  const appointment = await loadAppointment(input);
  if (!isCustomerVisit(appointment) || !OPEN_STATUSES.includes(appointment.status)) return false;
  if (new Date(appointment.startTime).getTime() <= (options.now || new Date()).getTime()) return false;
  const facts = await appointmentTextFacts(appointment);
  if (!placeLines(facts).length) return false;
  return deliverAppointmentText(appointment, buildPlaceChangeText(facts, options));
}

export async function sendRepChangeText(input: any, now = new Date()): Promise<boolean> {
  const appointment = await loadAppointment(input);
  if (!isCustomerVisit(appointment) || !OPEN_STATUSES.includes(appointment.status)) return false;
  if (new Date(appointment.startTime).getTime() <= now.getTime()) return false;
  const facts = await appointmentTextFacts(appointment);
  if (!facts.repFirstName) return false;
  return deliverAppointmentText(appointment, buildRepChangeText(facts));
}
