import { Request, Response } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import Meeting, { IMeeting } from '../models/Meeting.model';
import CrmUser from '../models/CrmUser.model';
import {
  createChimeMeeting, getChimeMeeting, createChimeAttendee, deleteChimeMeeting, deleteChimeAttendee, setChimeAttendeeMuted,
  startRecordingPipelines, stopRecordingPipelines, findConcatenatedVideoKey, presignGet,
  startMeetingCaptions,
} from '../services/suprahMeetAws.service';
import {
  startTranscription, getTranscriptionStatus, readTranscriptText, generateSummary,
} from '../services/suprahMeetAI.service';
import { mailConfigured, sendRecordingEmail } from '../services/suprahMeetMail.service';
import { MEET_REMINDER_WINDOW_MS, notifyMeetingCreated, notifyMeetingLive } from '../services/suprahMeetNotification.service';
import {
  clearParticipantSessions, hasParticipantSession, hasScheduledMeetingOpened, isHostPresent, meetingEndedMessage,
  leaveParticipantSession, meetingTimerSnapshot, participantKey, reconcileMeetingTimer,
  touchParticipantSession,
} from '../services/suprahMeetPresence.service';
import logger from '../utils/logger';
import config from '../config';
import Joi from 'joi';
import { recoverCalendarMeetings } from '../services/calendarMeetSync.service';
import { persistMeetingJoin } from '../services/suprahMeetJoin.service';
import { claimHostMeetingEnd, closeAbandonedMeeting, openScheduledMeeting, reconcilePersistedPresence } from '../services/suprahMeetLifecycle.service';
import { GUEST_SECRET, GuestPass, signGuest, verifyGuest } from '../services/suprahMeetGuestPass.service';
import {
  assertAttemptAllowed, clearFailures, dealDeskUrls, isQueueEntryLive, notifyHostCustomerQueued, recordFailure, verifyRoomPassword,
} from '../services/suprahMeetDealDesk.service';
import { MEET_EVENTS, roomSync, wantsEchoReduction } from '../services/suprahMeetExperience.service';
import { emitMeet } from '../services/suprahMeetRealtime.service';
import { dealLinkPassMatches } from '../services/suprahMeetDealLink.policy';
import { publicDealView, teamDealView } from '../services/suprahMeetDealContext';

const isDealDesk = (m: any) => m?.roomType === 'dealdesk';

const COMPANY_TZ = 'America/Denver'; // Mountain time — MDT/MST with automatic DST
const MAX_SERIES_SESSIONS = 30;

const makeCode = () => `MEET-${crypto.randomInt(1000, 10000)}`;
// Simultaneous first attendees must receive the same AWS room, including guests.
const chimeRequestToken = (meeting: IMeeting) => crypto.createHash('sha256')
  .update(`${meeting._id}:${meeting.chimeMeetingId ?? 'initial'}`).digest('hex');

/** Log the real AWS error server-side, then throw a descriptive ApiError. */
function wrapAws<T>(p: Promise<T>, what: string): Promise<T> {
  return p.catch((err: any) => {
    console.error(`[SuprahMeet] ${what} — AWS error:`, {
      name: err?.name,
      message: err?.message,
      httpStatus: err?.$metadata?.httpStatusCode,
    });
    const detail = err?.message || err?.name || 'unknown AWS error';
    throw new ApiError(502, `${what} failed on AWS: ${detail}`);
  });
}

/**
 * Same logging, but returns a payload we send DIRECTLY with res.json(),
 * bypassing the global error middleware (which serializes some errors
 * as {} and hides the reason from the client).
 */
function awsFailurePayload(err: any, what: string) {
  console.error(`[SuprahMeet] ${what} — AWS error:`, {
    name: err?.name,
    message: err?.message,
    httpStatus: err?.$metadata?.httpStatusCode,
  });
  const detail = err?.message || err?.name || 'unknown AWS error';
  return {
    statusCode: 502,
    success: false,
    message: `${what} failed on AWS: ${detail}`,
    data: null,
  };
}

function requireCrmUser(req: Request) {
  const user = req.crmUser;
  if (!user) throw new ApiError(401, 'Not authenticated');
  if (!user.organizationId) {
    throw new ApiError(403, 'Your account is not linked to any organization. Contact your administrator.');
  }
  return user;
}

async function findOrgMeeting(req: Request): Promise<{ user: any; meeting: IMeeting }> {
  const user = requireCrmUser(req);
  const code = String(req.params.code || '').trim().toUpperCase();
  const meeting = await Meeting.findOne({ organizationId: user.organizationId, code });
  if (!meeting) throw new ApiError(404, 'Meeting not found. Check the code and try again.');
  return { user, meeting };
}

function canControl(user: any, meeting: IMeeting): boolean {
  return (
    meeting.hostCrmUserId.toString() === user._id.toString() ||
    user.role === 'admin' || user.role === 'manager'
  );
}

/** Meeting-room moderation is intentionally host-only. */
function isHost(user: any, meeting: IMeeting): boolean {
  return meeting.hostCrmUserId.toString() === user._id.toString();
}

function isRemovedParticipant(meeting: IMeeting, participantId: string): boolean {
  return ((meeting as any).removedParticipantIds ?? []).includes(participantId);
}

async function refreshPersistedPresence(found: IMeeting): Promise<IMeeting> {
  let meeting = await openScheduledMeeting(found);
  meeting = await closeAbandonedMeeting(meeting);
  if (meeting.status !== 'ended') meeting = await reconcilePersistedPresence(meeting);
  return meeting;
}

/** May this user enter the room without waiting? */
function isAllowedIn(user: any, meeting: IMeeting): boolean {
  if (isRemovedParticipant(meeting, user._id.toString())) return false;
  // Public meetings (the default) are open to everyone in the org — the
  // waiting room only guards meetings explicitly marked private.
  if ((meeting as any).visibility !== 'private') return true;
  const uid = user._id.toString();
  if (meeting.hostCrmUserId.toString() === uid) return true;
  if (user.role === 'admin' || user.role === 'manager') return true;
  if (meeting.inviteAll) return true;
  if (meeting.invitees.some((id) => id.toString() === uid)) return true;
  // Reconnect: anyone who has been in this meeting before may come back.
  if (meeting.participants.some((p) => p.crmUserId && p.crmUserId.toString() === uid)) return true;
  return ((meeting as any).waiting ?? []).some(
    (w: any) => w.crmUserId && w.crmUserId.toString() === uid && w.status === 'admitted'
  );
}

/** Minutes offset from UTC for America/Denver at a given instant (-360 MDT, -420 MST). */
function denverOffsetMinutes(at: Date): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: COMPANY_TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(at)) p[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    p.hour === '24' ? 0 : Number(p.hour), Number(p.minute), Number(p.second)
  );
  return Math.round((asUtc - at.getTime()) / 60_000);
}

/** "YYYY-MM-DDTHH:mm" interpreted as Mountain wall time (MDT/MST, DST-aware) → UTC Date. */
function mdtWallToUtc(wall: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(wall)) {
    throw new ApiError(400, 'Scheduled times must be "YYYY-MM-DDTHH:mm" (Mountain time).');
  }
  // Treat the wall string as UTC first, then correct by Denver's real offset at
  // that instant; the second pass settles wall times near a DST switchover.
  let utc = new Date(Date.parse(`${wall}:00.000Z`));
  for (let i = 0; i < 2; i++) {
    const offset = denverOffsetMinutes(utc);
    utc = new Date(Date.parse(`${wall}:00.000Z`) - offset * 60_000);
  }
  return utc;
}

/** Create one meeting document, retrying on code collisions. */
async function createOne(base: Record<string, any>): Promise<IMeeting> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await Meeting.create({ ...base, code: makeCode() });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
  }
  throw new ApiError(500, 'Could not allocate a meeting code. Please try again.');
}

/**
 * Resolve tagged people + departments to one deduped, org-scoped invitee list.
 * Departments are expanded to their members up front so visibility, alerts,
 * and reminders all keep working off `invitees` unchanged.
 */
async function resolveAudience(user: any, invitees: any, inviteDepartments: any) {
  const inviteeIds = Array.isArray(invitees)
    ? invitees.filter((id: any) => mongoose.isValidObjectId(id)).slice(0, 200)
    : [];
  const directInvitees = inviteeIds.length
    ? (await CrmUser.find({ _id: { $in: inviteeIds }, organizationId: user.organizationId })
        .select('_id').lean()).map((u) => u._id)
    : [];

  const deptKeys = Array.isArray(inviteDepartments)
    ? inviteDepartments
        .filter((d: any) => typeof d === 'string' && d.trim())
        .map((d: string) => d.trim())
        .slice(0, 50)
    : [];
  const deptMembers = deptKeys.length
    ? (await CrmUser.find({
        organizationId: user.organizationId,
        isActive: true,
        isSystem: { $ne: true },
        department: { $in: deptKeys },
      }).select('_id').lean()).map((u) => u._id)
    : [];

  const merged = new Map<string, mongoose.Types.ObjectId>();
  [...directInvitees, ...deptMembers].forEach((id) => merged.set(id.toString(), id));
  return { inviteeList: [...merged.values()], deptKeys };
}

