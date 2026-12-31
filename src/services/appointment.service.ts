import Appointment, { AppointmentEmailNoticeType, IAppointment } from '../models/Appointment.model';
import User from '../models/User.model';
import Lead from '../models/lead.model';
import { getSocketIO, emitToOrg } from '../utils/socketEmitter';
import notificationService from './notification.service';
import emailService from './email.service';
import googleCalendarService from './googleCalendar.service';
import customerBookingService from './customerbooking.service';
import { isSmsOptedOut, notifyCustomerOfReschedule } from './communication.service';
import { ApiError } from '../utils/ApiError';
import { resolveSmsDestination } from '../utils/smsDestination';
import { CONTACT_RESTRICTED_STATUSES, NON_CUSTOMER_LEAD_STATUSES } from '../constants/leadStatus';
import { checkContactForSend, contactRestrictionMessage, isContactRestrictedError } from './contactRestriction.service';
import {
  SMS_OPTED_OUT_NOTICE_REASON,
  finishAppointmentSmsNotice,
  noticeOutcomeFromSendError,
  noticeOutcomeFromSendResult,
  plannedSmsNotice,
} from '../utils/appointmentSmsNotice';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import CrmUser from '../models/CrmUser.model';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { zoneDateStr } from '../utils/companyTimezone';
import { CALENDAR_TZ } from '../constants/calendarTimezone';
import { applyAppointmentPeriod } from './appointmentPeriod';
import {
  APPOINTMENT_COUNT_FIELDS,
  assertNoDuplicateVisit,
  dedupeAppointments,
  summarizeAppointmentCounts,
} from './appointmentDedup';
import { shouldSilencePastClose } from './appointmentSilentClose';
import {
  MEET_ROOM_LOCATION,
  refreshAppointmentMeetRoom,
  removeAppointmentMeetRoom,
  resolveAppointmentStore,
  syncAppointmentMeetRoom,
  takePlaceRequest,
} from './appointmentPlace.service';
import {
  carNames,
  carPlaces,
  carsOfAppointment,
  checkedCarLocations,
  checkedVehicleIds,
  ownVehicleId,
  savedVehicleIds,
  takeCarRequest,
  withCarLocations,
} from './appointmentCars.service';
import {
  clashMessage,
  customerContact,
  editClashes,
  editableFields,
  mergedGuests,
  mergedParticipants,
  withoutServerWritten,
} from './appointmentEdit.service';
import { appointmentMessagesOff, customerMessagesOffFromBody, normalizeAppointmentType } from '../utils/appointmentType';
import {
  appointmentSnapshot,
  assertSalespersonAvailable,
  denverDateTime,
  denverTime,
  diffAppointment,
  historyEntry,
  recordAppointmentHistory,
  resolveSalesperson,
  type AppointmentActor,
} from './appointmentHistory.service';

interface CreateAppointmentData {
  title: string;
  description?: string;
  startTime: Date;
  endTime: Date;
  location?: string;
  type: 'in-person' | 'phone' | 'video' | 'video-walkaround' | 'test-drive' | 'meeting' | 'other' | string;
  entryType: 'event' | 'task' | 'reminder' | 'appointment';
  participants: string[];
  guestEmails?: string[];
  customerBooking?: {
    isCustomerBooking: boolean;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
  };
  vehicleId?: string;
  vehicleIds?: string[];
  quoteId?: string;
  shipmentId?: string;
  leadId?: string;
  meetingLink?: string;
  notes?: string;
  outcomeNotes?: string;
  salespersonUserId?: string | null;
  allowDoubleBooking?: boolean;
  /** Where a car is for this visit; only when editing (2026-12-15). */
  carLocations?: unknown;
  /** Staff only (2026-12-19): no automatic texts or emails to the customer about this appointment. */
  customerMessagesOff?: boolean;
  /** true = notify the customer (default). false = no confirmation, reminder, or follow-up. */
  notifyCustomer?: boolean;
  /** Staff only (2026-12-19): how a visit that already happened went. Without one it waits in Follow up. */
  visitResult?: string;
}

export interface AppointmentCreateOptions {
  actorName?: string;
  /** Booked by the team in the CRM: the time may have passed already, and they decide what the customer gets (2026-12-19). */
  staffBooking?: boolean;
}

const VISIT_RESULTS = ['completed', 'no-show'] as const;
type VisitResult = (typeof VISIT_RESULTS)[number];

export interface AppointmentEditOptions {
  staffEditor?: boolean;
  actorName?: string;
  /** The CRM Appointments page already checked who may do this (2026-12-15). */
  accessChecked?: boolean;
  /**
   * false: nobody is told about this edit. true on a cancel: staff ticked the
   * text, so the customer is told even when their messages are off (2026-12-19).
   */
  notifyCustomer?: boolean;
  /**
   * What the editor's window was showing (2026-12-22), so an older window never
   * undoes someone else's change. Without these, nothing is compared.
   */
  seen?: { historyId?: unknown; participants?: unknown; guestEmails?: unknown };
}

/** The automatic messages about a visit: none when staff turned them off, or once its time has passed (2026-12-19). */
const customerIsTold = (appointment: { customerMessagesOff?: boolean; notifyCustomer?: boolean; startTime: Date | string }): boolean =>
  !appointmentMessagesOff(appointment) && new Date(appointment.startTime).getTime() > Date.now();

/** Stop later reminder sweeps from treating this visit as still due. */
function closeAppointmentReminders(appointment: IAppointment) {
  appointment.reminderSent = true;
  appointment.reminderSentAt = appointment.reminderSentAt || new Date();
  appointment.dayBeforeReminderSentAt = appointment.dayBeforeReminderSentAt || new Date();
}

async function stopUpcomingAppointmentAutomations(appointmentId: unknown, organizationId: string) {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const CrmAutomationRun = (await import('../models/CrmAutomationRun.model')).default;
    await CrmAutomationRun.updateMany(
      {
        organizationId,
        appointmentId: String(appointmentId),
        event: { $in: ['appointment_booked', 'appointment_rescheduled'] },
        status: { $in: ['waiting', 'running'] },
      },
      { $set: { status: 'stopped', reason: 'The appointment was cancelled, completed, or is no longer upcoming', leaseUntil: null, nextRunAt: null } },
    );
  } catch (error: any) {
    console.error('[AppointmentService] Could not stop appointment automations:', error?.message);
  }
}

/** Who booked it. Their account may be gone, and then only their id is left. */
const bookerId = (appointment: any): string =>
  String(appointment.createdBy?._id ?? (typeof appointment.populated === 'function' ? appointment.populated('createdBy') : null) ?? '');

/** People added to an appointment must be on this dealership's team. */
async function assertTeamMembers(orgId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const known = ids.every((id) => mongoose.isValidObjectId(id))
    ? (await Promise.all([
      User.countDocuments({ _id: { $in: ids }, organizationId: orgId }),
      CrmUser.countDocuments({ _id: { $in: ids }, organizationId: orgId }),
    ])).reduce((sum, count) => sum + count, 0)
    : 0;
  if (known !== ids.length) throw new ApiError(400, 'Choose participants from your team.');
}

async function actorNameFor(userId: string, given?: string): Promise<string> {
  if (given) return given;
  try {
    return (await resolveOrganizer(userId))?.name || 'Team member';
  } catch {
    return 'Team member';
  }
}

const resolveCalendarTarget = async (userId: string, orgId: string) => {
  const isCrmUser = await CrmUser.exists({ _id: userId });
  if (isCrmUser) return { type: 'crmUser' as const, id: userId };
  return { type: 'org' as const, id: orgId };
};

const resolveOrganizer = async (userId: string) => {
  const user = await User.findById(userId).select('name fullName email');
  if (user) return { name: user.name || (user as any).fullName, email: user.email };

  const crmUser = await CrmUser.findById(userId).select('fullName email');
  if (crmUser) return { name: crmUser.fullName, email: crmUser.email };

  return null;
};

