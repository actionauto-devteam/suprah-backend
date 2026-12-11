import { randomInt } from 'crypto';
import mongoose from 'mongoose';
import Appointment from '../models/Appointment.model';
import Meeting from '../models/Meeting.model';
import CrmUser from '../models/CrmUser.model';
import { ApiError } from '../utils/ApiError';
import { orgIdVariants } from '../utils/crmStaff';
import logger from '../utils/logger';
import { feedbackPageBase } from './customerFeedback.service';

/**
 * Where a customer appointment happens (2026-12-11). Staff pick one of the
 * dealership's stores, a Suprah Meet room, or type an address:
 * - A store's address always comes from Online booking, never from the
 *   browser, so the customer's email and texts show the real address.
 * - A Suprah Meet room is made when the appointment is saved. It is private:
 *   the customer opens the link, types their name and waits until the
 *   salesperson lets them in. Moving the appointment moves the room, and
 *   cancelling or deleting it removes the room (a live or ended call stays).
 */

export interface AppointmentStoreOption {
  code: string;
  name: string;
  address: string;
}

export interface AppointmentRoom {
  code: string;
  url: string;
}

/** The location text saved on the appointment for a Suprah Meet room. */
export const MEET_ROOM_LOCATION = 'Suprah Meet video call';

/** Fields only the server sets; the browser may only name a store or ask for a room. */
export const SERVER_OWNED_PLACE_FIELDS = ['storeCode', 'meetingRoomCode', 'generateMeetingRoom', 'locationTyped'] as const;

const ROOM_SOURCE_PREFIX = 'appointment:';
const roomSource = (appointmentId: unknown) => `${ROOM_SOURCE_PREFIX}${String(appointmentId)}`;

/** The dealership's active stores with the address saved in Online booking ('' when none is saved yet). */
export async function appointmentStoreOptions(organizationId: string): Promise<AppointmentStoreOption[]> {
  // Loaded when needed: Online booking itself books through the appointment service.
  const { bookingSettingsView } = await import('./onlineBooking.service');
  const view = await bookingSettingsView(organizationId);
  return view.stores.map((store) => ({ code: store.code, name: store.name, address: store.address || '' }));
}

export function storeLocationText(store: Pick<AppointmentStoreOption, 'name' | 'address'>): string {
  return [store.name, store.address].map((part) => String(part || '').trim()).filter(Boolean).join(', ').slice(0, 300);
}

/** Checks a store the browser picked and returns what to save. */
export async function resolveAppointmentStore(organizationId: string, rawCode: unknown): Promise<{ storeCode: string; location: string }> {
  const code = typeof rawCode === 'string' ? rawCode.trim().toLowerCase() : '';
  if (!code || code.length > 64) throw new ApiError(400, 'Pick a store for this appointment.');
  const store = (await appointmentStoreOptions(organizationId)).find((option) => option.code.toLowerCase() === code);
  if (!store) throw new ApiError(400, "That store isn't available anymore. Pick another location.");
  return { storeCode: store.code, location: storeLocationText(store) };
}

/** Takes the place fields out of a create or update request. */
export function takePlaceRequest<T extends Record<string, any>>(data: T): {
  rest: T;
  storeCode: unknown;
  wantsRoom: boolean;
  /** "Other address" was picked: the customer's texts send the typed address as is. */
  typedAddress: boolean;
} {
  const { storeCode, generateMeetingRoom, locationTyped, meetingRoomCode: _ignored, ...rest } = (data || {}) as Record<string, any>;
  return { rest: rest as T, storeCode, wantsRoom: generateMeetingRoom === true, typedAddress: locationTyped === true };
}

export function meetGuestUrl(code: string): string | null {
  const base = feedbackPageBase();
  return base ? `${base}/meet/${encodeURIComponent(code)}` : null;
}

/** The team member who lets the customer in: the salesperson, else whoever booked it. */
async function roomHostId(appointment: any): Promise<mongoose.Types.ObjectId | null> {
  const createdBy = appointment.createdBy?._id ?? appointment.createdBy;
  const candidates = [
    appointment.salesperson?.crmUserId,
    appointment.createdByModel === 'CrmUser' ? createdBy : null,
  ];
  for (const id of candidates) {
    if (!id || !mongoose.isValidObjectId(String(id))) continue;
    const found: any = await CrmUser.findOne({
      _id: id,
      organizationId: { $in: orgIdVariants(String(appointment.organizationId)) },
      isActive: { $ne: false },
    }).select('_id').lean();
    if (found) return found._id;
  }
  return null;
}