// ── POST /api/crm/meet/meetings ─────────────────────────────────────────────
// Body: { title, invitees[], inviteAll, inviteDepartments[],
//         scheduledAt?: "YYYY-MM-DDTHH:mm",           ← single session
//         occurrences?: ["YYYY-MM-DDTHH:mm", ...] }   ← recurring series
const createMeeting = asyncHandler(async (req: Request, res: Response) => {
  const user = requireCrmUser(req);
  const { title, scheduledAt, occurrences, invitees, inviteAll, inviteDepartments, visibility } = req.body ?? {};
  // Deal Desk rooms need a password and their own lifecycle. Never let one
  // silently fall through to the `public` default below.
  if (visibility === 'dealdesk' || req.body?.roomType === 'dealdesk') {
    throw new ApiError(400, 'Create Deal Desk rooms with POST /api/crm/meet/deal-desk/rooms.');
  }

  const cleanTitle = typeof title === 'string' && title.trim()
    ? title.trim().slice(0, 120) : 'Instant meeting';

  // Collect requested wall times (0 = instant meeting).
  let walls: string[] = [];
  if (Array.isArray(occurrences) && occurrences.length > 0) {
    walls = occurrences.map((w: any) => String(w)).slice(0, MAX_SERIES_SESSIONS);
  } else if (scheduledAt) {
    walls = [String(scheduledAt)];
  }
  const scheduledDates = walls
    .map(mdtWallToUtc)
    .filter((d) => d.getTime() >= Date.now() - 60_000)
    .sort((a, b) => a.getTime() - b.getTime());
  if (walls.length > 0 && scheduledDates.length === 0) {
    throw new ApiError(400, 'All the selected times are in the past (MDT). Pick future times.');
  }

  const { inviteeList, deptKeys } = await resolveAudience(user, invitees, inviteDepartments);
  if (scheduledDates.length > 0 && !Boolean(inviteAll) && inviteeList.length === 0) {
    throw new ApiError(400, 'Choose at least one person, department, or All CRM users so the scheduled meeting can be seen and notified.');
  }

  const base = {
    organizationId: user.organizationId,
    title: cleanTitle,
    hostCrmUserId: user._id,
    invitees: inviteeList,
    inviteAll: Boolean(inviteAll),
    inviteDepartments: deptKeys,
    invitationNotificationPending: true,
    // Public (default): anyone in the org with the code joins right away.
    // Private: join-by-code users go through the waiting room.
    visibility: visibility === 'private' ? 'private' : 'public',
    participants: [],
  };

  // Instant meeting
  if (scheduledDates.length === 0) {
    // It is a room reservation until its host joins; never start a timer at
    // creation just because someone pressed "New meeting".
    const meeting = await createOne({ ...base, status: 'scheduled' });
    void notifyMeetingCreated(meeting).catch((error) => {
      logger.error({ error, meetingId: meeting._id }, '[SuprahMeet] Invitation delivery pending retry');
    });
    return res.status(201).json(new ApiResponse(201, serializeMeeting(meeting), 'Meeting created'));
  }

  // Scheduled — one document per session; >1 sessions share a seriesId.
  // Each session gets its own code, recording, AI summary, and reminder.
  const seriesId = scheduledDates.length > 1 ? crypto.randomUUID() : null;
  const created: IMeeting[] = [];
  for (const when of scheduledDates) {
    const meeting = await createOne({
      ...base, status: 'scheduled', scheduledAt: when, seriesId: seriesId ?? undefined,
    });
    created.push(meeting);
  }

  // Delivery can involve many browser/PWA endpoints. Keep scheduling fast;
  // the durable pending flag and scheduler retry anything this first pass misses.
  void (async () => {
    for (const meeting of created) {
      await notifyMeetingCreated(meeting).catch((error) => {
        logger.error({ error, meetingId: meeting._id }, '[SuprahMeet] Invitation delivery pending retry');
      });
    }
  })();

  res.status(201).json(new ApiResponse(201, {
    ...serializeMeeting(created[0]),
    seriesCount: created.length,
    meetings: created.map(serializeMeeting),
  }, created.length > 1 ? `Series scheduled — ${created.length} sessions` : 'Meeting scheduled'));
});

// ── DELETE /api/crm/meet/meetings/:code (?series=1 removes the whole series) ─
const deleteMeeting = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (meeting.calendarSourceId) throw new ApiError(409, 'Cancel this meeting in its calendar so the schedule and room stay synchronized.');
  if (!isHost(user, meeting)) {
    throw new ApiError(403, 'Only the meeting host can delete this meeting.');
  }
  if (meeting.status === 'live') {
    throw new ApiError(400, 'This meeting is live — end it instead of deleting it.');
  }
  if (meeting.status === 'ended') {
    throw new ApiError(400, 'Ended meetings are kept for their recordings and summaries.');
  }

  const wholeSeries = String(req.query.series || '') === '1' && meeting.seriesId;
  const result = wholeSeries
    ? await Meeting.deleteMany({
        organizationId: user.organizationId,
        seriesId: meeting.seriesId, hostCrmUserId: user._id,
        status: 'scheduled', // never touch sessions that already ran
      })
    : await Meeting.deleteOne({ _id: meeting._id, organizationId: user.organizationId, hostCrmUserId: user._id, status: 'scheduled' });

  if (result.deletedCount === 0) throw new ApiError(409, 'This meeting changed. Refresh the meeting list and try again.');
  res.json(new ApiResponse(200, { deletedCount: result.deletedCount ?? 0 },
    wholeSeries ? 'Series deleted' : 'Meeting deleted'));
});

// ── External guests ─────────────────────────────────────────────────────────
// Guests join with a shareable link (/meet/<code>) — no Suprah account. They
// get a signed "guest pass" (JWT) that scopes them to ONE meeting code. Public
// meetings admit them directly; private meetings put them in the waiting room,
// where the host admits/denies exactly like internal join-by-code users.
// GUEST_SECRET / signGuest / verifyGuest live in suprahMeetGuestPass.service
// so Deal Desk can issue the same passes.
const findMeetingByCodePublic = async (code: string, organizationId?: string) => {
  const normalized = code.trim().toUpperCase();
  if (organizationId) return Meeting.findOne({ code: normalized, organizationId });
  // Codes are unique within an organization. An unauthenticated first visit
  // must never choose an arbitrary organization's call when a code collides.
  const matches = await Meeting.find({ code: normalized }).limit(2);
  if (matches.length > 1) throw new ApiError(409, 'This code belongs to more than one meeting. Ask the host for a new meeting code.');
  return matches[0] ?? null;
};

const pubParticipants = (meeting: IMeeting) =>
  meeting.participants.map((p: any) => ({
    crmUserId: p.crmUserId ? p.crmUserId.toString() : `guest:${p.guestId}`,
    fullName: p.fullName,
    avatar: p.avatar ?? null,
    role: p.role,
    isGuest: Boolean(p.isGuest),
    joinedAt: p.joinedAt,
    leftAt: p.leftAt ?? null,
    handRaised: Boolean(p.handRaised) && !p.leftAt,
    hostMuted: Boolean(p.hostMuted) && !p.leftAt,
  }));