/** The email a new booking sends, with its own answer link. */
const emailBooking = (appointment: any, organizer: NonNullable<Awaited<ReturnType<typeof resolveOrganizer>>>, email: string) => emailService.sendAppointmentInvitation(
  appointment,
  organizer,
  email,
  jwt.sign({ appointmentId: appointment._id, email }, process.env.JWT_SECRET || 'secret', { expiresIn: '30d' }),
  appointment.organizationId.toString(),
);

/** Whose name the emails carry: the person who booked it, or whoever makes this change once that account is gone. */
const organizerFor = async (appointment: any, userId: string) =>
  (await resolveOrganizer(bookerId(appointment))) ?? resolveOrganizer(userId);

const checkUserAvailability = async (
  userId: string,
  startTime: Date,
  endTime: Date,
  excludeAppointmentId?: string,
  organizationId?: string
) => {
  const filter: any = {
    participants: new mongoose.Types.ObjectId(userId),
    status: { $ne: 'cancelled' },
    transparency: { $ne: 'transparent' },
    $and: [
      { startTime: { $lt: endTime } },
      { endTime: { $gt: startTime } }
    ],
    $expr: {
      $lt: [
        { $subtract: ["$endTime", "$startTime"] },
        23 * 60 * 60 * 1000
      ]
    }
  };

  // Keep the availability check tenant-scoped when the caller knows the org.
  // organizationId is optional and appended to the existing signature so any
  // older direct callers of checkUserAvailability remain compatible.
  if (organizationId) {
    filter.organizationId = organizationId;
  }

  if (excludeAppointmentId) {
    filter._id = { $ne: new mongoose.Types.ObjectId(excludeAppointmentId) };
  }

  const conflict = await Appointment.findOne(filter);
  if (conflict) {
    const timeStr = `${denverDateTime(conflict.startTime)} - ${denverTime(conflict.endTime)}`;
    throw new ApiError(409, `Double-Booking Conflict: You already have "${conflict.title}" scheduled for ${timeStr}.`);
  }
};

export const SERVER_OWNED_APPOINTMENT_NOTICE_FIELDS = ['reminderSent', 'reminderSentAt', 'reminderSms', 'rescheduleNotice', 'customerEmailNotice'] as const;

export const CUSTOMER_CONTACT_REQUIRED_MESSAGE = 'Add a phone number or an email for the customer.';
const contactValue = (value: unknown) => String(value ?? '').trim();

export function contactBlockedEmailReason(error: unknown): string | null {
  return isContactRestrictedError(error) ? error.message : null;
}

export async function saveCustomerEmailNotice(
  appointment: any,
  emailType: AppointmentEmailNoticeType,
  blockedReason: string | null,
  customerEmailSent: boolean,
  persist = true,
) {
  if (blockedReason) {
    const notice = { status: 'not_sent' as const, emailType, reason: blockedReason, updatedAt: new Date() };
    appointment.customerEmailNotice = notice;
    if (persist) {
      await Appointment.updateOne({ _id: appointment._id }, { $set: { customerEmailNotice: notice } }, { timestamps: false })
        .catch((error: any) => console.error('[AppointmentService] Could not save the email warning:', error?.message));
    }
    return notice;
  }
  if (customerEmailSent && appointment.customerEmailNotice) {
    appointment.customerEmailNotice = undefined;
    if (persist) {
      await Appointment.updateOne({ _id: appointment._id }, { $unset: { customerEmailNotice: '' } }, { timestamps: false })
        .catch((error: any) => console.error('[AppointmentService] Could not clear the email warning:', error?.message));
    }
  }
  return null;
}

export function withoutServerOwnedNoticeFields<T>(data: T): T {
  if (!data || typeof data !== 'object') return data;
  const copy: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  for (const field of SERVER_OWNED_APPOINTMENT_NOTICE_FIELDS) delete copy[field];
  return copy as T;
}

async function planRescheduleNotice(appointment: any) {
  const phone = appointment.customerBooking?.phone;
  if (!phone) return undefined;
  const destination = resolveSmsDestination(phone, 'automated');
  if (!destination.ok) return plannedSmsNotice('not_sent', appointment.startTime, destination.message);
  const restrictionReason = contactRestrictionMessage(await checkContactForSend({
    organizationId: appointment.organizationId,
    phone,
    email: appointment.customerBooking?.email,
    leadId: appointment.leadId,
  }, { channel: 'sms', purpose: 'reschedule_text', actor: { kind: 'system', userId: 'system', name: null } }));
  if (restrictionReason) return plannedSmsNotice('not_sent', appointment.startTime, restrictionReason);
  const optedOut = await isSmsOptedOut(appointment.organizationId, phone).catch(() => false);
  if (optedOut) return plannedSmsNotice('not_sent', appointment.startTime, SMS_OPTED_OUT_NOTICE_REASON);
  return plannedSmsNotice('sending', appointment.startTime);
}

const sameAddress = (a: string, b: string) => {
  const addressLine = (place: string) => place.split('\n')[0].replace(/\s+/g, ' ').trim().toLowerCase();
  return addressLine(a) === addressLine(b);
};

/** Where the customer is told to go; '' when that can't be read, so an edit is never blocked by it. */
async function placeToldToCustomer(appointment: any): Promise<string> {
  try {
    return await (await import('./appointmentTexts.service')).customerPlaceText(appointment);
  } catch (error: any) {
    console.error('[AppointmentService] Could not read where the appointment is:', error?.message);
    return '';
  }
}

