/**
 * Appointments page → "Send my appointments to Google Calendar" (2026-12-28).
 *
 * Suprah adds an appointment to the booker's Google Calendar when it's booked
 * or edited, and only if they were connected at that moment. This sends the
 * rest: the signed-in person's own open appointments from today on (Utah
 * time) that aren't in Google yet, earliest first, a few at a time. Only
 * appointments they booked themselves: Google's pull matches its events to
 * Suprah by the booker, so anything else would come back as a copy.
 *
 * It sends through the same code as booking (googleCalendar.service,
 * unchanged) and never adds guests, so nobody gets an invitation. While it
 * sends it holds the same calendar lock the pull from Google uses, so a pull
 * can't copy a just-sent appointment back in as a new event.
 */
import { randomUUID } from 'crypto';
import Appointment from '../models/Appointment.model';
import CrmUser from '../models/CrmUser.model';
import googleCalendarService from './googleCalendar.service';
import { getCompanyToday } from '../utils/companyTimezone';
import { isLocalUiAcceptanceMode } from '../utils/aiOutboundSafety';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';

/** At most this many per press, so one press stays quick. */
export const SEND_LIMIT = 25;
/** Booked or changed this recently: its own sending may still be running. */
export const SETTLE_MS = 2 * 60_000;
/** Stop starting new ones after this long, well inside the page's wait; the rest wait for the next press. */
export const TIME_BUDGET_MS = 20_000;
/** The lock frees itself after this long, even if the server stops mid-send. */
export const LOCK_MS = 3 * 60_000;
/** Google refusing this many in a row means the connection needs fixing. */
export const STOP_AFTER_FAILURES = 3;

const OPEN_STATUSES = ['scheduled', 'confirmed'];
const SENT_FIELDS = 'title description startTime endTime location entryType type meetingLink googleCalendarEventId';

export const NOT_CONNECTED_MESSAGE = 'Connect your Google Calendar first, then send your appointments.';
export const SYNC_RUNNING_MESSAGE = 'Your calendar is syncing with Google right now. Try again in a minute.';
export const LOCAL_TEST_MESSAGE = 'Sending to Google Calendar is turned off in local test mode.';

export interface SendToGoogleResult {
  /** Added to Google Calendar on this press. */
  sent: number;
  /** Google didn't take these this time; the next press tries again. */
  failed: number;
  /** Still to send after this press (the ones that failed included). */
  left: number;
  /** Booked or changed in the last couple of minutes; they can be sent shortly. */
  waiting: number;
}

/** The person's own open appointments from today on that Google doesn't have yet. */
export function unsentFilter(crmUserId: string, orgId: string, now: Date) {
  return {
    organizationId: orgId,
    createdBy: crmUserId,
    // An entry saved without a kind shows as an appointment on the page too.
    entryType: { $in: ['appointment', null] },
    status: { $in: OPEN_STATUSES },
    startTime: { $gte: getCompanyToday(now).start },
    $or: [{ googleCalendarEventId: null }, { googleCalendarEventId: '' }],
  };
}

const settledBy = (now: Date) => new Date(now.getTime() - SETTLE_MS);

async function claimCalendar(crmUserId: string): Promise<string | null> {
  const token = randomUUID();
  const claimed = await CrmUser.findOneAndUpdate({
    _id: crmUserId,
    'googleCalendar.calendarConnected': true,
    $or: [{ 'googleCalendar.syncClaimUntil': null }, { 'googleCalendar.syncClaimUntil': { $lte: new Date() } }],
  }, {
    $set: { 'googleCalendar.syncClaimToken': token, 'googleCalendar.syncClaimUntil': new Date(Date.now() + LOCK_MS) },
  }, { new: true }).select('_id').lean();
  return claimed ? token : null;
}

async function releaseCalendar(crmUserId: string, token: string): Promise<void> {
  // Only this press's own lock: one that ran out and was taken by a pull stays.
  await CrmUser.updateOne(
    { _id: crmUserId, 'googleCalendar.syncClaimToken': token },
    { $unset: { 'googleCalendar.syncClaimToken': '', 'googleCalendar.syncClaimUntil': '' } },
  ).catch((error) => logger.warn({ error, crmUserId }, '[AppointmentsToGoogle] Lock release failed'));
}

/**
 * Someone cancelled, deleted or re-sent one of these while it was being sent:
 * the copy this press added is taken out of Google again, so Google never
 * keeps an extra or a cancelled appointment.
 */
async function removeExtraCopies(sent: Map<string, string>, target: { type: 'crmUser'; id: string }): Promise<void> {
  if (!sent.size) return;
  const rows = await Appointment.find({ _id: { $in: [...sent.keys()] } }).select('status googleCalendarEventId').lean();
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  for (const [appointmentId, eventId] of sent) {
    const row = byId.get(appointmentId);
    if (row && row.status !== 'cancelled' && row.googleCalendarEventId === eventId) continue;
    await googleCalendarService.deleteFromGoogleCalendar(eventId, target);
  }
}

export async function sendMyAppointmentsToGoogle(crmUserId: string, orgId: string, now: Date = new Date()): Promise<SendToGoogleResult> {
  if (isLocalUiAcceptanceMode()) throw new ApiError(409, LOCAL_TEST_MESSAGE);
  const me = await CrmUser.findOne({ _id: crmUserId, organizationId: orgId }).select('googleCalendar.calendarConnected').lean();
  if (!me?.googleCalendar?.calendarConnected) throw new ApiError(409, NOT_CONNECTED_MESSAGE);
  const token = await claimCalendar(crmUserId);
  if (!token) throw new ApiError(409, SYNC_RUNNING_MESSAGE);

  const target = { type: 'crmUser' as const, id: crmUserId };
  const unsent = unsentFilter(crmUserId, orgId, now);
  const settled = { ...unsent, createdAt: { $lte: settledBy(now) }, updatedAt: { $lte: settledBy(now) } };
  const sentIds = new Map<string, string>();
  let failed = 0;
  let failedInARow = 0;
  try {
    const picked = await Appointment.find(settled).select(SENT_FIELDS).sort({ startTime: 1, _id: 1 }).limit(SEND_LIMIT);
    const startedAt = Date.now();
    for (const appointment of picked) {
      if (Date.now() - startedAt > TIME_BUDGET_MS || failedInARow >= STOP_AFTER_FAILURES) break;
      // Checked again right before sending: a teammate may have just changed it.
      const stillUnsent = await Appointment.exists({ ...unsentFilter(crmUserId, orgId, new Date()), _id: appointment._id,
        updatedAt: { $lte: settledBy(new Date()) } });
      if (!stillUnsent) continue;
      const eventId = await googleCalendarService.syncAppointmentToGoogleCalendar(appointment, target);
      if (eventId) {
        sentIds.set(String(appointment._id), eventId);
        failedInARow = 0;
      } else {
        failed += 1;
        failedInARow += 1;
      }
    }
    await removeExtraCopies(sentIds, target);
    const [left, waiting] = await Promise.all([
      Appointment.countDocuments(unsentFilter(crmUserId, orgId, new Date())),
      Appointment.countDocuments({ ...unsentFilter(crmUserId, orgId, new Date()),
        $and: [{ $or: [{ createdAt: { $gt: settledBy(new Date()) } }, { updatedAt: { $gt: settledBy(new Date()) } }] }] }),
    ]);
    const result = { sent: sentIds.size, failed, left: Math.max(0, left - waiting), waiting };
    logger.info({ crmUserId, ...result }, '[AppointmentsToGoogle] Sent');
    return result;
  } finally {
    await releaseCalendar(crmUserId, token);
  }
}