// POST /api/crm/meet/guest/:code/request   Body: { name, email? }   (public)
const guestRequest = asyncHandler(async (req: Request, res: Response) => {
  const requestedCode = String(req.params.code || '').trim().toUpperCase();
  let previous: GuestPass | null = null;
  try { const pass = verifyGuest(req); if (pass.code === requestedCode) previous = pass; } catch { /* first visit */ }
  let meeting: IMeeting | null = await findMeetingByCodePublic(requestedCode, previous?.organizationId);
  if (!meeting) throw new ApiError(404, 'No meeting found for that link.');
  meeting = await refreshPersistedPresence(meeting);
  if (meeting.status === 'ended') {
    return res.json(new ApiResponse(200, { ended: true, endedReason: meetingEndedMessage(meeting.endedReason) }, 'Meeting already ended'));
  }
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (name.length < 2) throw new ApiError(400, 'Please enter your name (at least 2 characters).');
  const email = String(req.body?.email || '').trim().slice(0, 120) || null;

  // Reuse the same guest identity across refreshes when the browser resends its pass.
  let guestId: string | null = previous?.organizationId === String(meeting.organizationId) ? previous.guestId : null;
  if (!guestId) guestId = 'g' + crypto.randomBytes(8).toString('hex');

  // ── Deal Desk: the room password is required even on the plain guest link.
  // A pass from the Deal Desk page (dealDesk: true) is proof it was entered;
  // otherwise the guest page may send { password } in this request.
  let dealDeskVerified = false;
  if (isDealDesk(meeting)) {
    const orgId = String(meeting.organizationId);
    dealDeskVerified = Boolean(previous?.dealDesk && previous.organizationId === orgId);
    if (!dealDeskVerified && typeof req.body?.password === 'string' && req.body.password) {
      const limiterKey = `${req.ip}:${orgId}:${meeting.code}`;
      assertAttemptAllowed(limiterKey);
      const withHash = await Meeting.findById(meeting._id).select('+dealDesk.passwordHash').lean();
      if (await verifyRoomPassword(req.body.password, withHash?.dealDesk?.passwordHash)) {
        clearFailures(limiterKey);
        dealDeskVerified = true;
      } else {
        const left = recordFailure(limiterKey);
        return res.status(403).json({
          statusCode: 403, success: false,
          message: left > 0 ? 'That room password is not correct.' : 'Too many incorrect passwords. Try again in a few minutes.',
          data: { passwordRequired: true, attemptsLeft: left, dealDeskUrl: dealDeskUrls(orgId, meeting.code).roomUrl },
        });
      }
    }
    if (!dealDeskVerified) {
      return res.status(403).json({
        statusCode: 403, success: false,
        message: 'This is a password-protected Deal Desk room. Enter the room password to join the line.',
        data: { passwordRequired: true, dealDeskUrl: dealDeskUrls(orgId, meeting.code).roomUrl },
      });
    }
    const known = ((meeting as any).waiting ?? []).some((w: any) => w.guestId === guestId);
    if (!known && !(meeting as any).dealDesk?.isOpen) {
      throw new ApiError(409, 'This Deal Desk room is not accepting new customers right now.');
    }
  }

  const guestToken = signGuest({
    code: meeting.code, guestId, name, email,
    organizationId: meeting.organizationId.toString(),
    ...(dealDeskVerified ? { dealDesk: true } : {}),
  });
  const live = meeting.status === 'live' && (isHostPresent(meeting) || hasScheduledMeetingOpened(meeting));
  const scheduledAt = meeting.scheduledAt?.toISOString() ?? null;

  if (isRemovedParticipant(meeting, `guest:${guestId}`)) {
    return res.json(new ApiResponse(200, { denied: true, guestToken }, 'Removed by the host'));
  }

  const linkGuest = dealLinkPassMatches(meeting, previous);
  if ((meeting as any).visibility !== 'private' || linkGuest) {
    const admittedToken = linkGuest
      ? signGuest({
          code: meeting.code, guestId, name, email,
          organizationId: meeting.organizationId.toString(),
          dealLink: true, dealLinkNonce: meeting.dealLinkNonce,
          ...(dealDeskVerified ? { dealDesk: true } : {}),
        })
      : guestToken;
    return res.json(new ApiResponse(200,
      { admitted: true, live, guestToken: admittedToken, title: meeting.title, scheduledAt }, 'Admitted'));
  }
  const waiting: any[] = (meeting as any).waiting ?? ((meeting as any).waiting = []);
  const entry = waiting.find((w) => w.guestId === guestId);
  if (entry?.status === 'denied') {
    return res.json(new ApiResponse(200, { denied: true, guestToken }, 'Declined by the host'));
  }
  if (entry?.status === 'admitted') {
    return res.json(new ApiResponse(200,
      { admitted: true, live, guestToken, title: meeting.title, scheduledAt }, 'Admitted'));
  }
  if (!entry || entry.status === 'left') {
    if (entry) {
      entry.status = 'waiting'; entry.requestedAt = new Date(); entry.lastSeenAt = new Date();
    } else {
      waiting.push({
        fullName: `${name} (guest)`, status: 'waiting', requestedAt: new Date(),
        isGuest: true, guestId, guestEmail: email || undefined,
        ...(isDealDesk(meeting) ? { lastSeenAt: new Date(), source: 'dealdesk' } : {}),
      });
    }
    await meeting.save();
    if (isDealDesk(meeting)) notifyHostCustomerQueued(meeting, name);
  } else if (isDealDesk(meeting)) {
    // The guest page polls this endpoint while waiting — keep the rep's queue view fresh.
    await Meeting.updateOne({ _id: meeting._id, 'waiting.guestId': guestId }, { $set: { 'waiting.$.lastSeenAt': new Date() } });
  }
  res.json(new ApiResponse(200, { waiting: true, guestToken, title: meeting.title, scheduledAt }, 'Waiting for the host'));
});

// POST /api/crm/meet/guest/:code/join   (guest pass required)
const guestJoin = asyncHandler(async (req: Request, res: Response) => {
  const g = verifyGuest(req);
  let meeting: IMeeting | null = await findMeetingByCodePublic(String(req.params.code || ''), g.organizationId);
  if (!meeting) throw new ApiError(404, 'No meeting found for that link.');
  if (g.code !== meeting.code) throw new ApiError(401, 'This guest pass is for a different meeting.');
  if (meeting.status === 'ended') throw new ApiError(410, meetingEndedMessage(meeting.endedReason));
  meeting = await refreshPersistedPresence(meeting);
  if (meeting.status === 'ended') throw new ApiError(410, meetingEndedMessage(meeting.endedReason));
  if (isRemovedParticipant(meeting, `guest:${g.guestId}`)) {
    throw new ApiError(403, 'The host removed you from this meeting.');
  }
  if (isDealDesk(meeting) && !g.dealDesk) {
    throw new ApiError(403, 'This Deal Desk room requires its password. Join the line from the Deal Desk page.');
  }
  // Guests can never START a meeting — only join one that is live.
  if (meeting.status === 'scheduled') {
    throw new ApiError(409, "This meeting hasn't started yet. It opens at its scheduled time or when the host starts it early.");
  }
  if (!isHostPresent(meeting) && !hasScheduledMeetingOpened(meeting)) {
    throw new ApiError(409, "The host has stepped away. You'll be able to join when they return.");
  }
  if ((meeting as any).visibility === 'private' && !dealLinkPassMatches(meeting, g)) {
    const entry = (((meeting as any).waiting ?? []) as any[]).find((w) => w.guestId === g.guestId);
    if (!entry || entry.status !== 'admitted') {
      throw new ApiError(403, 'The host has not admitted you to this meeting yet.');
    }
  }

  const previousChimeMeetingId = meeting.chimeMeetingId;
  let chimeMeeting = meeting.chimeMeetingId ? await getChimeMeeting(meeting.chimeMeetingId) : null;
  if (!chimeMeeting) {
    chimeMeeting = await wrapAws(
      createChimeMeeting(meeting._id.toString(), chimeRequestToken(meeting), { echoReduction: wantsEchoReduction(meeting) }),
      'Creating the meeting',
    );
    meeting.chimeMeetingId = chimeMeeting.MeetingId!;
    meeting.mediaRegion = chimeMeeting.MediaRegion;
    meeting.captionsEnabled = false;
    meeting.captionStartClaimUntil = null;
  }
  const externalUserId = `guest:${g.guestId}#${crypto.randomBytes(4).toString('hex')}`;
  const attendee = await wrapAws(
    createChimeAttendee(meeting.chimeMeetingId!, externalUserId),
    'Joining the meeting'
  );

  try {
    const joined = await persistMeetingJoin(meeting, { meetingId: meeting.chimeMeetingId!, mediaRegion: meeting.mediaRegion, previousMeetingId: previousChimeMeetingId }, current => {
      if (isRemovedParticipant(current, `guest:${g.guestId}`) || (current.visibility === 'private'
        && !dealLinkPassMatches(current, g)
        && !(current.waiting ?? []).some(entry => entry.guestId === g.guestId && entry.status === 'admitted'))) {
        throw new ApiError(403, 'The host has not admitted you to this meeting.');
      }
      if (current.status === 'scheduled' || (!isHostPresent(current) && !hasScheduledMeetingOpened(current))) {
        throw new ApiError(409, 'Wait for the host to open or return to this meeting.');
      }
      let participant = current.participants.find((p: any) => p.guestId === g.guestId);
      if (participant) {
        participant.fullName = g.name;
        (participant as any).guestEmail = g.email || (participant as any).guestEmail;
      } else {
        current.participants.push({
          fullName: g.name, role: 'participant', joinedAt: new Date(),
          isGuest: true, guestId: g.guestId, guestEmail: g.email || undefined,
        } as any);
        participant = current.participants[current.participants.length - 1];
      }
      touchParticipantSession(participant, String(attendee.AttendeeId));
    });
    meeting = joined.meeting;
  } catch (error) {
    const meetingRecordId = meeting._id;
    await deleteChimeAttendee(meeting.chimeMeetingId!, String(attendee.AttendeeId)).catch(cleanupError =>
      logger.error({ cleanupError, meetingId: meetingRecordId }, '[SuprahMeet] Uncommitted guest attendee cleanup failed'));
    throw error;
  }
  res.json(new ApiResponse(200, {
    chime: { Meeting: chimeMeeting, Attendee: attendee },
    meeting: {
      _id: meeting._id.toString(), code: meeting.code, title: meeting.title,
      status: meeting.status, startedAt: meeting.startedAt ?? null,
      timer: meetingTimerSnapshot(meeting),
      participants: pubParticipants(meeting),
      recording: { status: meeting.recording.status },
      captionsEnabled: Boolean(meeting.captionsEnabled),
      captionLanguage: meeting.captionLanguage || 'en-US',
      ...roomSync(meeting),
      deal: publicDealView(meeting),
    },
    self: { crmUserId: `guest:${g.guestId}`, fullName: g.name, canControl: false, canEndForAll: false, isGuest: true },
  }, 'Joined as guest'));
});

// POST /api/crm/meet/guest/:code/leave   (guest pass required)
const guestLeave = asyncHandler(async (req: Request, res: Response) => {
  const g = verifyGuest(req);
  if (g.code !== String(req.params.code || '').trim().toUpperCase()) throw new ApiError(401, 'This guest pass is for a different meeting.');
  const meeting = await findMeetingByCodePublic(String(req.params.code || ''), g.organizationId);
  if (!meeting) throw new ApiError(404, 'No meeting found for that link.');
  const participant = meeting.participants.find((p: any) => p.guestId === g.guestId);
  if (participant) {
    const wasRaised = Boolean((participant as any).handRaised);
    leaveParticipantSession(participant, String(req.body?.attendeeId || '').trim() || undefined);
    if (wasRaised) (participant as any).handRaised = false;
    reconcileMeetingTimer(meeting);
    await meeting.save();
    if (wasRaised) emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.hand, {
      code: meeting.code, participantId: participantKey(participant), name: participant.fullName, raised: false, at: null,
    });
  }
  res.json(new ApiResponse(200, {}, 'Left meeting'));
});

