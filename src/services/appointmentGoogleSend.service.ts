/**
 * Appointments page → "Send my appointments to Google Calendar" (2026-12-28).
 *
 * Suprah adds an appointment to the booker's Google Calendar when it's booked
 * or edited, and only if they were connected at that moment. This sends the
 * rest: the signed-in person's own appointments from 3 months back on (Utah
 * time), all but cancelled ones, that aren't in Google yet, a few at a time:
 * the coming ones first, soonest first, then earlier days, newest first
 * (2026-12-29: earlier days too, the same 3 months the pull reads back). Only
 * appointments they booked themselves: Google's pull matches its events to
 * Suprah by the booker, so anything else would come back as a copy.
 *
 * It sends through the same code as booking (googleCalendar.service) and
 * never adds guests, so nobody gets an invitation. While it sends it holds the
 * same calendar lock the pull from Google uses, so a pull can't copy a
 * just-sent appointment back in as a new event.
 *
 * Connecting Google Calendar sends them all by itself (2026-12-29), a round at
 * a time in the background; the button is for anything left over.
 */
import { randomUUID } from 'crypto';
import Appointment from '../models/Appointment.model';
import CrmUser from '../models/CrmUser.model';
import googleCalendarService from './googleCalendar.service';
import { getCompanyDayRange, getCompanyToday } from '../utils/companyTimezone';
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

/** Every status but cancelled (2026-12-29): an earlier day's visit goes whether it was marked or not. */
const SENT_STATUSES = ['scheduled', 'confirmed', 'completed', 'no-show'];
/** How far back earlier days go: the same 3 months the pull from Google reads back. */
export const MONTHS_BACK = 3;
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

/** The same day `months` calendar months earlier, or that month's last day when it's shorter (May 31 → Feb 28). */
export function monthsBefore(dateStr: string, months: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, lastDay));
  return first.toISOString().slice(0, 10);
}

/** Where sending starts: the start of that Utah day, 3 months before today. */
export function sendFrom(now: Date): Date {
  return getCompanyDayRange(monthsBefore(getCompanyToday(now).todayStr, MONTHS_BACK)).start;
}

/** The person's own appointments from 3 months back on, all but cancelled ones, Google copy or not. */
function myAppointmentsToSend(crmUserId: string, orgId: string, now: Date) {
  return {
    organizationId: orgId,
    createdBy: crmUserId,
    // An entry saved without a kind shows as an appointment on the page too.
    entryType: { $in: ['appointment', null] },
    status: { $in: SENT_STATUSES },
    startTime: { $gte: sendFrom(now) },
  };
}

/** The person's own appointments from 3 months back on, all but cancelled ones, that Google doesn't have yet. */
export function unsentFilter(crmUserId: string, orgId: string, now: Date) {
  return {
    ...myAppointmentsToSend(crmUserId, orgId, now),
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
    // The coming ones first, soonest first; then earlier days, newest first.
    const today = getCompanyToday(now).start;
    const coming = await Appointment.find({ ...settled, startTime: { $gte: today } })
      .select(SENT_FIELDS).sort({ startTime: 1, _id: 1 }).limit(SEND_LIMIT);
    const earlier = coming.length < SEND_LIMIT
      ? await Appointment.find({ ...settled, startTime: { $gte: sendFrom(now), $lt: today } })
        .select(SENT_FIELDS).sort({ startTime: -1, _id: -1 }).limit(SEND_LIMIT - coming.length)
      : [];
    const picked = [...coming, ...earlier];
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
      } else if (await Appointment.exists({ ...unsentFilter(crmUserId, orgId, new Date()), _id: appointment._id })) {
        // Google didn't take it. One cancelled or sent by someone else meanwhile isn't a failure.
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

// ─── Right after connecting Google Calendar (2026-12-29) ─────────────────────

/** Rounds of SEND_LIMIT: 500 appointments at most for one connection. */
export const AUTO_ROUNDS = 20;
/** Rest between rounds, so the server and Google get room. */
export const AUTO_PAUSE_MS = 3_000;
/** People being sent for at the same time on one server; the rest wait their turn. */
export const AUTO_AT_ONCE = 2;
/** The calendar's pull is still running: wait and try again this many times. */
export const AUTO_BUSY_TRIES = 3;
export const AUTO_BUSY_WAIT_MS = 30_000;

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });

