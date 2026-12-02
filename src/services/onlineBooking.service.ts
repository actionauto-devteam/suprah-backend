import crypto from 'crypto';
import mongoose from 'mongoose';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import BookingLink, { IBookingLink } from '../models/BookingLink.model';
import CrmBookingSettings, { BOOKING_SLOT_MINUTES, BOOKING_TIME_PATTERN, IBookingHours } from '../models/CrmBookingSettings.model';
import CrmLocation from '../models/CrmLocation.model';
import Appointment from '../models/Appointment.model';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import Organization from '../models/Organization.model';
import { ApiError } from '../utils/ApiError';
import { orgIdVariants } from '../utils/crmStaff';
import { activeLeadStores, storeForLabel, storeForStock } from '../utils/leadStore';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import { CONTACT_RESTRICTED_STATUSES, NOT_A_LEAD_STATUS } from '../constants/leadStatus';
import { resolveSalesperson } from './appointmentHistory.service';
import { feedbackPageBase } from './customerFeedback.service';
import appointmentService from './appointment.service';
import notificationService from './notification.service';
import { sendAutomatedSms } from './communication.service';

export const BOOKING_LINK_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLAIM_STALE_MS = 2 * 60 * 1000;
const DEFAULTS = { slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 120 };

export interface BookingRules {
  hours: IBookingHours[];
  slotMinutes: number;
  daysAhead: number;
  minNoticeMinutes: number;
}

export interface BusyTime {
  start: Date;
  end: Date;
}

export interface BookableDay {
  date: string;
  label: string;
  slots: string[];
}

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const firstWord = (value: unknown) => String(value || '').trim().split(/\s+/)[0] || '';