// GET /api/crm/meet/guest/:code/roster   (guest pass required)
// Lets the guest UI show real names/avatars of people who join after them.
const guestRoster = asyncHandler(async (req: Request, res: Response) => {
  const g = verifyGuest(req);
  let meeting: IMeeting | null = await findMeetingByCodePublic(String(req.params.code || ''), g.organizationId);
  if (!meeting || g.code !== meeting.code) throw new ApiError(404, 'No meeting found for that link.');
  // Don't reveal who is in a Deal Desk room to a pass that never entered its password.
  if (isDealDesk(meeting) && !g.dealDesk) throw new ApiError(403, 'This Deal Desk room requires its password.');
  meeting = await refreshPersistedPresence(meeting);
  res.json(new ApiResponse(200, {
    participants: pubParticipants(meeting),
    startedAt: meeting.startedAt ?? null,
    timer: meetingTimerSnapshot(meeting),
    status: meeting.status,
    endedReason: meeting.status === 'ended' ? meetingEndedMessage(meeting.endedReason) : null,
    ...roomSync(meeting),
    deal: publicDealView(meeting),
  }, 'Roster'));
});

const guestHeartbeat = asyncHandler(async (req: Request, res: Response) => {
  const g = verifyGuest(req);
  const meeting = await findMeetingByCodePublic(String(req.params.code || ''), g.organizationId);
  if (!meeting || g.code !== meeting.code) throw new ApiError(404, 'No meeting found for that link.');
  if (g.dealLink && !dealLinkPassMatches(meeting, g)) {
    throw new ApiError(403, 'This meeting link is no longer valid.');
  }
  if (meeting.status === 'ended') throw new ApiError(410, meetingEndedMessage(meeting.endedReason));
  const attendeeId = String(req.body?.attendeeId || '').trim();
  const participant = meeting.participants.find((person: any) => person.guestId === g.guestId);
  if (!participant || !attendeeId || !hasParticipantSession(participant, attendeeId)) {
    throw new ApiError(403, 'This meeting session is no longer active.');
  }
  touchParticipantSession(participant, attendeeId);
  reconcileMeetingTimer(meeting);
  await meeting.save();
  res.json(new ApiResponse(200, {
    participants: pubParticipants(meeting), startedAt: meeting.startedAt ?? null,
    timer: meetingTimerSnapshot(meeting),
    ...roomSync(meeting),
    deal: publicDealView(meeting),
  }, 'Presence refreshed'));
});

// ── Recording distribution (email the recording + AI summary) ───────────────
const APP_URL = (process.env.MEET_APP_URL || process.env.APP_URL || config.frontendUrl).replace(/\/$/, '');

const whenStrMT = (d?: Date | null) =>
  d ? new Intl.DateTimeFormat('en-US', {
        timeZone: COMPANY_TZ, month: 'short', day: 'numeric', year: 'numeric',
        hour: 'numeric', minute: '2-digit',
      }).format(d) + ' MT'
    : '';

/** Everyone who attended, deduped, with the best email we have for each. */
async function buildRecipients(meeting: IMeeting) {
  const internalIds = new Map<string, { name: string }>();
  const guests = new Map<string, { name: string; email: string | null }>();
  for (const p of meeting.participants as any[]) {
    if (p.crmUserId) internalIds.set(p.crmUserId.toString(), { name: p.fullName });
    else if (p.guestId) guests.set(p.guestId, { name: p.fullName, email: p.guestEmail || null });
  }
  const users = internalIds.size
    ? await CrmUser.find({ _id: { $in: [...internalIds.keys()] } }).select('fullName email').lean()
    : [];
  const byId = new Map(users.map((u: any) => [u._id.toString(), u]));
  const recipients: {
    key: string; name: string; email: string | null; kind: 'internal' | 'guest';
  }[] = [];
  for (const [id, info] of internalIds) {
    const u: any = byId.get(id);
    recipients.push({ key: id, name: u?.fullName || info.name, email: u?.email || null, kind: 'internal' });
  }
  for (const [gid, g] of guests) {
    recipients.push({ key: `guest:${gid}`, name: g.name, email: g.email, kind: 'guest' });
  }
  return recipients;
}

// GET /api/crm/meet/meetings/:code/distribution   (host / admin / manager)
const getDistribution = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!canControl(user, meeting)) {
    throw new ApiError(403, 'Only the host or an admin/manager can distribute the recording.');
  }
  const dist = (meeting as any).distribution;
  res.json(new ApiResponse(200, {
    recordingStatus: meeting.recording.status,
    hasVideo: Boolean(meeting.recording.videoKey),
    aiStatus: meeting.ai.status,
    hasSummary: Boolean(meeting.ai.summary?.overview),
    mailConfigured: mailConfigured(),
    alreadySent: dist?.sentAt
      ? { sentAt: dist.sentAt, count: (dist.recipients ?? []).filter((r: any) => r.status === 'sent').length }
      : null,
    recipients: await buildRecipients(meeting),
  }, 'Distribution state'));
});

// POST /api/crm/meet/meetings/:code/distribute
// Body: { recipients: [{ email, name, kind }], resend?: boolean }
const distributeRecording = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!canControl(user, meeting)) {
    throw new ApiError(403, 'Only the host or an admin/manager can distribute the recording.');
  }
  if (!mailConfigured()) {
    throw new ApiError(503, 'Meeting email is not configured. Ask your administrator to configure the meeting or shared SMTP sender.');
  }
  const recordingAvailable = meeting.recording.status === 'ready' && Boolean(meeting.recording.videoKey);
  if (!recordingAvailable && !meeting.ai.summary?.overview) {
    throw new ApiError(409, 'The recording or meeting summary must be ready before sending.');
  }
  if (meeting.ai.status === 'transcribing' || meeting.ai.status === 'summarizing') {
    throw new ApiError(409, 'The AI summary is still generating. Wait for it to finish before sending.');
  }
  const list: { email: string; name?: string; kind?: string }[] = Array.isArray(req.body?.recipients)
    ? req.body.recipients : [];
  const normalized = list
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      email: String(r.email || '').trim().toLowerCase(),
      name: String(r.name || '').trim().slice(0, 80),
      kind: r.kind === 'guest' ? 'guest' as const : 'internal' as const,
    }))
    .filter((r) => !Joi.string().email({ tlds: { allow: false } }).validate(r.email).error);
  const unique = [...new Map(normalized.map(r => [r.email, r])).values()];
  if (unique.length === 0) throw new ApiError(400, 'Pick at least one recipient with a valid email.');
  if (unique.length > 100) throw new ApiError(400, 'Too many recipients (max 100).');
  const claimToken = crypto.randomUUID();
  const claim = await Meeting.findOneAndUpdate({ _id: meeting._id, organizationId: user.organizationId,
    $or: [{ 'distribution.claimUntil': null }, { 'distribution.claimUntil': { $lte: new Date() } }],
  }, { $set: { 'distribution.claimToken': claimToken, 'distribution.claimUntil': new Date(Date.now() + 15 * 60_000) } }, { new: true });
  if (!claim) throw new ApiError(409, 'This report is already being sent. Check its delivery status shortly.');
  // Use history from the atomically claimed row; the earlier read can be
  // stale if another send finished while this request waited for its claim.
  const dist = claim.distribution;
  const sentBefore = new Set((dist?.recipients ?? []).filter(r => r.status === 'sent').map(r => r.email));
  const clean = req.body?.resend ? unique : unique.filter(r => !sentBefore.has(r.email));
  if (!clean.length) {
    await Meeting.updateOne({ _id: meeting._id, 'distribution.claimToken': claimToken }, {
      $set: { 'distribution.claimToken': null, 'distribution.claimUntil': null },
    });
    throw new ApiError(409, 'These recipients were already sent the report. Confirm resend to send it again.');
  }

  const durationMin = meeting.startedAt && meeting.endedAt
    ? Math.max(1, Math.round((meeting.endedAt.getTime() - meeting.startedAt.getTime()) / 60000))
    : null;

  const results: any[] = [];
  for (let offset = 0; offset < clean.length; offset += 5) {
    await Promise.all(clean.slice(offset, offset + 5).map(async (r) => {
      // Personal, expiring link — the email never contains a raw file URL.
      const token = jwt.sign(
        { rec: true, code: meeting.code, email: r.email, meetingId: String(meeting._id), organizationId: String(meeting.organizationId) },
        GUEST_SECRET, { expiresIn: '7d' }
      );
      const link = `${APP_URL}/meet/recording/${encodeURIComponent(meeting.code)}?t=${encodeURIComponent(token)}`;
      try {
        await sendRecordingEmail({
          to: r.email, recipientName: r.name || r.email,
          meetingTitle: meeting.title, code: meeting.code,
          whenStr: whenStrMT(meeting.startedAt ?? meeting.endedAt),
          durationMin, link, summary: meeting.ai.summary, recordingAvailable,
        });
        results.push({ email: r.email, name: r.name, kind: r.kind, status: 'sent' });
      } catch (err: any) {
        results.push({ email: r.email, name: r.name, kind: r.kind, status: 'failed', error: err?.message?.slice(0, 200) });
      }
    }));
  }
  const recipients = [...new Map([...(dist?.recipients ?? []), ...results].map((r: any) => [r.email, r])).values()];
  await Meeting.updateOne({ _id: meeting._id, 'distribution.claimToken': claimToken }, { $set: {
    distribution: { sentAt: results.some(r => r.status === 'sent') ? new Date() : dist?.sentAt,
      sentBy: user._id, recipients, claimUntil: null, claimToken: null },
  } });
  res.json(new ApiResponse(200, {
    sent: results.filter((r) => r.status === 'sent').length,
    failed: results.filter((r) => r.status === 'failed').length,
    results,
  }, results.some(r => r.status === 'sent') ? 'Meeting report accepted by mail server' : 'Meeting report could not be sent'));
});