/** True when the calendar was connected to another Google account before. */
export function switchedGoogleAccount(before?: string | null, now?: string | null): boolean {
  const was = String(before || '').trim().toLowerCase();
  const is = String(now || '').trim().toLowerCase();
  return Boolean(was && is && was !== is);
}

/**
 * The person connected a different Google account: their appointments from
 * 3 months back on (all but cancelled) no longer point at the old account's copies, so the new
 * account gets them. The copies in the old account stay there. Nothing about
 * the appointments themselves changes, so they don't count as just changed.
 */
export async function forgetOtherAccountCopies(crmUserId: string, orgId: string, now: Date = new Date()): Promise<number> {
  const result = await Appointment.updateMany({
    ...myAppointmentsToSend(crmUserId, orgId, now),
    googleCalendarEventId: { $nin: [null, ''] },
  }, { $unset: { googleCalendarEventId: '' }, $set: { syncedWithGoogleCalendar: false } }, { timestamps: false });
  return result.modifiedCount ?? 0;
}

const autoQueued = new Set<string>();
const autoWaiting: Array<() => void> = [];
let autoRunning = 0;

async function takeTurn(): Promise<void> {
  if (autoRunning < AUTO_AT_ONCE) { autoRunning += 1; return; }
  await new Promise<void>((resolve) => autoWaiting.push(resolve));
}

function giveTurnBack(): void {
  const next = autoWaiting.shift();
  if (next) next(); // its turn is handed straight over
  else autoRunning -= 1;
}

const isBusy = (error: unknown) => error instanceof ApiError && error.message === SYNC_RUNNING_MESSAGE;

/**
 * Runs in the background after someone connects Google Calendar and the first
 * pull from Google has finished. Sends all their appointments from 3 months
 * back on (all but cancelled) that Google doesn't have yet: one at a time, a round of SEND_LIMIT, a
 * rest, the next round, until none are left, Google refuses, or AUTO_ROUNDS.
 * It holds their calendar lock each round, never runs twice for one person,
 * and never throws.
 */
export async function sendAppointmentsAfterConnect(crmUserId: string, previousAddress?: string | null): Promise<void> {
  if (!crmUserId || autoQueued.has(crmUserId)) return;
  autoQueued.add(crmUserId);
  await takeTurn();
  try {
    if (isLocalUiAcceptanceMode()) return;
    const me = await CrmUser.findById(crmUserId)
      .select('organizationId googleCalendar.calendarConnected googleCalendar.gmailAddress').lean();
    if (!me?.organizationId || !me.googleCalendar?.calendarConnected) return;
    const orgId = String(me.organizationId);
    if (switchedGoogleAccount(previousAddress, me.googleCalendar.gmailAddress)) {
      const moved = await forgetOtherAccountCopies(crmUserId, orgId);
      logger.info({ crmUserId, moved }, '[AppointmentsToGoogle] New Google account');
    }
    let busy = 0;
    for (let round = 0; round < AUTO_ROUNDS;) {
      let result: SendToGoogleResult;
      try {
        result = await sendMyAppointmentsToGoogle(crmUserId, orgId);
      } catch (error) {
        if (!isBusy(error) || busy >= AUTO_BUSY_TRIES) throw error;
        busy += 1;
        await pause(AUTO_BUSY_WAIT_MS);
        continue;
      }
      round += 1;
      if (result.failed || !result.sent || !result.left) break;
      await pause(AUTO_PAUSE_MS);
    }
  } catch (error) {
    logger.warn({ crmUserId, reason: (error as Error)?.message }, '[AppointmentsToGoogle] Sending after connecting stopped');
  } finally {
    autoQueued.delete(crmUserId);
    giveTurnBack();
  }
}