const createAppointment = async (userId: string, orgId: string, data: CreateAppointmentData, options: AppointmentCreateOptions = {}) => {
  // A car's place is set when editing, where it's checked against the appointment's cars (2026-12-15).
  const requestedMessagesOff = customerMessagesOffFromBody(data);
  const {
    allowDoubleBooking, carLocations: _carLocations, customerMessagesOff: _customerMessagesOff, notifyCustomer: _notifyCustomer, visitResult, ...withoutOverlapFlag
  } = withoutServerWritten(withoutServerOwnedNoticeFields(data));
  data = withoutOverlapFlag;
  if (data.type) data.type = normalizeAppointmentType(data.type, data.type);
  // Where it happens (2026-12-11): a store's address and the Suprah Meet room
  // are set here, never by the browser.
  const placeRequest = takePlaceRequest(data);
  data = placeRequest.rest;
  const pickedStore = placeRequest.storeCode !== undefined && placeRequest.storeCode !== null && placeRequest.storeCode !== ''
    ? await resolveAppointmentStore(orgId, placeRequest.storeCode)
    : null;
  if (pickedStore && placeRequest.wantsRoom) throw new ApiError(400, 'Choose either a store or a Suprah Meet room.');
  if (pickedStore) data.location = pickedStore.location;
  const typedAddress = placeRequest.typedAddress && !pickedStore && !placeRequest.wantsRoom && Boolean(String(data.location || '').trim());
  if (placeRequest.wantsRoom) {
    data.type = 'video';
    data.location = MEET_ROOM_LOCATION;
    data.meetingLink = undefined;
  }
  const start = new Date(data.startTime);
  const end = new Date(data.endTime);

  if (start >= end) {
    throw new ApiError(400, 'End time must be after start time');
  }

  const isCustomerBooking = Boolean(data.customerBooking?.isCustomerBooking);
  if (isCustomerBooking && !contactValue(data.customerBooking?.email) && !contactValue(data.customerBooking?.phone)) {
    throw new ApiError(400, CUSTOMER_CONTACT_REQUIRED_MESSAGE);
  }
  const salesperson = isCustomerBooking && data.salespersonUserId
    ? await resolveSalesperson(orgId, data.salespersonUserId)
    : null;
  const now = new Date();
  const startPassed = start < now;
  if (startPassed && !options.staffBooking) throw new ApiError(400, 'Cannot schedule appointments in the past');
  // The team can write down a visit that already happened, with how it went (2026-12-19).
  const result = options.staffBooking && isCustomerBooking && visitResult ? (visitResult as VisitResult) : null;
  if (result && (!startPassed || !VISIT_RESULTS.includes(result))) {
    throw new ApiError(400, 'Only a visit that already happened can be saved as Completed or No-show.');
  }
  const visitIsOver = startPassed && (Boolean(result) || zoneDateStr(start, CALENDAR_TZ) !== zoneDateStr(now, CALENDAR_TZ));
  // Nothing goes out about a visit that's over; one from earlier today may still be going on.
  const customerMessagesOff = requestedMessagesOff;
  // Default is notify. Only the team can turn messages off; a visit already over
  // is also kept quiet when staff write it down after the fact.
  const messagesOff = Boolean(options.staffBooking) && isCustomerBooking && (visitIsOver || customerMessagesOff === true);
  // Two visits at the same time only matter for times still to come.
  // Keep this check first so a same-salesperson conflict still returns the
  // existing Double-Booking Conflict message.
  if (allowDoubleBooking !== true && !startPassed) {
    if (isCustomerBooking) {
      if (salesperson) await assertSalespersonAvailable(orgId, salesperson, start, end);
    } else {
      await checkUserAvailability(userId, start, end, undefined, orgId);
    }
  }
  // Same customer + same salesperson + same start minute is a duplicate
  // visit. Two different salespeople may still book that customer then.
  if (isCustomerBooking) {
    await assertNoDuplicateVisit({
      organizationId: orgId,
      startTime: start,
      leadId: data.leadId,
      email: data.customerBooking?.email,
      phone: data.customerBooking?.phone,
      salespersonUserId: salesperson?.userId,
    });
  }

  // Only this dealership's own cars, the same check as an edit (2026-12-22).
  const cars = {
    ...(data.vehicleId ? { vehicleId: await ownVehicleId(orgId, data.vehicleId) } : {}),
    ...(data.vehicleIds?.length ? { vehicleIds: await checkedVehicleIds(orgId, data.vehicleIds) } : {}),
  };

  const isCrmUser = await CrmUser.exists({ _id: userId });
  const identityModel = isCrmUser ? 'CrmUser' : 'User';
  const salespersonParticipant = salesperson
    ? String(identityModel === 'CrmUser' ? salesperson.crmUserId || '' : salesperson.userId)
    : '';
  const participants = [...new Set([...(salespersonParticipant ? [salespersonParticipant] : [userId]), ...(data.participants ?? [])])];
  const { salespersonUserId: _salespersonUserId, ...appointmentData } = data;

  const guestEmails = (data.guestEmails || []).map(email => ({
    email: email.toLowerCase().trim(),
    status: 'pending' as const,
  }));

  let customerBooking = undefined;
  if (data.customerBooking?.isCustomerBooking) {
    customerBooking = {
      firstName: data.customerBooking.firstName.trim(),
      lastName: data.customerBooking.lastName.trim(),
      email: contactValue(data.customerBooking.email).toLowerCase(),
      phone: contactValue(data.customerBooking.phone),
      isCustomerBooking: true,
      bookingHistory: {
        previousBookings: [],
        totalBookings: 1,
        lastBookedAt: new Date()
      }
    };
  }

  // Only team members (the CRM) can make a Suprah Meet room.
  if (placeRequest.wantsRoom && identityModel !== 'CrmUser') throw new ApiError(403, 'Only team members can make a Suprah Meet room.');
  const appointmentId = new mongoose.Types.ObjectId();
  // A video call that already happened is saved without a room to join.
  const makeRoom = placeRequest.wantsRoom && !startPassed;
  const room = makeRoom
    ? await syncAppointmentMeetRoom({
      _id: appointmentId, organizationId: orgId, title: data.title, startTime: start, status: 'scheduled',
      salesperson, createdBy: userId, createdByModel: identityModel,
    }, { create: true })
    : null;
  if (makeRoom && !room) throw new ApiError(400, 'The Suprah Meet room could not be made. Pick a future time and try again.');

  const appointment = await Appointment.create({
    ...appointmentData,
    ...cars,
    _id: appointmentId,
    ...(pickedStore ? { storeCode: pickedStore.storeCode } : {}),
    ...(typedAddress ? { locationTyped: true } : {}),
    ...(room ? { meetingLink: room.url, meetingRoomCode: room.code } : {}),
    salesperson,
    createdBy: userId,
    createdByModel: identityModel,
    participantModel: identityModel,
    organizationId: orgId,
    participants,
    guestEmails,
    customerBooking,
    ...(messagesOff ? { customerMessagesOff: true } : {}),
    leadId: data.leadId ? new mongoose.Types.ObjectId(data.leadId) : undefined,
    status: result || 'scheduled',
    ...(result ? {
      statusHistory: [{
        from: 'scheduled', to: result, changedAt: now, changedBy: userId, ...(options.actorName ? { actorName: options.actorName } : {}),
      }],
    } : {}),
    entryType: data.entryType || 'appointment'
  }).catch(async (error) => {
    if (room) await removeAppointmentMeetRoom({ _id: appointmentId, organizationId: orgId }).catch(() => undefined);
    throw error;
  });

  const organizer = await resolveOrganizer(userId);

  if (!organizer) {
    throw new ApiError(404, 'Organizer not found');
  }

  console.log('Appointment created:', appointment._id);
  await recordAppointmentHistory(appointment, { userId, name: options.actorName || organizer.name || 'Team member' }, 'created');

  try {
    const target = await resolveCalendarTarget(userId, orgId);
    await googleCalendarService.syncAppointmentToGoogleCalendar(appointment, target);
    console.log(`Synced to ${target.type}'s Google Calendar`);
  } catch (error) {
    console.error('Failed to sync to Google Calendar:', error);
  }

  // A visit that's over says nothing about an upcoming one, so the lead keeps its status.
  if (data.leadId && !visitIsOver) {
    await Lead.updateOne(
      { _id: data.leadId, organizationId: orgId, status: { $nin: CONTACT_RESTRICTED_STATUSES }, 'combinedInto.leadId': { $exists: false } },
      { status: 'Appointment Set' },
    );
  }

  let invitationBlockedReason: string | null = null;
  let customerInvitationSent = false;
  if (customerBooking && customerBooking.email && !startPassed && !messagesOff) {
    try {
      await emailBooking(appointment, organizer, customerBooking.email);
      customerInvitationSent = true;
      console.log(`✅ Sent customer booking invitation to ${customerBooking.email}`);
    } catch (error) {
      invitationBlockedReason = contactBlockedEmailReason(error);
      console.error(`❌ Failed to send customer booking invitation:`, error);
    }
  }

  // Send invitations to guest emails
  if (guestEmails.length > 0 && !startPassed) {
    const invitationPromises = guestEmails.map(async (guest) => {
      try {
        await emailBooking(appointment, organizer, guest.email);
      } catch (error) {
        invitationBlockedReason = invitationBlockedReason || contactBlockedEmailReason(error);
        console.error(`Failed to send invitation to ${guest.email}:`, error);
      }
    });

    await Promise.allSettled(invitationPromises);
  }
  await saveCustomerEmailNotice(appointment, 'invitation', invitationBlockedReason, customerInvitationSent);

  const participantIds = participants.filter(p => p !== userId);
  await Promise.all(
    participantIds.map(participantId =>
      notificationService.createNotification({
        userId: participantId,
        type: 'appointment_created',
        title: `New ${data.entryType.charAt(0).toUpperCase() + data.entryType.slice(1)}`,
        message: `You have been invited to "${data.title}" on ${start.toLocaleDateString()}`,
        metadata: {
          appointmentId: appointment._id,
          title: data.title,
          startTime: data.startTime,
          entryType: data.entryType,
          createdBy: userId
        },
        organizationId: orgId
      })
    )
  );

  if (customerBooking) {
    try {
      await customerBookingService.updateBookingHistory(appointment._id.toString());
    } catch (error) {
      console.error('Failed to update customer booking history:', error);
    }
  }

  // Senior Fix: Transition Lead to "Appointment Set"
  if (!visitIsOver && (data.customerBooking?.isCustomerBooking || (data.participants?.length ?? 0) > 0)) {
    try {
      // Look for a lead matching the email or context
      const leadEmail = data.customerBooking?.email || (data as any).email;
      if (leadEmail) {
        const updatedLead = await Lead.findOneAndUpdate(
          { email: leadEmail, organizationId: orgId, status: { $nin: [...CONTACT_RESTRICTED_STATUSES, ...NON_CUSTOMER_LEAD_STATUSES] }, 'combinedInto.leadId': { $exists: false } },
          { status: 'Appointment Set' },
          { new: true }
        );
        if (updatedLead) {
          const io = getSocketIO();
          if (io) io.to(crmStaffRoom(String(orgId))).emit('lead:update', updatedLead);
        }
      }
    } catch (error) {
      console.error('Failed to transition lead to Appointment Set:', error);
    }
  }

  return appointment.populate('participants createdBy', 'name fullName email avatar');
};