// GET /api/crm/meet/guest/recording/:code?t=...   (public — token-gated)
// The email link lands here. Validates the personal token, then returns a
// SHORT-LIVED presigned video URL + the AI summary. Expired/invalid links get
// a clear error instead of the file.
const recordingAccess = asyncHandler(async (req: Request, res: Response) => {
  const raw = String(req.query.t || '');
  if (!raw) throw new ApiError(401, 'This recording link is missing its access token.');
  let payload: any;
  try {
    payload = jwt.verify(raw, GUEST_SECRET);
  } catch (err: any) {
    throw new ApiError(401, err?.name === 'TokenExpiredError'
      ? 'This recording link has expired. Ask the meeting host to resend it.'
      : 'This recording link is invalid. Ask the meeting host to resend it.');
  }
  if (!payload?.rec || !payload?.code) throw new ApiError(401, 'This recording link is invalid.');
  const code = String(req.params.code || '').trim().toUpperCase();
  let meeting: IMeeting | null;
  if (payload.meetingId && payload.organizationId) {
    meeting = await Meeting.findOne({ _id: payload.meetingId, organizationId: payload.organizationId, code });
  } else {
    // Older seven-day links had only a code/email. Fail closed when these
    // identify more than one tenant instead of opening another team's report.
    const matches = await Meeting.find({ code, 'distribution.recipients': { $elemMatch: { email: payload.email, status: 'sent' } } }).limit(2);
    meeting = matches.length === 1 ? matches[0] : null;
  }
  if (!meeting || meeting.code !== payload.code) throw new ApiError(404, 'Recording not found. Ask the host for a fresh report link.');
  const videoUrl = meeting.recording.status === 'ready' && meeting.recording.videoKey
    ? await presignGet(meeting.recording.videoKey) : null;
  if (!videoUrl && !meeting.ai.summary?.overview) throw new ApiError(409, 'This meeting report is not available yet.');
  res.json(new ApiResponse(200, {
    title: meeting.title,
    code: meeting.code,
    whenStr: whenStrMT(meeting.startedAt ?? meeting.endedAt),
    durationMin: meeting.startedAt && meeting.endedAt
      ? Math.max(1, Math.round((meeting.endedAt.getTime() - meeting.startedAt.getTime()) / 60000))
      : null,
    videoUrl,
    summary: meeting.ai.summary ?? null,
    viewer: payload.email ?? null,
  }, 'Recording'));
});

// ── Waiting room ────────────────────────────────────────────────────────────
// Tagged attendees, the host, and admins/managers never wait; anyone joining
// purely by code asks first. The entry lives on the meeting doc, so waiting
// survives refreshes and reconnects.

// POST /api/crm/meet/meetings/:code/request-join
const requestJoin = asyncHandler(async (req: Request, res: Response) => {
  let { user, meeting } = await findOrgMeeting(req);
  meeting = await refreshPersistedPresence(meeting);
  if (meeting.status === 'ended') {
    return res.json(new ApiResponse(200, { ended: true, title: meeting.title, endedReason: meetingEndedMessage(meeting.endedReason) }, 'Meeting already ended'));
  }
  if (isRemovedParticipant(meeting, user._id.toString())) {
    return res.json(new ApiResponse(200, { denied: true, title: meeting.title }, 'Removed by the host'));
  }
  const host = isHost(user, meeting);
  const notStarted = meeting.status === 'scheduled';
  const hostPresent = isHostPresent(meeting);

  // Private approval still applies. Dated rooms open at their scheduled time;
  // instant rooms remain host-controlled until started.
  if ((notStarted || (!hostPresent && !hasScheduledMeetingOpened(meeting))) && !host && isAllowedIn(user, meeting)) {
    return res.json(new ApiResponse(200, {
      notStarted: true, title: meeting.title,
      scheduledAt: meeting.scheduledAt?.toISOString() ?? null,
      hostPresent,
    }, 'Waiting for the host to start or return to this meeting'));
  }
  if (isAllowedIn(user, meeting)) {
    return res.json(new ApiResponse(200, {
      admitted: true, title: meeting.title,
      scheduledAt: meeting.scheduledAt?.toISOString() ?? null,
      canStart: notStarted && host,
    }, notStarted && host ? 'Host may start this meeting now' : 'Admitted'));
  }
  const uid = user._id.toString();
  const waiting: any[] = (meeting as any).waiting ?? ((meeting as any).waiting = []);
  const entry = waiting.find((w) => w.crmUserId && w.crmUserId.toString() === uid);
  if (entry?.status === 'denied') {
    return res.json(new ApiResponse(200, { denied: true }, 'Declined by the host'));
  }
  if (!entry) {
    waiting.push({
      crmUserId: user._id,
      fullName: user.fullName,
      avatar: user.avatar || undefined,
      status: 'waiting',
      requestedAt: new Date(),
    });
    await meeting.save();
  }
  res.json(new ApiResponse(200, { waiting: true, title: meeting.title }, 'Waiting for the host'));
});

// GET /api/crm/meet/meetings/:code/waiting  (host / admin / manager)
const getWaiting = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) {
    throw new ApiError(403, 'Only the meeting host can see the waiting room.');
  }
  const now = Date.now();
  const waiting = (((meeting as any).waiting ?? []) as any[])
    // Deal Desk customers who closed their page drop off the banner on their own.
    .filter((w) => isQueueEntryLive(w, now))
    .sort((a, b) => new Date(a.requestedAt).getTime() - new Date(b.requestedAt).getTime())
    .map((w) => ({
      crmUserId: w.crmUserId ? w.crmUserId.toString() : `guest:${w.guestId}`,
      fullName: w.fullName,
      avatar: w.avatar ?? null,
      isGuest: Boolean(w.isGuest),
      requestedAt: w.requestedAt,
    }));
  res.json(new ApiResponse(200, { waiting }, 'Waiting room fetched'));
});

// POST /api/crm/meet/meetings/:code/waiting/:userId   Body: { action: 'admit' | 'deny' }
const respondWaiting = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) {
    throw new ApiError(403, 'Only the meeting host can manage the waiting room.');
  }
  const { action } = req.body ?? {};
  if (action !== 'admit' && action !== 'deny') {
    throw new ApiError(400, "action must be 'admit' or 'deny'.");
  }
  const target = String(req.params.userId || '');
  const entry = (((meeting as any).waiting ?? []) as any[]).find(
    (w) => (w.crmUserId ? w.crmUserId.toString() === target : `guest:${w.guestId}` === target)
  );
  if (!entry) throw new ApiError(404, 'That person is not in the waiting room.');
  entry.status = action === 'admit' ? 'admitted' : 'denied';
  entry.respondedAt = new Date();
  await meeting.save();
  res.json(new ApiResponse(200,
    { stillWaiting: (((meeting as any).waiting ?? []) as any[]).filter((w) => w.status === 'waiting').length },
    action === 'admit' ? 'Admitted' : 'Declined'));
});

// ── PATCH /api/crm/meet/meetings/:code ──────────────────────────────────────
// Edits an UPCOMING meeting. Body (all optional):
//   { title, scheduledAt: "YYYY-MM-DDTHH:mm" (Mountain wall time),
//     invitees[], inviteAll, inviteDepartments[] }
// ?series=1 → title + attendees also apply to every remaining scheduled
// session in the series; the time always applies to this session only.
const updateMeeting = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (meeting.calendarSourceId) throw new ApiError(409, 'Edit this meeting in its calendar so the schedule and room stay synchronized.');
  if (!isHost(user, meeting)) {
    throw new ApiError(403, 'Only the meeting host can edit this meeting.');
  }
  // Deal Desk rooms must stay private and password-protected.
  if (isDealDesk(meeting)) throw new ApiError(409, 'Edit Deal Desk rooms from Suprah Meet → Deal Desk.');
  if (meeting.status !== 'scheduled') {
    throw new ApiError(400, 'Only upcoming meetings can be edited.');
  }

  const { title, scheduledAt, invitees, inviteAll, inviteDepartments, visibility } = req.body ?? {};

  // Fields that may fan out to the whole series.
  const shared: Record<string, any> = {};
  if (title !== undefined) {
    if (typeof title !== 'string' || !title.trim()) {
      throw new ApiError(400, 'The title cannot be empty.');
    }
    shared.title = title.trim().slice(0, 120);
  }
  // Any audience field present → the audience was re-picked; replace it wholesale.
  if (invitees !== undefined || inviteAll !== undefined || inviteDepartments !== undefined) {
    const { inviteeList, deptKeys } = await resolveAudience(user, invitees, inviteDepartments);
    if (!Boolean(inviteAll) && inviteeList.length === 0) {
      throw new ApiError(400, 'Choose at least one person, department, or All CRM users so the scheduled meeting can be seen and notified.');
    }
    shared.invitees = inviteeList;
    shared.inviteAll = Boolean(inviteAll);
    shared.inviteDepartments = deptKeys;
  }
  if (visibility !== undefined) {
    shared.visibility = visibility === 'private' ? 'private' : 'public';
  }

  // Time applies to THIS session only — each session in a series has its own day.
  const own: Record<string, any> = {};
  if (scheduledAt !== undefined) {
    const when = mdtWallToUtc(String(scheduledAt));
    if (when.getTime() < Date.now() - 60_000) {
      throw new ApiError(400, 'That time is already in the past (MDT). Pick a future time.');
    }
    own.scheduledAt = when;
    own.reminderSentAt = null;
    own.reminderClaimToken = null;
    own.reminderClaimUntil = null;
  }

  if (Object.keys(shared).length === 0 && Object.keys(own).length === 0) {
    throw new ApiError(400, 'Nothing to update.');
  }

  const wholeSeries = String(req.query.series || '') === '1' && meeting.seriesId;
  let seriesUpdated = 0;
  if (wholeSeries && Object.keys(shared).length > 0) {
    const result = await Meeting.updateMany(
      { organizationId: user.organizationId, seriesId: meeting.seriesId, hostCrmUserId: user._id, status: 'scheduled' },
      { $set: shared }
    );
    seriesUpdated = result.modifiedCount ?? 0;
    if (Object.keys(own).length > 0) {
      const result = await Meeting.updateOne({ _id: meeting._id, hostCrmUserId: user._id, status: 'scheduled' }, { $set: own });
      if (result.matchedCount === 0) throw new ApiError(409, 'This meeting has already started or changed. Refresh and try again.');
    }
  } else {
    const result = await Meeting.updateOne({ _id: meeting._id, hostCrmUserId: user._id, status: 'scheduled' }, { $set: { ...shared, ...own } });
    if (result.matchedCount === 0) throw new ApiError(409, 'This meeting has already started or changed. Refresh and try again.');
  }

  const fresh = await Meeting.findById(meeting._id).lean();
  res.json(new ApiResponse(200, { ...serializeMeeting(fresh), seriesUpdated },
    wholeSeries ? 'Series updated' : 'Meeting updated'));
});