export function mapsUrl(address: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

export function bookableDays(rules: BookingRules, busy: BusyTime[], now: Date, timeZone = CALENDAR_TZ): BookableDay[] {
  const slotMs = rules.slotMinutes * 60_000;
  const earliest = now.getTime() + rules.minNoticeMinutes * 60_000;
  const today = formatInTimeZone(now, timeZone, 'yyyy-MM-dd');
  const anchor = fromZonedTime(`${today}T12:00:00`, timeZone).getTime();
  const days: BookableDay[] = [];
  for (let i = 0; i < rules.daysAhead; i++) {
    const noon = new Date(anchor + i * DAY_MS);
    const date = formatInTimeZone(noon, timeZone, 'yyyy-MM-dd');
    const weekday = Number(formatInTimeZone(noon, timeZone, 'i')) % 7;
    const slots: string[] = [];
    for (const span of rules.hours.filter((h) => h.day === weekday)) {
      const close = fromZonedTime(`${date}T${span.close}:00`, timeZone).getTime();
      for (let t = fromZonedTime(`${date}T${span.open}:00`, timeZone).getTime(); t + slotMs <= close; t += slotMs) {
        if (t < earliest) continue;
        const overlaps = busy.some((b) => b.start.getTime() < t + slotMs && b.end.getTime() > t);
        if (!overlaps) slots.push(new Date(t).toISOString());
      }
    }
    if (slots.length) days.push({ date, label: formatInTimeZone(noon, timeZone, 'EEE, MMM d'), slots });
  }
  return days;
}

export function parseBookingSettingsInput(raw: any): { slotMinutes: number; daysAhead: number; minNoticeMinutes: number; stores: { code: string; address: string; hours: IBookingHours[] }[] } {
  const slotMinutes = Number(raw?.slotMinutes);
  if (!(BOOKING_SLOT_MINUTES as readonly number[]).includes(slotMinutes)) throw new ApiError(400, 'Pick a time slot length of 15, 30, 45 or 60 minutes.');
  const daysAhead = Number(raw?.daysAhead);
  if (!Number.isInteger(daysAhead) || daysAhead < 1 || daysAhead > 60) throw new ApiError(400, 'Customers can book from 1 to 60 days ahead.');
  const minNoticeMinutes = Number(raw?.minNoticeMinutes);
  if (!Number.isInteger(minNoticeMinutes) || minNoticeMinutes < 0 || minNoticeMinutes > 2880) throw new ApiError(400, 'The shortest notice must be between 0 and 48 hours.');
  const codes = new Set<string>();
  const stores = (Array.isArray(raw?.stores) ? raw.stores : []).map((store: any) => {
    const code = String(store?.code || '').trim().toLowerCase();
    if (!code) throw new ApiError(400, 'A store is missing.');
    if (codes.has(code)) throw new ApiError(400, 'A store is listed twice.');
    codes.add(code);
    const address = String(store?.address || '').trim();
    if (address.length > 200) throw new ApiError(400, 'A store address can be up to 200 characters.');
    const seen = new Set<number>();
    const hours: IBookingHours[] = (Array.isArray(store?.hours) ? store.hours : []).map((h: any) => {
      const day = Number(h?.day);
      const open = String(h?.open || '');
      const close = String(h?.close || '');
      if (!Number.isInteger(day) || day < 0 || day > 6 || seen.has(day)) throw new ApiError(400, 'Each day can have one set of hours.');
      if (!BOOKING_TIME_PATTERN.test(open) || !BOOKING_TIME_PATTERN.test(close)) throw new ApiError(400, 'Use times like 09:00 and 18:30.');
      if (minutesOf(close) <= minutesOf(open)) throw new ApiError(400, 'Closing time must be after opening time.');
      seen.add(day);
      return { day, open, close };
    });
    return { code, address, hours: hours.sort((a, b) => a.day - b.day) };
  });
  return { slotMinutes, daysAhead, minNoticeMinutes, stores };
}

async function settingsFor(organizationId: string) {
  const doc: any = await CrmBookingSettings.findOne({ organizationId: String(organizationId) }).lean();
  return {
    slotMinutes: doc?.slotMinutes ?? DEFAULTS.slotMinutes,
    daysAhead: doc?.daysAhead ?? DEFAULTS.daysAhead,
    minNoticeMinutes: doc?.minNoticeMinutes ?? DEFAULTS.minNoticeMinutes,
    stores: (doc?.stores || []) as { code: string; address: string; hours: IBookingHours[] }[],
    updatedAt: doc?.updatedAt || null,
    updatedBy: doc?.updatedBy || null,
  };
}

export async function bookingSettingsView(organizationId: string) {
  const [settings, locations] = await Promise.all([
    settingsFor(organizationId),
    CrmLocation.find({ organizationId: String(organizationId), status: 'active' }).select('code name').sort({ name: 1 }).lean(),
  ]);
  return {
    slotMinutes: settings.slotMinutes,
    daysAhead: settings.daysAhead,
    minNoticeMinutes: settings.minNoticeMinutes,
    updatedAt: settings.updatedAt,
    updatedBy: settings.updatedBy,
    stores: (locations as any[]).map((location) => {
      const saved = settings.stores.find((s) => s.code === location.code);
      const address = saved?.address || '';
      const hours = saved?.hours || [];
      return { code: location.code, name: location.name, address, hours, ready: Boolean(address && hours.length) };
    }),
  };
}

export async function saveBookingSettings(organizationId: string, actor: { id: string; name: string }, raw: unknown) {
  const input = parseBookingSettingsInput(raw);
  const known = await CrmLocation.find({ organizationId: String(organizationId), status: 'active' }).select('code').lean();
  const codes = new Set((known as any[]).map((l) => l.code));
  const unknown = input.stores.find((s) => !codes.has(s.code));
  if (unknown) throw new ApiError(400, 'One of the stores no longer exists. Refresh and try again.');
  await CrmBookingSettings.findOneAndUpdate(
    { organizationId: String(organizationId) },
    { $set: { ...input, updatedBy: { userId: actor.id, name: actor.name } } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );
  return bookingSettingsView(organizationId);
}

async function storeCodeForLead(organizationId: string, lead: any): Promise<string | null> {
  const stores = await activeLeadStores(organizationId);
  const name = storeForLabel(stores, lead?.location) || storeForStock(stores, lead?.vehicle?.stock);
  if (!name) return null;
  const location: any = await CrmLocation.findOne({ organizationId: String(organizationId), status: 'active', name }).select('code').lean();
  return location?.code || null;
}

async function staffUserFor(organizationId: string, crmUser: any) {
  const byId: any = mongoose.isValidObjectId(String(crmUser?._id || ''))
    ? await User.findOne({ _id: crmUser._id, organizationId, isActive: true }).select('_id').lean()
    : null;
  if (byId) return byId._id;
  const email = String(crmUser?.email || '').trim().toLowerCase();
  const byEmail: any = email ? await User.findOne({ email, organizationId, isActive: true }).select('_id').lean() : null;
  return byEmail?._id || null;
}

export async function createBookingLink(input: { organizationId: string; crmUser: any; leadId: string; storeCode?: string }) {
  const { organizationId, crmUser } = input;
  const base = feedbackPageBase();
  if (!base) throw new ApiError(500, 'Booking links need the website address set on the server.');
  if (!mongoose.isValidObjectId(input.leadId)) throw new ApiError(404, 'Lead not found');
  const lead: any = await Lead.findOne({ _id: input.leadId, organizationId: { $in: orgIdVariants(organizationId) } })
    .select('firstName lastName phone email status location vehicle combinedInto')
    .lean();
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.status === NOT_A_LEAD_STATUS || CONTACT_RESTRICTED_STATUSES.includes(lead.status)) {
    throw new ApiError(400, 'This customer can’t get a booking link.');
  }
  if (!String(lead.phone || '').trim() && !String(lead.email || '').trim()) {
    throw new ApiError(400, 'Add a phone number or an email for the customer first.');
  }

  const view = await bookingSettingsView(organizationId);
  const ready = view.stores.filter((s) => s.ready);
  if (!ready.length) throw new ApiError(400, 'Online booking isn’t set up yet. An admin can add store hours in Settings, Online booking.');
  const wanted = String(input.storeCode || '').trim().toLowerCase() || (await storeCodeForLead(organizationId, lead));
  const store = wanted ? view.stores.find((s) => s.code === wanted) : ready.length === 1 ? ready[0] : null;
  if (!store) {
    throw new ApiError(409, 'Pick the store for this visit.', [{ code: 'PICK_STORE', stores: ready.map((s) => ({ code: s.code, name: s.name })) }]);
  }
  if (!store.ready) {
    throw new ApiError(400, `Online booking isn’t set up for ${store.name} yet. An admin can add its address and hours in Settings, Online booking.`, [
      { code: 'PICK_STORE', stores: ready.map((s) => ({ code: s.code, name: s.name })) },
    ]);
  }

  const userId = await staffUserFor(organizationId, crmUser);
  if (!userId) throw new ApiError(400, 'Your account can’t take bookings yet. Ask an admin to check your team account.');
  const salesperson = await resolveSalesperson(organizationId, userId);

  const token = crypto.randomBytes(12).toString('base64url');
  await BookingLink.create({
    organizationId: String(organizationId),
    tokenHash: hashToken(token),
    leadId: lead._id,
    storeCode: store.code,
    salesperson,
    createdById: String(crmUser?._id || ''),
    createdByName: String(crmUser?.fullName || crmUser?.name || salesperson.name).slice(0, 160),
    expiresAt: new Date(Date.now() + BOOKING_LINK_DAYS * DAY_MS),
  });
  const url = `${base}/book/${token}`;
  const hello = firstWord(lead.firstName) && !/^unknown$/i.test(firstWord(lead.firstName)) ? `Hi ${firstWord(lead.firstName)}! ` : 'Hi! ';
  const choice = ready.length > 1 ? '. You can also pick another of our stores' : '';
  return {
    url,
    store: { code: store.code, name: store.name },
    message: `${hello}Pick a time that works for you to visit us at ${store.name}${choice}: ${url}`,
  };
}

async function loadLink(token: string): Promise<IBookingLink> {
  const clean = String(token || '').trim();
  if (!/^[A-Za-z0-9_-]{10,40}$/.test(clean)) throw new ApiError(404, 'This booking link isn’t valid.');
  const link = await BookingLink.findOne({ tokenHash: hashToken(clean) });
  if (!link) throw new ApiError(404, 'This booking link isn’t valid.');
  return link;
}

async function busyTimesFor(link: IBookingLink, from: Date, to: Date, excludeAppointmentId?: unknown): Promise<BusyTime[]> {
  const ids = [link.salesperson.userId, link.salesperson.crmUserId].filter(Boolean);
  const rows: any[] = await Appointment.find({
    ...(excludeAppointmentId ? { _id: { $ne: excludeAppointmentId } } : {}),
    organizationId: link.organizationId,
    status: { $ne: 'cancelled' },
    transparency: { $ne: 'transparent' },
    startTime: { $lt: to },
    endTime: { $gt: from },
    $or: [{ 'salesperson.userId': link.salesperson.userId }, { participants: { $in: ids } }],
    $expr: { $lt: [{ $subtract: ['$endTime', '$startTime'] }, 23 * 60 * 60 * 1000] },
  })
    .select('startTime endTime')
    .lean();
  return rows.map((row) => ({ start: new Date(row.startTime), end: new Date(row.endTime) }));
}

async function existingBooking(organizationId: string, leadIds: unknown[]) {
  const ids = leadIds.filter(Boolean);
  const booked: any[] = await BookingLink.find({ organizationId, leadId: { $in: ids }, appointmentId: { $ne: null } })
    .select('appointmentId storeCode salesperson')
    .lean();
  if (!booked.length) return null;
  const appointment: any = await Appointment.findOne({
    _id: { $in: booked.map((b) => b.appointmentId) },
    status: { $nin: ['cancelled', 'no-show', 'completed'] },
    startTime: { $gt: new Date() },
  })
    .sort({ startTime: 1 })
    .select('startTime endTime salesperson createdBy organizationId customerBooking title')
    .lean();
  if (!appointment) return null;
  const source = booked.find((b) => String(b.appointmentId) === String(appointment._id));
  return {
    appointment,
    storeCode: source?.storeCode as string | undefined,
    repName: String(appointment.salesperson?.name || source?.salesperson?.name || ''),
  };
}

function whenText(date: Date) {
  return formatInTimeZone(date, CALENDAR_TZ, "EEE, MMM d 'at' h:mm a");
}

const LEAD_FIELDS = 'firstName lastName phone email status vehicle vehicleId combinedInto';
const STAFF_ROLES = ['employee', 'admin', 'super_admin'];

async function contextFor(link: IBookingLink) {
  const orgIds = orgIdVariants(link.organizationId);
  const [found, settings, org, repActive] = await Promise.all([
    Lead.findOne({ _id: link.leadId, organizationId: { $in: orgIds } }).select(LEAD_FIELDS).lean() as any,
    bookingSettingsView(link.organizationId),
    mongoose.isValidObjectId(link.organizationId) ? (Organization.findById(link.organizationId).select('name').lean() as any) : null,
    User.exists({ _id: link.salesperson.userId, organizationId: link.organizationId, isActive: true, role: { $in: STAFF_ROLES } }),
  ]);
  let lead = found;
  const survivorId = found?.combinedInto?.leadId ? String(found.combinedInto.leadId) : '';
  if (survivorId && mongoose.isValidObjectId(survivorId)) {
    const survivor: any = await Lead.findOne({ _id: survivorId, organizationId: { $in: orgIds } }).select(LEAD_FIELDS).lean();
    if (survivor) lead = survivor;
  }
  const store = settings.stores.find((s) => s.code === link.storeCode) || null;
  return { lead, settings, store, repActive: Boolean(repActive), dealershipName: String(org?.name || store?.name || 'the dealership') };
}

export async function publicBookingView(token: string, now = new Date(), options: { change?: boolean; store?: string } = {}) {
  const link = await loadLink(token);
  const { lead, settings, repActive, dealershipName } = await contextFor(link);
  const booked = await existingBooking(link.organizationId, [link.leadId, lead?._id]);
  const expired = link.expiresAt.getTime() <= now.getTime();
  const ready = settings.stores.filter((s) => s.ready);
  const wanted = String(options.store || '').trim().toLowerCase().slice(0, 40);
  const store = ready.find((s) => s.code === wanted) || ready.find((s) => s.code === link.storeCode) || ready[0] || null;
  const unavailable = !repActive || !lead || !store || lead.status === NOT_A_LEAD_STATUS || CONTACT_RESTRICTED_STATUSES.includes(lead?.status);
  const name = firstWord(lead?.firstName);
  const shownStore = booked ? settings.stores.find((s) => s.code === booked.storeCode) || null : store;
  const canChange = Boolean(booked && !unavailable && shownStore?.ready && new Date(booked.appointment.startTime).getTime() > now.getTime());
  let days: BookableDay[] = [];
  const slotStore = booked ? (options.change && canChange ? shownStore : null) : !expired && !unavailable ? store : null;
  if (slotStore) {
    const rules = { hours: slotStore.hours, slotMinutes: settings.slotMinutes, daysAhead: settings.daysAhead, minNoticeMinutes: settings.minNoticeMinutes };
    const busy = await busyTimesFor(link, now, new Date(now.getTime() + (settings.daysAhead + 1) * DAY_MS), booked?.appointment._id);
    days = bookableDays(rules, busy, now);
  }
  const vehicle = lead?.vehicle ? [lead.vehicle.year, lead.vehicle.make, lead.vehicle.model].filter(Boolean).join(' ') : '';
  return {
    dealershipName,
    customerFirstName: name && !/^unknown$/i.test(name) ? name : '',
    repFirstName: firstWord(booked?.repName || link.salesperson.name),
    store: shownStore ? { name: shownStore.name, address: shownStore.address, mapsUrl: shownStore.address ? mapsUrl(shownStore.address) : null } : null,
    storeCode: shownStore?.code || null,
    stores: booked || expired || unavailable ? [] : ready.map((s) => ({ code: s.code, name: s.name })),
    vehicle,
    slotMinutes: settings.slotMinutes,
    expired,
    unavailable,
    canChange,
    booked: booked
      ? { start: new Date(booked.appointment.startTime).toISOString(), end: new Date(booked.appointment.endTime).toISOString(), when: whenText(new Date(booked.appointment.startTime)) }
      : null,
    days,
  };
}

const NOT_AVAILABLE_MESSAGE = 'Online booking isn’t available for this link. Please reply to our text and we’ll help.';

export async function bookFromLink(token: string, rawStart: unknown, now = new Date(), rawStore?: unknown) {
  const link = await loadLink(token);
  if (link.expiresAt.getTime() <= now.getTime()) throw new ApiError(410, 'This booking link has expired. Please ask us for a new one.');
  const wantedStore = typeof rawStore === 'string' ? rawStore.trim().toLowerCase().slice(0, 40) : '';
  const current = await publicBookingView(token, now, { store: wantedStore || undefined });
  if (current.booked) return current;
  if (current.unavailable || !current.store || !current.storeCode) throw new ApiError(400, NOT_AVAILABLE_MESSAGE);
  if (wantedStore && current.storeCode !== wantedStore) throw new ApiError(400, 'That store can’t take online bookings right now. Please pick another store.');
  const start = new Date(String(rawStart || ''));
  if (Number.isNaN(start.getTime())) throw new ApiError(400, 'Pick a time first.');

  if (link.appointmentId) {
    await BookingLink.updateOne({ _id: link._id, appointmentId: link.appointmentId }, { $set: { appointmentId: null, bookedAt: null, bookingStartedAt: null } });
  }
  const claimed = await BookingLink.findOneAndUpdate(
    { _id: link._id, appointmentId: null, $or: [{ bookingStartedAt: null }, { bookingStartedAt: { $lt: new Date(now.getTime() - CLAIM_STALE_MS) } }] },
    { $set: { bookingStartedAt: now } },
    { new: true },
  );
  if (!claimed) throw new ApiError(409, 'We’re already saving your booking. Please wait a moment and refresh.');
  const release = () => BookingLink.updateOne({ _id: link._id, appointmentId: null }, { $set: { bookingStartedAt: null } }).catch(() => undefined);

  try {
    const view = await publicBookingView(token, now, { store: current.storeCode });
    if (view.booked) {
      await release();
      return view;
    }
    if (view.unavailable || !view.store || view.storeCode !== current.storeCode) throw new ApiError(400, NOT_AVAILABLE_MESSAGE);
    const offered = view.days.some((day) => day.slots.includes(start.toISOString()));
    if (!offered) throw new ApiError(409, 'That time was just taken. Please pick another time.');

    const { lead, settings } = await contextFor(link);
    const store = settings.stores.find((s) => s.code === view.storeCode);
    if (!store) throw new ApiError(400, NOT_AVAILABLE_MESSAGE);
    const firstName = String(lead.firstName || '').trim() || 'Customer';
    const lastName = String(lead.lastName || '').trim() || '-';
    const end = new Date(start.getTime() + view.slotMinutes * 60_000);
    let appointment: any;
    try {
      appointment = await appointmentService.createAppointment(
        String(link.salesperson.crmUserId || link.salesperson.userId),
        link.organizationId,
        {
          title: `Store visit: ${[firstName, lead.lastName].filter(Boolean).join(' ').trim()}`,
          startTime: start,
          endTime: end,
          location: [store.name, store.address].filter(Boolean).join(', '),
          type: 'in-person',
          entryType: 'appointment',
          participants: [],
          customerBooking: { isCustomerBooking: true, firstName, lastName, email: String(lead.email || ''), phone: String(lead.phone || '') },
          leadId: String(lead._id),
          ...(lead.vehicleId ? { vehicleId: String(lead.vehicleId) } : {}),
          notes: 'Booked by the customer from a booking link.',
          salespersonUserId: String(link.salesperson.userId),
        },
        { actorName: 'Customer (online booking)' },
      );
    } catch (err: any) {
      if (err?.statusCode === 409) throw new ApiError(409, 'That time was just taken. Please pick another time.');
      if (err?.statusCode >= 400 && err?.statusCode < 500) throw new ApiError(400, 'We couldn’t book that time. Please reply to our text and we’ll help.');
      throw err;
    }

    await BookingLink.updateOne({ _id: link._id }, { $set: { appointmentId: appointment._id, bookedAt: new Date(), storeCode: store.code } });

    const when = whenText(start);
    const phone = String(lead.phone || '').trim();
    if (phone) {
      const directions = store.address ? ` ${store.address}. Directions: ${mapsUrl(store.address)}` : '';
      await sendAutomatedSms({
        orgId: link.organizationId,
        toPhone: phone,
        leadId: lead._id,
        customerName: [lead.firstName, lead.lastName].filter(Boolean).join(' '),
        senderName: 'Online booking',
        body: `You're booked for ${when} with ${firstWord(link.salesperson.name)} at ${store.name}.${directions} Reply STOP to opt out.`,
      }).catch((err) => console.warn('[OnlineBooking] confirmation text not sent', err?.message));
    }
    await notificationService.createNotification({
      userId: String(link.salesperson.crmUserId || link.salesperson.userId),
      organizationId: link.organizationId,
      type: 'appointment_created',
      title: 'Booked online',
      message: `${[firstName, lead.lastName].filter(Boolean).join(' ')} booked a visit for ${when} at ${store.name}.`,
      metadata: { appointmentId: String(appointment._id), leadId: String(lead._id), route: `/crm/leads?leadId=${String(lead._id)}` },
    }).catch((err) => console.warn('[OnlineBooking] rep notice not sent', err?.message));

    return publicBookingView(token, new Date());
  } catch (err) {
    await release();
    throw err;
  }
}

export const DAY_BEFORE_FIRST_HOUR = 9;
export const DAY_BEFORE_LAST_HOUR = 20;

const customerNameOf = (booking: any) =>
  [booking?.firstName, booking?.lastName].map((part) => String(part || '').trim()).filter((part) => part && part !== '-').join(' ') || 'A customer';

const repTargetOf = (appointment: any) => String(appointment?.salesperson?.crmUserId || appointment?.salesperson?.userId || '');

const leadMeta = (appointment: any) =>
  appointment?.leadId ? { leadId: String(appointment.leadId), route: `/crm/leads?leadId=${String(appointment.leadId)}` } : {};

export async function directionsForOnlineBooking(appointmentId: unknown): Promise<string | null> {
  if (!appointmentId || !mongoose.isValidObjectId(String(appointmentId))) return null;
  const link: any = await BookingLink.findOne({ appointmentId }).select('organizationId storeCode').lean();
  if (!link) return null;
  const settings = await settingsFor(link.organizationId);
  const address = settings.stores.find((s) => s.code === link.storeCode)?.address;
  return address ? mapsUrl(address) : null;
}

export async function runBookingDayBeforeSweep(now = new Date()) {
  const stats = { scanned: 0, sent: 0, errors: 0 };
  const hour = Number(formatInTimeZone(now, CALENDAR_TZ, 'H'));
  if (hour < DAY_BEFORE_FIRST_HOUR || hour >= DAY_BEFORE_LAST_HOUR) return stats;
  const noon = fromZonedTime(`${formatInTimeZone(now, CALENDAR_TZ, 'yyyy-MM-dd')}T12:00:00`, CALENDAR_TZ).getTime();
  const dayStart = (offset: number) => fromZonedTime(`${formatInTimeZone(new Date(noon + offset * DAY_MS), CALENDAR_TZ, 'yyyy-MM-dd')}T00:00:00`, CALENDAR_TZ);
  const links: any[] = await BookingLink.find({ appointmentId: { $ne: null }, bookedAt: { $gte: new Date(now.getTime() - 90 * DAY_MS), $lt: dayStart(0) } })
    .select('organizationId appointmentId storeCode salesperson')
    .limit(1000)
    .lean();
  if (!links.length) return stats;
  const appointments: any[] = await Appointment.find({
    _id: { $in: links.map((l) => l.appointmentId) },
    status: { $in: ['scheduled', 'confirmed'] },
    startTime: { $gte: dayStart(1), $lt: dayStart(2) },
    dayBeforeReminderSentAt: null,
  })
    .select('organizationId startTime customerBooking leadId salesperson')
    .lean();
  stats.scanned = appointments.length;
  const views = new Map<string, Awaited<ReturnType<typeof bookingSettingsView>>>();
  for (const appointment of appointments) {
    try {
      const claimed = await Appointment.updateOne(
        { _id: appointment._id, startTime: appointment.startTime, dayBeforeReminderSentAt: null },
        { $set: { dayBeforeReminderSentAt: now } },
        { timestamps: false },
      );
      if (!claimed.modifiedCount) continue;
      const phone = String(appointment.customerBooking?.phone || '').trim();
      if (!phone) continue;
      const orgId = String(appointment.organizationId);
      if (!views.has(orgId)) views.set(orgId, await bookingSettingsView(orgId));
      const link = links.find((l) => String(l.appointmentId) === String(appointment._id));
      const store = views.get(orgId)!.stores.find((s) => s.code === link?.storeCode);
      const first = firstWord(appointment.customerBooking?.firstName);
      const hello = first && !/^unknown$/i.test(first) ? `Hi ${first}! ` : 'Hi! ';
      const rep = firstWord(appointment.salesperson?.name || link?.salesperson?.name);
      const directions = store?.address ? ` ${store.address}. Directions: ${mapsUrl(store.address)}` : '';
      const sent = await sendAutomatedSms({
        orgId,
        toPhone: phone,
        leadId: appointment.leadId,
        customerName: customerNameOf(appointment.customerBooking),
        senderName: 'Online booking',
        body: `${hello}See you tomorrow, ${whenText(new Date(appointment.startTime))}${rep ? ` with ${rep}` : ''} at ${store?.name || 'our store'}.${directions} Need a different time? Use your booking link or reply to this text. Reply STOP to opt out.`,
      });
      if (sent) stats.sent++;
    } catch (err: any) {
      stats.errors++;
      console.warn('[OnlineBooking] day-before reminder not sent', err?.message);
    }
  }
  return stats;
}

async function upcomingBookingFor(token: string, now: Date) {
  const link = await loadLink(token);
  const { lead } = await contextFor(link);
  const booked = await existingBooking(link.organizationId, [link.leadId, lead?._id]);
  if (!booked || new Date(booked.appointment.startTime).getTime() <= now.getTime()) {
    throw new ApiError(409, 'There’s no upcoming visit to change. Please reply to our text and we’ll help.');
  }
  return booked.appointment;
}

export async function rescheduleFromLink(token: string, rawStart: unknown, now = new Date()) {
  const appointment = await upcomingBookingFor(token, now);
  const start = new Date(String(rawStart || ''));
  if (Number.isNaN(start.getTime())) throw new ApiError(400, 'Pick a time first.');
  const view = await publicBookingView(token, now, { change: true });
  if (!view.canChange) throw new ApiError(400, NOT_AVAILABLE_MESSAGE);
  if (!view.days.some((day) => day.slots.includes(start.toISOString()))) throw new ApiError(409, 'That time was just taken. Please pick another time.');
  const length = Math.max(15 * 60_000, new Date(appointment.endTime).getTime() - new Date(appointment.startTime).getTime());
  try {
    await appointmentService.updateAppointment(
      String(appointment._id),
      String(appointment.organizationId),
      String(appointment.createdBy),
      { startTime: start, endTime: new Date(start.getTime() + length) },
      { staffEditor: true, actorName: 'Customer (online booking)' },
    );
  } catch (err: any) {
    if (err?.statusCode === 409) throw new ApiError(409, 'That time was just taken. Please pick another time.');
    if (err?.statusCode >= 400 && err?.statusCode < 500) throw new ApiError(400, 'We couldn’t move your visit. Please reply to our text and we’ll help.');
    throw err;
  }
  const target = repTargetOf(appointment);
  if (target) {
    await notificationService.createNotification({
      userId: target,
      organizationId: String(appointment.organizationId),
      type: 'appointment_updated',
      title: 'Booking moved',
      message: `${customerNameOf(appointment.customerBooking)} moved their visit to ${whenText(start)}.`,
      metadata: { appointmentId: String(appointment._id), ...leadMeta(appointment) },
    }).catch((err) => console.warn('[OnlineBooking] rep notice not sent', err?.message));
  }
  return publicBookingView(token, new Date());
}

export async function cancelFromLink(token: string, now = new Date()) {
  const appointment = await upcomingBookingFor(token, now);
  await appointmentService.cancelAppointment(String(appointment._id), String(appointment.organizationId), String(appointment.createdBy), {
    staffEditor: true,
    actorName: 'Customer (online booking)',
  });
  const target = repTargetOf(appointment);
  if (target) {
    await notificationService.createNotification({
      userId: target,
      organizationId: String(appointment.organizationId),
      type: 'appointment_cancelled',
      title: 'Booking cancelled',
      message: `${customerNameOf(appointment.customerBooking)} cancelled their visit for ${whenText(new Date(appointment.startTime))}.`,
      metadata: { appointmentId: String(appointment._id), ...leadMeta(appointment) },
    }).catch((err) => console.warn('[OnlineBooking] rep notice not sent', err?.message));
  }
  return publicBookingView(token, new Date());
}