// =============================================================================
// FIX: Safe ObjectId casting helper
// =============================================================================
const safeObjectId = (id: string): mongoose.Types.ObjectId | string => {
  try {
    if (mongoose.Types.ObjectId.isValid(id) && new mongoose.Types.ObjectId(id).toString() === id) {
      return new mongoose.Types.ObjectId(id);
    }
    return id;
  } catch {
    return id;
  }
};

const getUserAppointments = async (
  userId: string,
  orgId: string,
  options: {
    status?: string;
    entryType?: string;
    startDate?: Date;
    endDate?: Date;
    limit?: number;
    skip?: number;
    includeCustomerBookings?: boolean;
    customerBookingsOnly?: boolean;
    period?: unknown;
    from?: unknown;
    to?: unknown;
  } = {}
) => {
  const filter: any = {
    organizationId: orgId,
  };

  const userOid = safeObjectId(userId);
  filter.participants = userOid;

  if (options.status) {
    filter.status = options.status;
  }

  if (options.entryType) {
    filter.entryType = options.entryType;
  }

  if (options.customerBookingsOnly) {
    filter['customerBooking.isCustomerBooking'] = true;
  } else if (options.includeCustomerBookings === false) {
    filter['customerBooking.isCustomerBooking'] = { $ne: true };
  }

  const period = applyAppointmentPeriod(filter, {
    startDate: options.startDate,
    endDate: options.endDate,
    period: options.period,
    from: options.from,
    to: options.to,
  });

  const appointments = await Appointment.find(filter)
    .populate('participants createdBy', 'name email avatar')
    .sort({ startTime: 1 })
    .limit(options.limit || 2500)
    .skip(options.skip || 0);

  const countedRows = await Appointment.find(filter).select(APPOINTMENT_COUNT_FIELDS).lean();
  const counts = summarizeAppointmentCounts(countedRows as any[]);

  return { appointments: dedupeAppointments(appointments as any) as typeof appointments, total: counts.total, counts, period };
};

const getCustomerBookings = async (
  userId: string,
  orgId: string,
  options: {
    startDate?: Date;
    endDate?: Date;
    status?: string;
    period?: unknown;
    from?: unknown;
    to?: unknown;
  } = {}
) => {
  const filter: any = {
    organizationId: orgId,
    'customerBooking.isCustomerBooking': true
  };

  if (options.status) {
    filter.status = options.status;
  }

  const period = applyAppointmentPeriod(filter, {
    startDate: options.startDate,
    endDate: options.endDate,
    period: options.period,
    from: options.from,
    to: options.to,
  });

  const appointments = await Appointment.find(filter)
    // Customer-booking records are also opened by the shared appointment
    // details modal. Populate both refPath-backed identities so this endpoint
    // returns the same participant shape as the regular appointment flow.
    .populate({ path: 'participants', select: 'name fullName email avatar' })
    .populate({ path: 'createdBy', select: 'name fullName email avatar' })
    .sort({ startTime: -1 });

  const unique = dedupeAppointments(appointments as any) as typeof appointments;
  return { appointments: unique, total: unique.length, counts: summarizeAppointmentCounts(appointments as any), period };
};

/** Someone else saved this appointment after it was read for this edit. */
class SavedMeanwhile extends Error {}

/** The save's own condition (`$where`) no longer matched the saved appointment. */
const changedMeanwhile = (error: unknown) => ['DocumentNotFoundError', 'VersionError'].includes((error as Error | null)?.name ?? '');