// ── GET /api/crm/meet/meetings ──────────────────────────────────────────────
const listMeetings = asyncHandler(async (req: Request, res: Response) => {
  const user = requireCrmUser(req);
  void Promise.resolve().then(() => recoverCalendarMeetings(user.organizationId))
    .catch(error => logger.error({ error }, '[CalendarMeet] Background room recovery failed'));
  const invitedToUser = [
    { hostCrmUserId: user._id },
    { inviteAll: true },
    { invitees: user._id },
    { 'participants.crmUserId': user._id },
  ];
  const visibleHistoryToUser = {
    organizationId: user.organizationId,
    $or: invitedToUser,
  };

  // Never let a large history hide an active or scheduled meeting. The old
  // alphabetical status sort put `ended` first, so 200 historical rows could
  // consume the limit before a user's upcoming schedule was reached.
  const [activeMeetings, endedMeetings] = await Promise.all([
    // Public rooms are discoverable to the organization even when someone
    // forgot to send that person the code. Private schedules remain limited
    // to their intended audience.
    Meeting.find({
      organizationId: user.organizationId,
      status: { $in: ['scheduled', 'live'] },
      $or: [{ visibility: { $ne: 'private' } }, ...invitedToUser],
    })
      .sort({ scheduledAt: 1, createdAt: -1 })
      .limit(200)
      .lean(),
    Meeting.find({ ...visibleHistoryToUser, status: 'ended' })
      .sort({ endedAt: -1, createdAt: -1 })
      .limit(100)
      .lean(),
  ]);
  const meetings = [...activeMeetings, ...endedMeetings];
  res.json(new ApiResponse(200, {
    meetings: meetings.map(serializeMeeting),
    selfCrmUserId: user._id.toString(),
    canManageAll: false,
  }, 'Meetings fetched'));
});

// ── GET /api/crm/meet/alerts ────────────────────────────────────────────────
const getAlerts = asyncHandler(async (req: Request, res: Response) => {
  const user = requireCrmUser(req);
  const now = Date.now();
  const soon = new Date(now + MEET_REMINDER_WINDOW_MS);

  const visibleFilter = {
    organizationId: user.organizationId,
    $or: [
      { visibility: { $ne: 'private' } },
      { inviteAll: true },
      { invitees: user._id },
      { hostCrmUserId: user._id },
    ],
  };

  const [live, startingSoon] = await Promise.all([
    Meeting.find({ ...visibleFilter, status: 'live', timerActiveSince: { $ne: null } })
      .select('code title scheduledAt startedAt hostCrmUserId').limit(10).lean(),
    Meeting.find({
      ...visibleFilter,
      status: 'scheduled',
      scheduledAt: { $gte: new Date(now - 5 * 60_000), $lte: soon },
    }).select('code title scheduledAt hostCrmUserId').limit(10).lean(),
  ]);

  res.json(new ApiResponse(200, {
    live: live.map(serializeMeeting),
    startingSoon: startingSoon.map(serializeMeeting),
  }, 'Alerts fetched'));
});

// ── POST /api/crm/meet/meetings/:code/join ──────────────────────────────────
const joinMeeting = asyncHandler(async (req: Request, res: Response) => {
  let { user, meeting } = await findOrgMeeting(req);
  meeting = await refreshPersistedPresence(meeting);

  if (meeting.status === 'ended') throw new ApiError(410, meetingEndedMessage(meeting.endedReason));
  if (!isAllowedIn(user, meeting)) {
    throw new ApiError(403, 'The host has not admitted you to this meeting yet.');
  }

  const host = isHost(user, meeting);
  if (meeting.status === 'scheduled' && !host) {
    throw new ApiError(409, 'This meeting has not started yet. Wait for its scheduled time or for the host to start it early.');
  }
  if (meeting.status === 'live' && !host && !isHostPresent(meeting) && !hasScheduledMeetingOpened(meeting)) {
    throw new ApiError(409, 'The host has stepped away. You can join when they return.');
  }

  const previousChimeMeetingId = meeting.chimeMeetingId;
  let chimeMeeting = meeting.chimeMeetingId ? await getChimeMeeting(meeting.chimeMeetingId) : null;
  if (!chimeMeeting) {
    chimeMeeting = await wrapAws(
      createChimeMeeting(meeting._id.toString(), chimeRequestToken(meeting), { echoReduction: wantsEchoReduction(meeting) }),
      'Creating the meeting',
    );
    meeting.chimeMeetingId = chimeMeeting.MeetingId!;
    meeting.mediaRegion = chimeMeeting.MediaRegion;
    meeting.captionsEnabled = false;
    meeting.captionStartClaimUntil = null;
  }

  // Session-unique ExternalUserId (crmUserId#session) so the same CRM user
  // can join from two devices without Chime kicking the first session.
  const externalUserId = `${user._id.toString()}#${crypto.randomBytes(4).toString('hex')}`;
  const attendee = await wrapAws(
    createChimeAttendee(meeting.chimeMeetingId!, externalUserId),
    'Joining the meeting'
  );

  // Hosts can start early; due dated rooms were atomically opened by the lifecycle.
  let roomOpenedNow = false;
  try {
    const joined = await persistMeetingJoin(meeting, { meetingId: meeting.chimeMeetingId!, mediaRegion: meeting.mediaRegion, previousMeetingId: previousChimeMeetingId }, current => {
      if (!isAllowedIn(user, current)) throw new ApiError(403, 'The host has not admitted you to this meeting.');
      if (!host && (current.status === 'scheduled' || (!isHostPresent(current) && !hasScheduledMeetingOpened(current)))) {
        throw new ApiError(409, 'Wait for the host to open or return to this meeting.');
      }
      if (current.status === 'scheduled' && host) {
        current.status = 'live'; current.openedAt = new Date();
      }

      let participant = current.participants.find((p) => p.crmUserId && p.crmUserId.toString() === user._id.toString());
      if (participant) {
        participant.fullName = user.fullName;
        participant.avatar = user.avatar || undefined;
      } else {
        current.participants.push({
          crmUserId: user._id,
          fullName: user.fullName,
          avatar: user.avatar || undefined,
          role: host ? 'host' : 'participant',
          joinedAt: new Date(),
        } as any);
        participant = current.participants[current.participants.length - 1];
      }
      touchParticipantSession(participant, String(attendee.AttendeeId));
    });
    meeting = joined.meeting;
    roomOpenedNow = joined.openedNow;
  } catch (error) {
    await deleteChimeAttendee(meeting.chimeMeetingId!, String(attendee.AttendeeId)).catch(cleanupError =>
      logger.error({ cleanupError, meetingId: meeting._id }, '[SuprahMeet] Uncommitted attendee cleanup failed'));
    throw error;
  }
  // This is separate from the advance reminder: attendees who missed that
  // notification still receive a durable, actionable "live now" alert.
  if (roomOpenedNow) {
    void notifyMeetingLive(meeting).catch((error) => {
      logger.error({ error, meetingId: meeting._id }, '[SuprahMeet] live notification delivery failed');
    });
  }

  res.json(new ApiResponse(200, {
    chime: { Meeting: chimeMeeting, Attendee: attendee },
    meeting: serializeMeeting(meeting),
    self: {
      crmUserId: user._id.toString(),
      fullName: user.fullName,
      canControl: canControl(user, meeting),
      canEndForAll: host,
    },
  }, 'Joined meeting'));
});

// ── GET /api/crm/meet/meetings/:code ────────────────────────────────────────
const getMeeting = asyncHandler(async (req: Request, res: Response) => {
  let { meeting } = await findOrgMeeting(req);
  meeting = await refreshPersistedPresence(meeting);
  res.json(new ApiResponse(200, serializeMeeting(meeting), 'Meeting fetched'));
});

const MEET_PEOPLE_LIMIT = 500;