/**
 * Makes or updates the appointment's private Suprah Meet room and returns its
 * guest link. A room is made only when `create` is set or the appointment
 * already had one (so a cancelled-then-restored appointment gets a room back).
 * Returns null when the appointment has no room or was cancelled.
 */
export async function syncAppointmentMeetRoom(appointment: any, options: { create?: boolean } = {}): Promise<AppointmentRoom | null> {
  const scope = { organizationId: appointment.organizationId, calendarSourceId: roomSource(appointment._id) };
  if (appointment.status === 'cancelled') {
    await removeAppointmentMeetRoom(appointment);
    return null;
  }
  const wantsRoom = Boolean(options.create || appointment.meetingRoomCode);
  if (!wantsRoom) return null;

  const startTime = new Date(appointment.startTime);
  const title = String(appointment.title || '').trim().slice(0, 120) || 'Appointment';
  let room: any = await Meeting.findOne({ ...scope, status: { $ne: 'ended' } }).sort({ createdAt: -1 });

  if (room && room.status === 'scheduled') {
    const host = (await roomHostId(appointment)) || room.hostCrmUserId;
    const rescheduled = room.scheduledAt?.getTime() !== startTime.getTime();
    room = await Meeting.findOneAndUpdate({ _id: room._id, status: 'scheduled' }, {
      $set: {
        title,
        scheduledAt: startTime,
        hostCrmUserId: host,
        invitees: [host],
        ...(rescheduled ? { reminderSentAt: null, reminderClaimToken: null, reminderClaimUntil: null } : {}),
      },
    }, { new: true }) ?? room;
  }

  if (!room) {
    if (!feedbackPageBase()) throw new ApiError(500, 'Suprah Meet links need the website address set on the server.');
    if (startTime.getTime() < Date.now() - 60_000) return null;
    const host = await roomHostId(appointment);
    if (!host) {
      throw new ApiError(400, 'A Suprah Meet room needs a team member to let the customer in. Choose who will meet this customer.');
    }
    for (let attempt = 0; attempt < 5 && !room; attempt++) {
      try {
        room = await Meeting.create({
          ...scope,
          code: `MEET-${randomInt(10_000_000, 100_000_000)}`,
          title,
          hostCrmUserId: host,
          scheduledAt: startTime,
          status: 'scheduled',
          visibility: 'private',
          invitees: [host],
          inviteAll: false,
          invitationNotificationPending: false,
        });
      } catch (error: any) {
        if (error?.code !== 11000 || attempt === 4) throw error;
      }
    }
  }

  const url = room ? meetGuestUrl(room.code) : null;
  return room && url ? { code: room.code, url } : null;
}

/** Removes the appointment's upcoming room. A call in progress and saved recordings stay. */
export async function removeAppointmentMeetRoom(appointment: any): Promise<void> {
  await Meeting.deleteMany({
    organizationId: appointment.organizationId,
    calendarSourceId: roomSource(appointment._id),
    status: 'scheduled',
  });
}

/**
 * After an edit, keeps the room in step and saves a new link if the room had
 * to be made again. Never throws: the appointment change itself already saved.
 */
export async function refreshAppointmentMeetRoom(appointment: any): Promise<void> {
  if (!appointment?.meetingRoomCode) return;
  try {
    const room = await syncAppointmentMeetRoom(appointment);
    if (room && room.code !== appointment.meetingRoomCode) {
      appointment.meetingRoomCode = room.code;
      appointment.meetingLink = room.url;
      await Appointment.updateOne(
        { _id: appointment._id },
        { $set: { meetingRoomCode: room.code, meetingLink: room.url } },
        { timestamps: false },
      );
    }
  } catch (error) {
    logger.error({ error, appointmentId: String(appointment._id) }, '[AppointmentPlace] Suprah Meet room not updated');
  }
}