const saveEdit = async (
  appointmentId: string,
  orgId: string,
  userId: string,
  updateData: Partial<CreateAppointmentData & { status: string; outcomeNotes: string }>,
  options: AppointmentEditOptions = {}
) => {
  const appointment = await Appointment.findOne({ _id: appointmentId, organizationId: orgId })
    .populate('createdBy', 'name fullName email');

  if (!appointment) {
    throw new ApiError(404, 'Appointment not found');
  }

  const isCreator = bookerId(appointment) === userId;
  const isParticipant = appointment.participants.some(p => p.toString() === userId);
  const isCustomerBooking = Boolean(appointment.customerBooking?.isCustomerBooking);
  const staffMayEdit = Boolean(options.staffEditor) && isCustomerBooking;

  if (!options.accessChecked && !isCreator && !isParticipant && !staffMayEdit) {
    throw new ApiError(403, 'Not authorized to update this appointment');
  }

  const requestedMessagesOff = customerMessagesOffFromBody(updateData);
  updateData = editableFields(updateData);
  if (updateData.type) updateData.type = normalizeAppointmentType(updateData.type, updateData.type);
  // Setting the status to Cancelled is a cancellation (2026-12-22): the same rule, and the customer hears the same.
  const cancelling = updateData.status === 'cancelled' && appointment.status !== 'cancelled';
  if (cancelling && !options.accessChecked && !isCreator && !staffMayEdit) {
    throw new ApiError(403, 'Only the creator can cancel this appointment');
  }
  // Back on after it was cancelled (2026-12-22): its time is checked again and it's told like a new booking.
  const reopening = appointment.status === 'cancelled' && ['scheduled', 'confirmed'].includes(String(updateData.status || ''));
  if (updateData.title !== undefined && !String(updateData.title || '').trim()) throw new ApiError(400, 'Add a title.');
  // Two people can add someone at the same time: both stay (2026-12-22).
  if (updateData.participants !== undefined) {
    updateData.participants = mergedParticipants(appointment.participants, updateData.participants, options.seen?.participants);
  }
  if (updateData.guestEmails !== undefined) {
    updateData.guestEmails = mergedGuests(appointment.guestEmails || [], updateData.guestEmails, options.seen?.guestEmails) as any;
  }
  if (updateData.customerBooking !== undefined) {
    const contact = customerContact(appointment.customerBooking, updateData.customerBooking);
    if (contact) updateData.customerBooking = contact as any;
    else delete updateData.customerBooking;
  }
  const sameIds = (next: unknown, current: unknown[]) => {
    if (!Array.isArray(next)) return false;
    const a = [...new Set(next.map(String))].sort();
    const b = [...new Set(current.map((item: any) => String(item?._id ?? item)))].sort();
    return a.length === b.length && a.every((value, index) => value === b[index]);
  };
  const sameGuests = (next: unknown, current: unknown[]) => {
    if (!Array.isArray(next)) return false;
    const emails = (list: unknown[]) => [...new Set(list.map((item: any) => String(item?.email ?? item).toLowerCase().trim()))].sort();
    const a = emails(next);
    const b = emails(current);
    return a.length === b.length && a.every((value, index) => value === b[index]);
  };
  if (updateData.participants !== undefined && sameIds(updateData.participants, appointment.participants)) delete updateData.participants;
  if (updateData.guestEmails !== undefined && sameGuests(updateData.guestEmails, appointment.guestEmails || [])) delete updateData.guestEmails;

  if (!isCreator && !staffMayEdit && (updateData.participants || updateData.guestEmails)) {
    throw new ApiError(403, 'Only the creator can modify participants or guests');
  }
  if (!isCreator && Array.isArray(updateData.participants)) {
    const current = appointment.participants.map((item: any) => String(item?._id ?? item));
    await assertTeamMembers(orgId, [...new Set(updateData.participants.map(String))].filter((id) => !current.includes(id)));
  }

  const { customerMessagesOff: _customerMessagesOff, notifyCustomer: _notifyCustomer, ...fields } = updateData as typeof updateData & { notifyCustomer?: boolean };
  updateData = fields;
  const customerMessagesOff = requestedMessagesOff;
  // Cars (2026-12-15): checked against this dealership's inventory before they're saved.
  const carRequest = takeCarRequest(updateData);
  updateData = carRequest.rest;
  const pickedCars = carRequest.vehicleIds === undefined ? null : await checkedVehicleIds(orgId, carRequest.vehicleIds);
  const carsTouched = pickedCars !== null || carRequest.carLocations !== undefined;
  const carsBefore = carsTouched ? await carsOfAppointment(orgId, appointment) : [];
  // Place (2026-12-11): the store and the Suprah Meet room are server-owned.
  // Staff can pick another store or type a different address (2026-12-15); a
  // typed address unlinks the store, so texts send what was typed. Replacing
  // the room's link or changing it to a non-video visit removes the room.
  const placeRequest = takePlaceRequest(updateData);
  updateData = placeRequest.rest;
  const pickedStore = placeRequest.storeCode !== undefined && placeRequest.storeCode !== null && placeRequest.storeCode !== ''
    ? await resolveAppointmentStore(orgId, placeRequest.storeCode)
    : null;
  if (pickedStore) updateData.location = pickedStore.location;
  const nextLocation = String((updateData.location === undefined ? appointment.location : updateData.location) || '').trim();
  const locationChanged = nextLocation !== String(appointment.location || '').trim();
  // The same words can be kept and marked as the address to send.
  const newlyTyped = placeRequest.typedAddress && !pickedStore && Boolean(nextLocation) && !appointment.locationTyped && !appointment.storeCode;
  const placeTouched = locationChanged || newlyTyped || Boolean(pickedStore && pickedStore.storeCode !== appointment.storeCode);
  const placeBefore = placeTouched && options.staffEditor && isCustomerBooking ? await placeToldToCustomer(appointment) : '';
  const roomLink = String(appointment.meetingLink || '').trim();
  const roomReplaced = Boolean(appointment.meetingRoomCode) && (
    (updateData.meetingLink !== undefined && String(updateData.meetingLink || '').trim() !== roomLink)
    || (updateData.type !== undefined && String(updateData.type) !== 'video')
  );
  const allowDoubleBooking = updateData.allowDoubleBooking === true;
  delete updateData.allowDoubleBooking;
  const before = appointmentSnapshot(appointment);
  const salespersonChange = Object.prototype.hasOwnProperty.call(updateData, 'salespersonUserId');
  const requestedSalesperson = updateData.salespersonUserId;
  delete updateData.salespersonUserId;
  if (salespersonChange && !isCustomerBooking) {
    throw new ApiError(400, 'Only customer appointments have a salesperson.');
  }
  const previousSalesperson: any = appointment.salesperson || null;
  const nextSalesperson = salespersonChange
    ? (requestedSalesperson ? await resolveSalesperson(orgId, requestedSalesperson) : null)
    : previousSalesperson;
  const previousStatus = appointment.status;
  const previousStartTime = appointment.startTime;
  const previousEndTime = appointment.endTime;
  Object.assign(appointment, updateData);
  if (staffMayEdit && typeof customerMessagesOff === 'boolean') appointment.customerMessagesOff = customerMessagesOff || undefined;
  if (pickedStore) {
    appointment.storeCode = pickedStore.storeCode;
    appointment.locationTyped = undefined;
  } else if (placeTouched) {
    appointment.storeCode = undefined;
    appointment.locationTyped = nextLocation ? true : undefined;
  }
  let carsAfter = carsBefore;
  if (carsTouched) {
    if (pickedCars && !sameIds(pickedCars, savedVehicleIds(appointment))) {
      appointment.vehicleIds = pickedCars.map((id) => new mongoose.Types.ObjectId(id));
      // Website test drives and online bookings keep their car in its own field too.
      if (appointment.vehicleId) appointment.vehicleId = appointment.vehicleIds[0];
      carsAfter = await carsOfAppointment(orgId, appointment);
    }
    const places = checkedCarLocations(carRequest.carLocations ?? appointment.carLocations, carsAfter);
    appointment.carLocations = places.length ? places : undefined;
    carsAfter = withCarLocations(carsAfter, places);
  }
  if (roomReplaced) {
    if (String(appointment.meetingLink || '').trim() === roomLink) appointment.meetingLink = undefined;
    appointment.meetingRoomCode = undefined;
  }
  if (appointment.customerBooking?.isCustomerBooking) {
    appointment.customerBooking.email = contactValue(appointment.customerBooking.email).toLowerCase();
    appointment.customerBooking.phone = contactValue(appointment.customerBooking.phone);
    if (!appointment.customerBooking.email && !appointment.customerBooking.phone) {
      throw new ApiError(400, CUSTOMER_CONTACT_REQUIRED_MESSAGE);
    }
  }
  if (salespersonChange) {
    const participantIdFor = (person: any) => person
      ? String(appointment.participantModel === 'CrmUser' ? person.crmUserId || '' : person.userId)
      : '';
    const creatorId = bookerId(appointment);
    const removeId = participantIdFor(previousSalesperson);
    const addId = participantIdFor(nextSalesperson);
    let ids = appointment.participants.map((item: any) => String(item?._id ?? item));
    ids = ids.filter((id) => id !== removeId && id !== creatorId);
    ids.push(addId || creatorId);
    appointment.participants = [...new Set(ids)].map((id) => new mongoose.Types.ObjectId(id)) as any;
    appointment.salesperson = nextSalesperson as any;
  }
  const timeChanged = new Date(appointment.startTime).getTime() !== new Date(previousStartTime).getTime()
    || new Date(appointment.endTime).getTime() !== new Date(previousEndTime).getTime();
  if (updateData.endTime !== undefined && new Date(appointment.startTime).getTime() >= new Date(appointment.endTime).getTime()) {
    throw new ApiError(400, 'End time must be after start time');
  }
  // Someone else changed the same detail after this window opened: they choose first, and nothing is saved yet (2026-12-22).
  const clashes = editClashes(appointment.changeHistory, options.seen?.historyId, diffAppointment(
    { ...before, cars: carNames(carsBefore), carPlaces: carPlaces(carsBefore) },
    { ...appointmentSnapshot(appointment), cars: carNames(carsAfter), carPlaces: carPlaces(carsAfter) },
  ));
  if (clashes.length) throw new ApiError(409, clashMessage(clashes), clashes);
  // A cancelled visit has no news for the customer; the cancellation itself is told below.
  const tellCustomer = options.notifyCustomer !== false && customerIsTold(appointment) && appointment.status !== 'cancelled';
  const stillToCome = new Date(appointment.startTime).getTime() > Date.now();
  const activeSalesperson: any = appointment.salesperson;
  // Two visits at the same time only matter for times still to come.
  if (!allowDoubleBooking && stillToCome && isCustomerBooking && activeSalesperson?.userId && appointment.status !== 'cancelled'
    && (timeChanged || reopening || (salespersonChange && String(activeSalesperson.userId) !== String(previousSalesperson?.userId || '')))) {
    await assertSalespersonAvailable(orgId, activeSalesperson, appointment.startTime, appointment.endTime, appointment._id);
  }
  // A cancelled visit isn't put back on when the customer already has that visit, even with Save anyway (2026-12-28).
  if (reopening && isCustomerBooking) {
    await assertNoDuplicateVisit({
      organizationId: orgId,
      startTime: appointment.startTime,
      leadId: appointment.leadId,
      email: appointment.customerBooking?.email,
      phone: appointment.customerBooking?.phone,
      salespersonUserId: activeSalesperson?.userId,
      excludeAppointmentId: appointment._id,
    });
  }
  if (updateData.status && updateData.status !== previousStatus) {
    appointment.statusHistory = appointment.statusHistory || [];
    appointment.statusHistory.push({
      from: previousStatus,
      to: updateData.status,
      changedAt: new Date(),
      changedBy: userId,
    });
    if (shouldSilencePastClose(appointment.startTime, updateData.status)) {
      appointment.customerMessagesOff = true;
    }
    if (['cancelled', 'completed', 'no-show'].includes(String(updateData.status))) {
      closeAppointmentReminders(appointment);
      await stopUpcomingAppointmentAutomations(appointment._id, orgId);
    }
  }

  const startTimeChanged = Boolean(updateData.startTime) &&
    new Date(updateData.startTime as any).getTime() !== new Date(previousStartTime).getTime();
  // A new time gives a missed visit another chance; correcting when it was doesn't.
  if (startTimeChanged && stillToCome && previousStatus === 'no-show' && appointment.status === 'no-show') {
    appointment.status = 'scheduled';
    appointment.statusHistory = appointment.statusHistory || [];
    appointment.statusHistory.push({
      from: 'no-show',
      to: 'scheduled',
      changedAt: new Date(),
      changedBy: userId,
    });
    appointment.noShowFollowUpSentAt = undefined;
    appointment.noShowFollowUpStatus = undefined;
    appointment.noShowFollowUpAttemptCount = undefined;
    appointment.noShowFollowUpLastAttemptAt = undefined;
    appointment.noShowFollowUpNextRetryAt = undefined;
    appointment.noShowFollowUpFailureReason = undefined;
  }
  if (startTimeChanged) {
    try {
      if (mongoose.connection.readyState === 1) {
      const CrmAutomationRun = (await import('../models/CrmAutomationRun.model')).default;
      await CrmAutomationRun.updateMany(
        {
          organizationId: orgId,
          appointmentId: String(appointment._id),
          event: { $in: ['appointment_booked', 'appointment_rescheduled'] },
          status: { $in: ['waiting', 'running'] },
        },
        { $set: { targetAt: appointment.startTime } },
      );
      }
    } catch (error: any) {
      console.error('[AppointmentService] Could not move appointment automation times:', error?.message);
    }
    appointment.reminderSent = false;
    appointment.reminderSentAt = undefined;
    appointment.dayBeforeReminderSentAt = undefined;
    appointment.reminderTime = undefined;
    appointment.rescheduleAwaitingReplyAt = undefined;
    appointment.rescheduleStatedPreference = undefined;
    appointment.reminderSms = undefined;
    appointment.rescheduleNotice = tellCustomer && !reopening ? await planRescheduleNotice(appointment) : undefined;
    if (appointment.rescheduleNotice?.status === 'not_sent') {
      console.warn(`[AppointmentService] Reschedule text not sent for ${appointmentId}: ${appointment.rescheduleNotice.reason}`);
    }
  }

  const actorName = await actorNameFor(userId, options.actorName);
  const changes = diffAppointment(
    { ...before, cars: carNames(carsBefore), carPlaces: carPlaces(carsBefore) },
    { ...appointmentSnapshot(appointment), cars: carNames(carsAfter), carPlaces: carPlaces(carsAfter) },
  );
  const action = cancelling ? 'cancelled' : 'updated';
  // The history is saved with the change, and only when no one added to it since it was read (2026-12-22).
  const entries = appointment.changeHistory?.length ?? 0;
  const entry = historyEntry({ userId, name: actorName }, action, changes);
  if (entry) (appointment.changeHistory ??= []).push(entry);
  appointment.$where = { [`changeHistory.${entries}`]: { $exists: false } };
  console.log(`[AppointmentService] Saving appointment ${appointmentId}...`);
  try {
    await appointment.save();
  } catch (error) {
    throw changedMeanwhile(error) ? new SavedMeanwhile() : error;
  }
  appointment.$where = {};
  if (roomReplaced) {
    await removeAppointmentMeetRoom(appointment).catch((error: any) => {
      console.error('[AppointmentService] Suprah Meet room not removed:', error?.message);
    });
  } else if (!cancelling) {
    await refreshAppointmentMeetRoom(appointment);
  }
  console.log(`[AppointmentService] Saved. Starting sync...`);
  await recordAppointmentHistory(appointment, { userId, name: actorName }, action, changes, { saved: true });
  // Where the customer goes now, when that's different from what they were told (2026-12-15).
  const placeNow = placeTouched && options.staffEditor && isCustomerBooking ? await placeToldToCustomer(appointment) : '';
  const newPlace = sameAddress(placeNow, placeBefore) ? '' : placeNow;
  // Where a car is parked and whether messages go out are for staff, so those alone don't email the customer.
  const staffOnlyChange = changes.length > 0 && changes.every((change) => ['carPlaces', 'customerMessages'].includes(change.field));

  emitToOrg(orgId, 'appointment:status_updated', {
    _id: appointment._id,
    orgId,
    leadId: appointment.leadId,
    status: appointment.status,
    startTime: appointment.startTime,
  });
  if (cancelling) {
    await finishCancel(appointment, orgId, userId, options);
    return appointment.populate('participants createdBy', 'name fullName email avatar');
  }

  const plannedNotice = appointment.rescheduleNotice;
  if (startTimeChanged && plannedNotice?.status === 'sending') {
    const forStartTime = plannedNotice.forStartTime;
    (newPlace ? notifyCustomerOfReschedule(appointment, { newPlace }) : notifyCustomerOfReschedule(appointment))
      .then(noticeOutcomeFromSendResult, noticeOutcomeFromSendError)
      .then((outcome) => finishAppointmentSmsNotice(appointment._id, 'rescheduleNotice', forStartTime, outcome))
      .catch((error: any) => {
        console.error('[AppointmentService] Failed to notify customer of reschedule:', error?.message);
      });
  }

  const repReplaced = salespersonChange && Boolean(previousSalesperson?.userId) && Boolean(nextSalesperson?.userId)
    && String(nextSalesperson?.userId) !== String(previousSalesperson?.userId);
  // One text per edit: a new time's text carries the new address, and a new address's text names the new rep.
  if (reopening) {
    // The booked text has the time, the place and the rep.
    if (options.staffEditor && tellCustomer) {
      import('./appointmentTexts.service')
        .then(({ sendBookedText }) => sendBookedText(appointment._id, { senderName: actorName }))
        .catch((error: any) => {
          console.error('[AppointmentService] Failed to text the customer that the visit is back on:', error?.message);
        });
    }
  } else if (newPlace && !startTimeChanged && tellCustomer) {
    import('./appointmentTexts.service')
      .then(({ sendPlaceChangeText }) => sendPlaceChangeText(appointment._id, { first: !placeBefore, newRep: repReplaced }))
      .catch((error: any) => {
        console.error('[AppointmentService] Failed to text the customer about the new address:', error?.message);
      });
  } else if (repReplaced && !startTimeChanged && options.staffEditor && tellCustomer) {
    import('./appointmentTexts.service')
      .then(({ sendRepChangeText }) => sendRepChangeText(appointment._id))
      .catch((error: any) => {
        console.error('[AppointmentService] Failed to text the customer about the new rep:', error?.message);
      });
  }

  // Cancelling took it off the calendar, so an edit to a cancelled one doesn't put it back.
  if (appointment.status !== 'cancelled') {
    try {
      // The booker's Google Calendar has it, whoever edits it (2026-12-22).
      const target = await resolveCalendarTarget(bookerId(appointment), orgId);
      console.log(`[AppointmentService] Syncing to Google Calendar for ${target.type} ${target.id}...`);
      await googleCalendarService.syncAppointmentToGoogleCalendar(appointment, target, ...(reopening ? [{ reopened: true }] : []));
    } catch (error: any) {
      console.error('[AppointmentService] Failed to sync update to Google Calendar:', error.message);
    }
  }

  console.log(`[AppointmentService] Notifying participants...`);
  const participantIds = appointment.participants
    .map(p => p.toString())
    .filter(p => p !== userId);

  await Promise.all(
    participantIds.map(participantId => {
      console.log(`[AppointmentService] Notifying participant ${participantId}...`);
      return notificationService.createNotification({
        userId: participantId,
        organizationId: appointment.organizationId,
        type: 'appointment_updated',
        title: `${appointment.entryType.charAt(0).toUpperCase() + appointment.entryType.slice(1)} Updated`,
        message: `"${appointment.title}" has been updated`,
        metadata: {
          appointmentId: appointment._id,
          title: appointment.title,
          entryType: appointment.entryType,
          updatedBy: userId
        }
      });
    })
  );

  console.log(`[AppointmentService] Sending emails...`);
  let updateBlockedReason: string | null = null;
  let customerUpdateSent = false;
  if (appointment.guestEmails.length > 0 && appointment.status !== 'cancelled' && !staffOnlyChange && options.notifyCustomer !== false) {
    const organizer = await organizerFor(appointment, userId);
    if (organizer) {
      console.log(`[AppointmentService] Sending update to ${appointment.guestEmails.length} guests...`);
      const guestResults = await Promise.allSettled(
        appointment.guestEmails.map(guest => (reopening
          ? emailBooking(appointment, organizer, guest.email)
          : emailService.sendAppointmentUpdate(appointment, organizer, guest.email)))
      );
      for (const result of guestResults) {
        if (result.status === 'rejected') updateBlockedReason = updateBlockedReason || contactBlockedEmailReason(result.reason);
      }
    }
  }

  // Send update email to customer booking
  if (appointment.customerBooking?.isCustomerBooking && appointment.customerBooking.email && !staffOnlyChange && tellCustomer) {
    const organizer = await organizerFor(appointment, userId);
    if (organizer) {
      try {
        console.log(`[AppointmentService] Sending update to customer ${appointment.customerBooking.email}...`);
        if (reopening) await emailBooking(appointment, organizer, appointment.customerBooking.email);
        else await emailService.sendAppointmentUpdate(appointment, organizer, appointment.customerBooking.email);
        customerUpdateSent = true;
        console.log(`✅ Sent customer booking update to ${appointment.customerBooking.email}`);
      } catch (error) {
        updateBlockedReason = updateBlockedReason || contactBlockedEmailReason(error);
        console.error(`❌ Failed to send customer booking update:`, error);
      }
    }
  }
  await saveCustomerEmailNotice(appointment, reopening ? 'invitation' : 'update', updateBlockedReason, customerUpdateSent);

  console.log(`[AppointmentService] Update complete.`);
  return appointment.populate('participants createdBy', 'name fullName email avatar');
};