const getPeople = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  const hostId = meeting.hostCrmUserId.toString();
  const knownIds = new Set<string>([hostId]);
  (meeting.invitees ?? []).forEach((id: any) => knownIds.add(id.toString()));
  const joinedById = new Map<string, any>();
  for (const p of meeting.participants as any[]) {
    if (!p.crmUserId) continue;
    const id = p.crmUserId.toString();
    knownIds.add(id);
    joinedById.set(id, p);
  }

  const users = await CrmUser.find(meeting.inviteAll
    ? {
        organizationId: user.organizationId,
        isSystem: { $ne: true },
        $or: [{ isActive: true }, { _id: { $in: [...knownIds] } }],
      }
    : { organizationId: user.organizationId, _id: { $in: [...knownIds] } })
    .select('fullName avatar department')
    .limit(MEET_PEOPLE_LIMIT)
    .lean();

  const people = (users as any[]).map((u) => {
    const id = u._id.toString();
    const joined = joinedById.get(id);
    return {
      crmUserId: id,
      fullName: u.fullName,
      avatar: u.avatar ?? joined?.avatar ?? null,
      department: u.department ?? null,
      isHost: id === hostId,
      isGuest: false,
      joinedBefore: Boolean(joined),
      leftAt: joined?.leftAt ?? null,
    };
  });

  const guests = (meeting.participants as any[])
    .filter((p) => p.isGuest && p.guestId)
    .map((p) => ({
      crmUserId: `guest:${p.guestId}`,
      fullName: p.fullName,
      avatar: null,
      department: null,
      isHost: false,
      isGuest: true,
      joinedBefore: true,
      leftAt: p.leftAt ?? null,
    }));

  res.json(new ApiResponse(200, { hostCrmUserId: hostId, people: [...people, ...guests] }, 'People fetched'));
});

async function ensureLiveCaptions(req: Request, res: Response, meeting: IMeeting) {
  if (req.body?.enabled !== true) {
    throw new ApiError(400, 'Hide captions on your own screen to turn them off.');
  }
  if (meeting.status !== 'live' || !meeting.chimeMeetingId) {
    throw new ApiError(409, 'Join a live meeting before starting captions.');
  }
  const language = req.body.languageCode ?? meeting.captionLanguage ?? 'en-US';
  if (language !== 'en-US') {
    throw new ApiError(400, 'Live captions currently support English (US).');
  }
  const respond = (pending = false, reused = false) => res.json(new ApiResponse(200, {
    enabled: true, languageCode: language, pending, reused,
  }, 'Live captions requested'));
  if (meeting.captionsEnabled && req.body.retry !== true) return respond(false, true);
  const claimUntil = new Date(Date.now() + 60_000);
  const claimed = await Meeting.findOneAndUpdate({
    _id: meeting._id, organizationId: meeting.organizationId,
    chimeMeetingId: meeting.chimeMeetingId, status: 'live',
    ...(req.body.retry === true ? {} : { captionsEnabled: { $ne: true } }),
    $or: [{ captionStartClaimUntil: null }, { captionStartClaimUntil: { $lte: new Date() } }],
  }, { $set: { captionStartClaimUntil: claimUntil } }, { new: true });
  if (!claimed) return respond(true);
  const ownedClaim = {
    _id: meeting._id, organizationId: meeting.organizationId,
    chimeMeetingId: meeting.chimeMeetingId, captionStartClaimUntil: claimUntil,
  };
  try {
    await startMeetingCaptions(meeting.chimeMeetingId, language);
    await Meeting.updateOne({ ...ownedClaim, status: 'live' }, { $set: {
      captionsEnabled: true, captionLanguage: language, captionStartClaimUntil: null,
    } });
  } catch (error: any) {
    await Meeting.updateOne(ownedClaim, { $set: { captionStartClaimUntil: null } }).catch((releaseError) => {
      logger.error({ releaseError, meetingId: meeting._id }, '[SuprahMeet] Caption claim release failed');
    });
    logger.error({ error, meetingId: meeting._id }, '[SuprahMeet] Live captions request failed');
    const accessDenied = error?.name === 'AccessDeniedException' || error?.name === 'UnauthorizedClientException';
    throw new ApiError(502, accessDenied
      ? 'Live captions are not configured on the server yet. Contact your administrator.'
      : 'Live captions could not be updated. Please try again.');
  }
  return respond();
}

const setCaptions = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!meeting.participants.some((person) => person.crmUserId
    && String(person.crmUserId) === String(user._id) && !person.leftAt)) {
    throw new ApiError(403, 'Join the meeting before enabling live captions.');
  }
  await ensureLiveCaptions(req, res, meeting);
});

const guestCaptions = asyncHandler(async (req: Request, res: Response) => {
  const guest = verifyGuest(req);
  const code = String(req.params.code || '').trim().toUpperCase();
  if (guest.code !== code) throw new ApiError(401, 'This guest pass is for a different meeting.');
  const meeting = await Meeting.findOne({ organizationId: guest.organizationId, code });
  if (!meeting) throw new ApiError(404, 'Meeting not found.');
  if (!meeting.participants.some((person) => person.isGuest && person.guestId === guest.guestId && !person.leftAt)) {
    throw new ApiError(403, 'Join the meeting before enabling live captions.');
  }
  await ensureLiveCaptions(req, res, meeting);
});

// ── POST /api/crm/meet/meetings/:code/leave ─────────────────────────────────
const leaveMeeting = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  const participant = meeting.participants.find((p) => p.crmUserId && p.crmUserId.toString() === user._id.toString());
  if (participant) {
    const wasRaised = Boolean((participant as any).handRaised);
    leaveParticipantSession(participant, String(req.body?.attendeeId || '').trim() || undefined);
    if (wasRaised) (participant as any).handRaised = false;
    reconcileMeetingTimer(meeting);
    await meeting.save();
    if (wasRaised) emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.hand, {
      code: meeting.code, participantId: participantKey(participant), name: participant.fullName, raised: false, at: null,
    });
  }
  res.json(new ApiResponse(200, null, 'Left meeting'));
});

const heartbeatMeeting = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (meeting.status === 'ended') throw new ApiError(410, meetingEndedMessage(meeting.endedReason));
  const attendeeId = String(req.body?.attendeeId || '').trim();
  const participant = meeting.participants.find((person) => person.crmUserId
    && String(person.crmUserId) === String(user._id));
  if (!participant || !attendeeId || !hasParticipantSession(participant, attendeeId)) {
    throw new ApiError(403, 'This meeting session is no longer active.');
  }
  touchParticipantSession(participant, attendeeId);
  reconcileMeetingTimer(meeting);
  await meeting.save();
  res.json(new ApiResponse(200, serializeMeeting(meeting), 'Presence refreshed'));
});

const setParticipantAudio = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can manage participant audio.');
  if (meeting.status !== 'live' || !meeting.chimeMeetingId) throw new ApiError(409, 'The meeting is not live.');
  const participantId = String(req.params.participantId || '');
  const attendeeId = String(req.body?.attendeeId || '').trim();
  const muted = req.body?.muted === true;
  if (!attendeeId || attendeeId.length > 128) throw new ApiError(400, 'A valid attendee session is required.');
  if (participantId === user._id.toString()) throw new ApiError(400, 'Use your microphone control to mute yourself.');
  const participant = meeting.participants.find((p: any) =>
    (p.crmUserId ? p.crmUserId.toString() : `guest:${p.guestId}`) === participantId && !p.leftAt);
  if (!participant || !hasParticipantSession(participant, attendeeId)) {
    throw new ApiError(404, 'That participant session is no longer in this meeting.');
  }
  await wrapAws(setChimeAttendeeMuted(meeting.chimeMeetingId, attendeeId, muted), muted ? 'Muting participant' : 'Allowing participant audio');
  (participant as any).hostMuted = muted;
  meeting.markModified?.('participants');
  await meeting.save();
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.participantAudio, {
    code: meeting.code, participantId, attendeeId, muted,
    by: { id: String(user._id), name: user.fullName },
  });
  res.json(new ApiResponse(200, { participantId, muted }, muted ? 'Participant muted' : 'Participant can unmute'));
});

const removeParticipant = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can remove a participant.');
  if (meeting.status !== 'live' || !meeting.chimeMeetingId) throw new ApiError(409, 'The meeting is not live.');
  const participantId = String(req.params.participantId || '');
  if (!participantId || participantId === user._id.toString()) {
    throw new ApiError(400, 'The host cannot remove themself. Use Leave meeting instead.');
  }
  const participant = meeting.participants.find((p: any) =>
    (p.crmUserId ? p.crmUserId.toString() : `guest:${p.guestId}`) === participantId && !p.leftAt);
  if (!participant) throw new ApiError(404, 'That participant is no longer in this meeting.');
  const attendeeIds = Array.isArray(req.body?.attendeeIds)
    ? req.body.attendeeIds.map((id: unknown) => String(id).trim()).filter((id: string) => id && id.length <= 128).slice(0, 10)
    : [];
  if (attendeeIds.length === 0) throw new ApiError(400, 'A current attendee session is required.');
  if (attendeeIds.some((attendeeId: string) => !hasParticipantSession(participant, attendeeId))) {
    throw new ApiError(400, 'A participant session did not match that person. Refresh the People list and try again.');
  }
  await Promise.all(attendeeIds.map((attendeeId: string) =>
    wrapAws(deleteChimeAttendee(meeting.chimeMeetingId!, attendeeId), 'Removing participant')));
  const removed = new Set<string>((meeting as any).removedParticipantIds ?? []);
  removed.add(participantId);
  (meeting as any).removedParticipantIds = [...removed];
  clearParticipantSessions(participant);
  (participant as any).handRaised = false;
  reconcileMeetingTimer(meeting);
  await meeting.save();
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.participantRemoved, {
    code: meeting.code, participantId, by: { id: String(user._id), name: user.fullName },
  });
  res.json(new ApiResponse(200, { participantId }, 'Participant removed'));
});