/** When someone else saved in the same moment, the edit is read and compared again, so neither one is lost (2026-12-22). */
const updateAppointment = async (...edit: Parameters<typeof saveEdit>): ReturnType<typeof saveEdit> => {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await saveEdit(...edit);
    } catch (error) {
      if (!(error instanceof SavedMeanwhile)) throw error;
    }
  }
  throw new ApiError(409, 'Someone else is saving this appointment right now. Try again in a moment.');
};

const cancelAppointment = async (appointmentId: string, orgId: string, userId: string, options: AppointmentEditOptions = {}): Promise<IAppointment> => {
  const appointment = await Appointment.findOne({ _id: appointmentId, organizationId: orgId })
    .populate('createdBy', 'name fullName email');

  if (!appointment) {
    throw new ApiError(404, 'Appointment not found');
  }

  const staffMayCancel = Boolean(options.staffEditor) && Boolean(appointment.customerBooking?.isCustomerBooking);
  if (!options.accessChecked && bookerId(appointment) !== userId && !staffMayCancel) {
    throw new ApiError(403, 'Only the creator can cancel this appointment');
  }

  const previousStatus = appointment.status;
  // Cancelled already, maybe by someone else a moment ago: no one is told a second time (2026-12-22).
  if (previousStatus === 'cancelled') return appointment;
  const actorName = await actorNameFor(userId, options.actorName);
  appointment.status = 'cancelled';
  appointment.statusHistory = appointment.statusHistory || [];
  appointment.statusHistory.push({
    from: previousStatus,
    to: 'cancelled',
    changedAt: new Date(),
    changedBy: userId,
    actorName,
  });
  if (shouldSilencePastClose(appointment.startTime, 'cancelled')) {
    appointment.customerMessagesOff = true;
  }
  closeAppointmentReminders(appointment);
  const entry = historyEntry({ userId, name: actorName }, 'cancelled');
  if (entry) (appointment.changeHistory ??= []).push(entry);
  appointment.$where = { status: { $ne: 'cancelled' } };
  try {
    await appointment.save();
  } catch (error) {
    if (changedMeanwhile(error)) return cancelAppointment(appointmentId, orgId, userId, options);
    throw error;
  }
  appointment.$where = {};
  await recordAppointmentHistory(appointment, { userId, name: actorName }, 'cancelled', [], { saved: true });
  await stopUpcomingAppointmentAutomations(appointment._id, orgId);
  return finishCancel(appointment, orgId, userId, options);
};

/** What a cancellation does once it's saved, from the Cancel button or the Status list. */
async function finishCancel(appointment: IAppointment, orgId: string, userId: string, options: AppointmentEditOptions) {
  if (appointment.meetingRoomCode) {
    await removeAppointmentMeetRoom(appointment).catch((error: any) => {
      console.error('[AppointmentService] Suprah Meet room not removed:', error?.message);
    });
  }

  if (appointment.googleCalendarEventId) {
    try {
      const target = await resolveCalendarTarget(bookerId(appointment), orgId);
      await googleCalendarService.deleteFromGoogleCalendar(
        appointment.googleCalendarEventId,
        target
      );
    } catch (error) {
      console.error('Failed to delete from Google Calendar:', error);
    }
  }

  const participantIds = appointment.participants
    .map(p => p.toString())
    .filter(p => p !== userId);

  await Promise.all(
    participantIds.map(participantId =>
      notificationService.createNotification({
        userId: participantId,
        organizationId: appointment.organizationId,
        type: 'appointment_cancelled',
        title: `${appointment.entryType.charAt(0).toUpperCase() + appointment.entryType.slice(1)} Cancelled`,
        message: `"${appointment.title}" has been cancelled`,
        metadata: {
          appointmentId: appointment._id,
          title: appointment.title,
          entryType: appointment.entryType,
          cancelledBy: userId
        }
      })
    )
  );

  let cancellationBlockedReason: string | null = null;
  let customerCancellationSent = false;
  if (appointment.guestEmails.length > 0) {
    const organizer = await organizerFor(appointment, userId);
    if (organizer) {
      const guestResults = await Promise.allSettled(
        appointment.guestEmails.map(guest =>
          emailService.sendAppointmentCancellation(appointment, organizer, guest.email)
        )
      );
      for (const result of guestResults) {
        if (result.status === 'rejected') cancellationBlockedReason = cancellationBlockedReason || contactBlockedEmailReason(result.reason);
      }
    }
  }

  // Send cancellation email to customer booking
  const tellCustomer = options.notifyCustomer !== false
    && (customerIsTold(appointment) || (options.notifyCustomer === true && new Date(appointment.startTime).getTime() > Date.now()));
  if (appointment.customerBooking?.isCustomerBooking && appointment.customerBooking.email && tellCustomer) {
    const organizer = await organizerFor(appointment, userId);
    if (organizer) {
      try {
        await emailService.sendAppointmentCancellation(appointment, organizer, appointment.customerBooking.email);
        customerCancellationSent = true;
        console.log(`✅ Sent customer booking cancellation to ${appointment.customerBooking.email}`);
      } catch (error) {
        cancellationBlockedReason = cancellationBlockedReason || contactBlockedEmailReason(error);
        console.error(`❌ Failed to send customer booking cancellation:`, error);
      }
    }
  }
  await saveCustomerEmailNotice(appointment, 'cancellation', cancellationBlockedReason, customerCancellationSent);

  return appointment;
}