// ── POST /api/crm/meet/meetings/:code/end ───────────────────────────────────
const endMeeting = asyncHandler(async (req: Request, res: Response) => {
  let { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) {
    throw new ApiError(403, 'Only the meeting host can end the meeting for everyone.');
  }
  if (meeting.status === 'ended') {
    return res.json(new ApiResponse(200, serializeMeeting(meeting), 'Meeting already ended'));
  }

  const claimed = await claimHostMeetingEnd(meeting, user._id);
  meeting = claimed.meeting;
  if (!claimed.claimed) return res.json(new ApiResponse(200, serializeMeeting(meeting), 'Meeting already ended'));

  if (meeting.recording.status === 'recording' && meeting.recording.capturePipelineId) {
    try {
      await stopRecordingPipelines(meeting.recording.capturePipelineId);
      meeting.recording.status = 'processing';
      meeting.recording.stoppedAt = new Date();
    } catch (err: any) {
      meeting.recording.status = 'failed';
      meeting.recording.error = err?.message || 'Failed to stop recording';
    }
    await Meeting.updateOne({ _id: meeting._id, organizationId: meeting.organizationId, status: 'ended',
      'recording.capturePipelineId': meeting.recording.capturePipelineId }, { $set: {
      'recording.status': meeting.recording.status, 'recording.stoppedAt': meeting.recording.stoppedAt,
      'recording.error': meeting.recording.error,
    } });
  }

  if (meeting.chimeMeetingId) await deleteChimeMeeting(meeting.chimeMeetingId).catch(() => {});

  res.json(new ApiResponse(200, serializeMeeting(meeting), 'Meeting ended'));
});

// ── Recording ───────────────────────────────────────────────────────────────
// These two respond DIRECTLY on AWS failure (no throw) so the exact AWS
// reason always reaches the browser instead of the middleware's "{}".
const startRecording = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can record this meeting.');
  if (meeting.status !== 'live' || !meeting.chimeMeetingId) throw new ApiError(400, 'The meeting must be live before recording can start.');
  if (meeting.recording.status === 'recording') throw new ApiError(409, 'This meeting is already being recorded.');

  const s3Prefix = `meetings/${meeting._id}/${Date.now()}`;
  let pipelines;
  try {
    pipelines = await startRecordingPipelines(meeting.chimeMeetingId, s3Prefix);
  } catch (err: any) {
    return res.status(502).json(awsFailurePayload(err, 'Starting the recording'));
  }

  meeting.recording.status = 'recording';
  meeting.recording.capturePipelineId = pipelines.capturePipelineId;
  meeting.recording.capturePipelineArn = pipelines.capturePipelineArn;
  meeting.recording.concatPipelineId = pipelines.concatPipelineId;
  meeting.recording.s3Prefix = s3Prefix;
  meeting.recording.startedAt = new Date();
  meeting.recording.stoppedAt = undefined;
  meeting.recording.videoKey = undefined;
  meeting.recording.error = undefined;
  await meeting.save();

  res.json(new ApiResponse(200, { recording: meeting.recording }, 'Recording started'));
});

const stopRecording = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can stop the recording.');
  if (meeting.recording.status !== 'recording' || !meeting.recording.capturePipelineId) {
    throw new ApiError(400, 'No active recording to stop.');
  }
  try {
    await stopRecordingPipelines(meeting.recording.capturePipelineId);
  } catch (err: any) {
    return res.status(502).json(awsFailurePayload(err, 'Stopping the recording'));
  }
  meeting.recording.status = 'processing';
  meeting.recording.stoppedAt = new Date();
  await meeting.save();
  res.json(new ApiResponse(200, { recording: meeting.recording }, 'Recording stopped — processing'));
});

const getRecordings = asyncHandler(async (req: Request, res: Response) => {
  const { meeting } = await findOrgMeeting(req);
  if (meeting.recording.status === 'processing' && meeting.recording.s3Prefix) {
    const key = await findConcatenatedVideoKey(meeting.recording.s3Prefix);
    if (key) {
      meeting.recording.status = 'ready';
      meeting.recording.videoKey = key;
      await meeting.save();
    }
  }
  const downloadUrl = meeting.recording.videoKey ? await presignGet(meeting.recording.videoKey) : null;
  res.json(new ApiResponse(200, { recording: meeting.recording, downloadUrl }, 'Recording status fetched'));
});

// ── AI ──────────────────────────────────────────────────────────────────────
const processAi = asyncHandler(async (req: Request, res: Response) => {
  const { meeting } = await findOrgMeeting(req);
  if (meeting.ai.status === 'ready') return res.json(new ApiResponse(200, { ai: meeting.ai }, 'Summary already generated'));
  if (meeting.ai.status === 'transcribing' || meeting.ai.status === 'summarizing') {
    return res.json(new ApiResponse(200, { ai: meeting.ai }, 'Processing already in progress'));
  }
  if (meeting.recording.status === 'processing' && meeting.recording.s3Prefix) {
    const key = await findConcatenatedVideoKey(meeting.recording.s3Prefix);
    if (key) { meeting.recording.status = 'ready'; meeting.recording.videoKey = key; }
  }
  if (meeting.recording.status !== 'ready' || !meeting.recording.videoKey) {
    throw new ApiError(409, 'The recording is still processing. Try again in a minute — the AI summary needs the finished recording.');
  }
  const { jobName, transcriptKey } = await wrapAws(
    startTranscription(meeting, meeting.recording.videoKey),
    'Starting transcription'
  );
  meeting.ai.status = 'transcribing';
  meeting.ai.transcriptionJobName = jobName;
  meeting.ai.transcriptKey = transcriptKey;
  meeting.ai.error = undefined;
  await meeting.save();
  res.json(new ApiResponse(200, { ai: meeting.ai }, 'AI processing started'));
});

const getAi = asyncHandler(async (req: Request, res: Response) => {
  const { meeting } = await findOrgMeeting(req);
  if (meeting.ai.status === 'transcribing' && meeting.ai.transcriptionJobName) {
    const status = await getTranscriptionStatus(meeting.ai.transcriptionJobName);
    if (status === 'FAILED') {
      meeting.ai.status = 'failed';
      meeting.ai.error = 'Transcription failed';
      await meeting.save();
    } else if (status === 'COMPLETED' && meeting.ai.transcriptKey) {
      meeting.ai.status = 'summarizing';
      await meeting.save();
      try {
        const transcript = await readTranscriptText(meeting.ai.transcriptKey);
        if (!transcript) throw new Error('Transcript was empty');
        meeting.ai.summary = await generateSummary(meeting, transcript);
        meeting.ai.status = 'ready';
        meeting.ai.generatedAt = new Date();
      } catch (err: any) {
        meeting.ai.status = 'failed';
        meeting.ai.error = err?.message || 'Summarization failed';
      }
      await meeting.save();
    }
  }
  res.json(new ApiResponse(200, { ai: meeting.ai }, 'AI status fetched'));
});

// ── Serialization ───────────────────────────────────────────────────────────
function serializeMeeting(m: any) {
  return {
    _id: m._id,
    code: m.code,
    title: m.title,
    status: m.status,
    visibility: m.visibility === 'private' ? 'private' : 'public',
    roomType: m.roomType === 'dealdesk' ? 'dealdesk' : 'standard',
    // Never includes the password hash.
    dealDesk: m.roomType === 'dealdesk'
      ? { isOpen: Boolean(m.dealDesk?.isOpen), description: m.dealDesk?.description || null }
      : null,
    scheduledAt: m.scheduledAt ?? null,
    seriesId: m.seriesId ?? null,
    calendarSourceId: m.calendarSourceId ?? null,
    inviteAll: Boolean(m.inviteAll),
    invitees: (m.invitees ?? []).map((id: any) => id.toString()),
    inviteDepartments: m.inviteDepartments ?? [],
    hostCrmUserId: m.hostCrmUserId?.toString?.() ?? m.hostCrmUserId,
    participants: (m.participants ?? []).map((p: any) => ({
      crmUserId: p.crmUserId ? p.crmUserId.toString() : (p.guestId ? `guest:${p.guestId}` : null),
      fullName: p.fullName,
      isGuest: Boolean((p as any).isGuest),
      avatar: p.avatar ?? null,
      role: p.role,
      joinedAt: p.joinedAt,
      leftAt: p.leftAt,
      handRaised: Boolean(p.handRaised) && !p.leftAt,
      hostMuted: Boolean(p.hostMuted) && !p.leftAt,
    })),
    recording: {
      status: m.recording?.status ?? 'idle',
      startedAt: m.recording?.startedAt,
      stoppedAt: m.recording?.stoppedAt,
    },
    timer: meetingTimerSnapshot(m),
    captionsEnabled: Boolean(m.captionsEnabled),
    captionLanguage: m.captionLanguage || 'en-US',
    ai: { status: m.ai?.status ?? 'idle', summary: m.ai?.summary, generatedAt: m.ai?.generatedAt },
    ...roomSync(m),
    deal: teamDealView(m),
    startedAt: m.startedAt,
    endedAt: m.endedAt,
    endedReason: m.status === 'ended' ? meetingEndedMessage(m.endedReason) : null,
    openedAt: m.openedAt ?? null,
    createdAt: m.createdAt,
  };
}

export default {
  createMeeting, listMeetings, getMeeting, getPeople, joinMeeting, leaveMeeting, heartbeatMeeting, endMeeting, setParticipantAudio, removeParticipant, setCaptions,
  deleteMeeting, updateMeeting, requestJoin, getWaiting, respondWaiting,
  guestRequest, guestJoin, guestLeave, guestHeartbeat, guestRoster, guestCaptions,
  getDistribution, distributeRecording, recordingAccess, startRecording, stopRecording, getRecordings, processAi, getAi, getAlerts,
};