const deleteAppointment = async (appointmentId: string, orgId: string, userId: string, options: Pick<AppointmentEditOptions, 'accessChecked'> = {}) => {
  const appointment = await Appointment.findOne({ _id: appointmentId, organizationId: orgId })
    .populate('createdBy', 'name fullName email');

  if (!appointment) {
    throw new ApiError(404, 'Appointment not found');
  }

  if (!options.accessChecked && bookerId(appointment) !== userId) {
    throw new ApiError(403, 'Only the creator can delete this appointment');
  }

  const deletedBy = await actorNameFor(userId);
  await recordAppointmentHistory(appointment, { userId, name: deletedBy }, 'deleted');
  console.log(`[AppointmentService] Deleting appointment ${appointmentId}...`);
  if (appointment.googleCalendarEventId) {
    try {
      const target = await resolveCalendarTarget(bookerId(appointment), orgId);
      console.log(`[AppointmentService] Deleting from Google Calendar for ${target.type} ${target.id}...`);
      await googleCalendarService.deleteFromGoogleCalendar(
        appointment.googleCalendarEventId,
        target
      );
    } catch (error: any) {
      console.error('[AppointmentService] Failed to delete from Google Calendar:', error.message);
    }
  }

  console.log(`[AppointmentService] Sending cancellation emails...`);
  // One that was cancelled first was already told then (2026-12-22).
  const stillOn = appointment.status !== 'cancelled';
  let deletionBlockedReason: string | null = null;
  if (stillOn && appointment.guestEmails.length > 0) {
    const organizer = await organizerFor(appointment, userId);
    if (organizer) {
      console.log(`[AppointmentService] Notifying ${appointment.guestEmails.length} guests...`);
      const guestResults = await Promise.allSettled(
        appointment.guestEmails.map(guest =>
          emailService.sendAppointmentCancellation(appointment, organizer, guest.email)
        )
      );
      for (const result of guestResults) {
        if (result.status === 'rejected') deletionBlockedReason = deletionBlockedReason || contactBlockedEmailReason(result.reason);
      }
    }
  }

  // Send cancellation email to customer booking
  if (stillOn && appointment.customerBooking?.isCustomerBooking && appointment.customerBooking.email && customerIsTold(appointment)) {
    const organizer = await organizerFor(appointment, userId);
    if (organizer) {
      try {
        console.log(`[AppointmentService] Sending cancellation to customer ${appointment.customerBooking.email}...`);
        await emailService.sendAppointmentCancellation(appointment, organizer, appointment.customerBooking.email);
        console.log(`✅ Sent customer booking cancellation to ${appointment.customerBooking.email}`);
      } catch (error) {
        deletionBlockedReason = deletionBlockedReason || contactBlockedEmailReason(error);
        console.error(`❌ Failed to send customer booking cancellation:`, error);
      }
    }
  }
  const customerEmailNotice = await saveCustomerEmailNotice(appointment, 'cancellation', deletionBlockedReason, false, false);

  if (appointment.meetingRoomCode) {
    await removeAppointmentMeetRoom(appointment).catch((error: any) => {
      console.error('[AppointmentService] Suprah Meet room not removed:', error?.message);
    });
  }
  console.log(`[AppointmentService] Removing from database...`);
  await Appointment.findByIdAndDelete(appointmentId);
  console.log(`[AppointmentService] Delete complete.`);
  return { customerEmailNotice };
};

const getAppointmentById = async (appointmentId: string, orgId: string, userId: string) => {
  const appointment = await Appointment.findOne({ _id: appointmentId, organizationId: orgId })
    .populate('participants createdBy', 'name email avatar')
    .populate('vehicleId')
    .populate('quoteId')
    .populate('shipmentId');

  if (!appointment) {
    throw new ApiError(404, 'Appointment not found');
  }

  const hasAccess =
    appointment.createdBy._id.toString() === userId ||
    appointment.participants.some((p: any) => p._id.toString() === userId);

  if (!hasAccess) {
    throw new ApiError(403, 'Not authorized to view this appointment');
  }

  return appointment;
};

const handleGuestResponse = async (
  appointmentId: string,
  token: string,
  status: 'accepted' | 'declined',
  googleAccessToken?: string
) => {
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'secret') as any;

    if (decoded.appointmentId !== appointmentId) {
      throw new ApiError(403, 'Invalid token for this appointment');
    }

    const appointment = await Appointment.findById(appointmentId);

    if (!appointment) {
      throw new ApiError(404, 'Appointment not found');
    }

    const guestIndex = appointment.guestEmails.findIndex(
      g => g.email === decoded.email
    );

    if (guestIndex === -1) {
      throw new ApiError(404, 'Guest not found in appointment');
    }

    appointment.guestEmails[guestIndex].status = status;
    appointment.guestEmails[guestIndex].respondedAt = new Date();

    if (status === 'accepted' && googleAccessToken) {
      try {
        const organizerId = (appointment.createdBy as any)._id?.toString() || appointment.createdBy.toString();
        const target = await resolveCalendarTarget(organizerId, appointment.organizationId.toString());
        const eventId = await googleCalendarService.syncAppointmentToGoogleCalendar(
          appointment,
          target
        );
        if (eventId) {
          appointment.guestEmails[guestIndex].googleCalendarEventId = eventId;
        }
      } catch (error) {
        console.error('Failed to create Google Calendar event:', error);
      }
    }

    await appointment.save();

    const organizerId = (appointment.createdBy as any)._id?.toString() || appointment.createdBy.toString();
    await notificationService.createNotification({
      userId: organizerId,
      organizationId: appointment.organizationId.toString(),
      type: 'guest_response',
      title: 'Guest Response',
      message: `${decoded.email} has ${status} your invitation to "${appointment.title}"`,
      metadata: {
        appointmentId: appointment._id,
        guestEmail: decoded.email,
        status
      }
    });

    return appointment;
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) {
      throw new ApiError(403, 'Invalid or expired token');
    }
    throw error;
  }
};

const removeDuplicateAppointments = async (): Promise<number> => {
  try {
    const duplicates = await Appointment.aggregate([
      {
        $match: {
          googleCalendarEventId: { $exists: true, $ne: null }
        }
      },
      {
        $group: {
          _id: '$googleCalendarEventId',
          count: { $sum: 1 },
          ids: { $push: '$_id' },
          dates: { $push: '$createdAt' }
        }
      },
      {
        $match: {
          count: { $gt: 1 }
        }
      }
    ]);

    let removedCount = 0;

    for (const duplicate of duplicates) {
      const sortedIds = duplicate.ids
        .map((id: any, index: number) => ({
          id,
          date: duplicate.dates[index]
        }))
        .sort((a: any, b: any) => a.date - b.date);

      for (let i = 1; i < sortedIds.length; i++) {
        await Appointment.findByIdAndDelete(sortedIds[i].id);
        removedCount++;
      }
    }

    console.log(`Removed ${removedCount} duplicate appointments`);
    return removedCount;
  } catch (error) {
    console.error('Failed to remove duplicate appointments:', error);
    return 0;
  }
};

export default {
  createAppointment,
  getUserAppointments,
  getCustomerBookings,
  getAppointmentById,
  updateAppointment,
  cancelAppointment,
  deleteAppointment,
  handleGuestResponse,
  removeDuplicateAppointments,
  checkUserAvailability
};
