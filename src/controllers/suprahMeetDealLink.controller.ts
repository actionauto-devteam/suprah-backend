import { Request, Response } from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import config from '../config';
import Meeting, { IMeeting } from '../models/Meeting.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import CrmUser from '../models/CrmUser.model';
import { canViewDeal, contextFromRequest } from '../services/dealDesk/access';
import { signGuest, verifyGuest } from '../services/suprahMeetGuestPass.service';
import { notifyMeetingCreated } from '../services/suprahMeetNotification.service';
import { closeAbandonedMeeting, openScheduledMeeting, reconcilePersistedPresence } from '../services/suprahMeetLifecycle.service';
import { hasScheduledMeetingOpened, isHostPresent, meetingEndedMessage } from '../services/suprahMeetPresence.service';
import { deleteChimeAttendee } from '../services/suprahMeetAws.service';
import { MEET_EVENTS, roomSync } from '../services/suprahMeetExperience.service';
import { emitMeet } from '../services/suprahMeetRealtime.service';
import {
  createShareToken, defaultDealMeetingTitle, isShareToken, publicDealView, snapshotDeal, teamDealView,
} from '../services/suprahMeetDealContext';
import logger from '../utils/logger';

/**
 * One shareable meeting per click, tied to a Deal Desk deal.
 * Team members who can view the deal create the link. Customers join with
 * the token and never need a Suprah account. The short MEET- code stays
 * private (waiting room) so the token is the only public credential.
 */

const APP_URL = (process.env.MEET_APP_URL || process.env.APP_URL || config.frontendUrl || '').replace(/\/$/, '');
const MAX_OPEN_LINKS = 10;
const INVALID_LINK = 'This meeting link is not valid or has been revoked.';

export function dealMeetingShare(token: string) {
  const path = `/meet/d/${token}`;
  return { token, path, url: APP_URL ? `${APP_URL}${path}` : path };
}

const makeCode = () => `MEET-${crypto.randomInt(1000, 10000)}`;

async function createMeetingDocument(base: Record<string, any>): Promise<IMeeting> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await Meeting.create({ ...base, code: makeCode() });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
  }
  throw new ApiError(500, 'Could not allocate a meeting code. Please try again.');
}

async function loadViewableDeal(req: Request) {
  const ctx = await contextFromRequest(req);
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Deal not found');
  const deal = await DealDeskDeal.findOne({ _id: id, organizationId: new mongoose.Types.ObjectId(ctx.actor.orgId) });
  if (!deal || !canViewDeal(ctx.actor, ctx.roles, deal)) throw new ApiError(404, 'Deal not found');
  return { ...ctx, deal };
}

function teamInvitees(deal: any, hostId: string) {
  const ids = [deal.salesperson?.id, deal.reviewer?.id, deal.financeManager?.id, deal.createdBy?.id]
    .map((id: any) => (id ? String(id) : ''))
    .filter((id: string) => mongoose.isValidObjectId(id) && id !== hostId);
  return [...new Set(ids)].map((id) => new mongoose.Types.ObjectId(id));
}

function cleanTitle(raw: unknown, deal: any): string {
  if (typeof raw === 'string' && raw.trim()) return raw.trim().replace(/\s+/g, ' ').slice(0, 120);
  return defaultDealMeetingTitle(deal);
}

function serializeLink(meeting: any, token?: string | null) {
  return {
    ...roomSync(meeting),
    _id: String(meeting._id),
    code: meeting.code,
    title: meeting.title,
    status: meeting.status,
    visibility: 'private',
    hostCrmUserId: String(meeting.hostCrmUserId),
    roomPath: `/crm/suprah-meet/room/${meeting.code}`,
    scheduledAt: meeting.scheduledAt ?? null,
    startedAt: meeting.startedAt ?? null,
    endedAt: meeting.endedAt ?? null,
    createdAt: meeting.createdAt,
    deal: teamDealView({ ...meeting, shareActive: meeting.shareActive === true }),
    share: token ? dealMeetingShare(token) : null,
  };
}

async function refresh(meeting: IMeeting): Promise<IMeeting> {
  let next = await openScheduledMeeting(meeting);
  next = await closeAbandonedMeeting(next);
  if (next.status !== 'ended') next = await reconcilePersistedPresence(next);
  return next;
}

const create = asyncHandler(async (req: Request, res: Response) => {
  const { actor, deal } = await loadViewableDeal(req);
  const openLinks = await Meeting.countDocuments({
    organizationId: actor.orgId,
    'dealRef.dealId': deal._id,
    shareActive: true,
    status: { $in: ['scheduled', 'live'] },
  });
  if (openLinks >= MAX_OPEN_LINKS) {
    throw new ApiError(409, `This deal already has ${MAX_OPEN_LINKS} open meeting links. End or revoke one before creating another.`);
  }
  const token = createShareToken();
  const snapshot = snapshotDeal(deal);
  const meeting = await createMeetingDocument({
    organizationId: actor.orgId,
    title: cleanTitle(req.body?.title, deal),
    hostCrmUserId: actor.id,
    invitees: teamInvitees(deal, actor.id),
    inviteAll: false,
    inviteDepartments: [],
    invitationNotificationPending: true,
    visibility: 'private',
    roomType: 'standard',
    status: 'scheduled',
    participants: [],
    dealRef: snapshot,
    shareToken: token,
    shareActive: true,
    dealLinkNonce: 1,
  });
  void notifyMeetingCreated(meeting).catch((error) => {
    logger.error({ error, meetingId: meeting._id }, '[SuprahMeet] Deal meeting invitation pending retry');
  });
  res.status(201).json(new ApiResponse(201, {
    meeting: serializeLink(meeting.toObject(), token),
  }, 'Meeting link created'));
});

const list = asyncHandler(async (req: Request, res: Response) => {
  const { actor, deal } = await loadViewableDeal(req);
  const meetings = await Meeting.find({
    organizationId: actor.orgId,
    'dealRef.dealId': deal._id,
  }).select('+shareToken').sort({ createdAt: -1 }).limit(50).lean();
  res.set('Cache-Control', 'no-store');
  res.json(new ApiResponse(200, {
    meetings: meetings.map((meeting: any) => serializeLink(
      meeting,
      meeting.shareActive && meeting.shareToken ? meeting.shareToken : null,
    )),
  }, 'Deal meetings'));
});

const revoke = asyncHandler(async (req: Request, res: Response) => {
  const { actor, deal } = await loadViewableDeal(req);
  const code = String(req.params.code || '').trim().toUpperCase();
  const meeting = await Meeting.findOne({
    organizationId: actor.orgId, code, 'dealRef.dealId': deal._id,
  });
  if (!meeting) throw new ApiError(404, 'Meeting not found for this deal.');
  if (!meeting.shareActive) throw new ApiError(409, 'This meeting link is already revoked.');

  const now = new Date();
  const guestSessions: string[] = [];
  const participants = (meeting.participants ?? []).map((person: any) => {
    const plain = typeof person.toObject === 'function' ? person.toObject() : { ...person };
    if (!plain.isGuest || plain.leftAt) return plain;
    for (const session of plain.sessions ?? []) {
      if (session?.attendeeId) guestSessions.push(String(session.attendeeId));
    }
    return { ...plain, leftAt: now, handRaised: false, handRaisedAt: undefined, sessions: [] };
  });
  const nextNonce = Number(meeting.dealLinkNonce || 1) + 1;
  const updated = await Meeting.findOneAndUpdate({
    _id: meeting._id, organizationId: actor.orgId, shareActive: true,
  }, {
    $set: { shareActive: false, dealLinkNonce: nextNonce, participants },
    $unset: { shareToken: '' },
  }, { new: true });
  if (!updated) throw new ApiError(409, 'This meeting link is already revoked.');

  if (meeting.chimeMeetingId) {
    await Promise.all(guestSessions.map((attendeeId) =>
      deleteChimeAttendee(meeting.chimeMeetingId!, attendeeId).catch((error) => {
        logger.error({ error, meetingId: meeting._id }, '[SuprahMeet] Deal-link guest removal failed');
      })));
  }
  emitMeet(actor.orgId, meeting.code, MEET_EVENTS.linkRevoked, {
    code: meeting.code, dealId: String(deal._id), at: now.toISOString(),
  });
  res.json(new ApiResponse(200, { meeting: serializeLink(updated.toObject(), null) }, 'Meeting link revoked'));
});

async function findByToken(raw: string): Promise<IMeeting> {
  if (!isShareToken(raw)) throw new ApiError(404, INVALID_LINK);
  const meeting = await Meeting.findOne({ shareToken: raw, shareActive: true });
  if (!meeting?.dealRef) throw new ApiError(404, INVALID_LINK);
  return meeting;
}

const preview = asyncHandler(async (req: Request, res: Response) => {
  let meeting = await findByToken(String(req.params.token || ''));
  meeting = await refresh(meeting);
  if (!meeting.shareActive || !meeting.dealRef) throw new ApiError(404, INVALID_LINK);
  const host = await CrmUser.findById(meeting.hostCrmUserId).select('fullName').lean();
  const live = meeting.status === 'live' && (isHostPresent(meeting) || hasScheduledMeetingOpened(meeting));
  res.set('Cache-Control', 'no-store');
  res.json(new ApiResponse(200, {
    title: meeting.title,
    status: meeting.status,
    ended: meeting.status === 'ended',
    endedReason: meeting.status === 'ended' ? meetingEndedMessage(meeting.endedReason) : null,
    live,
    hostName: (host as any)?.fullName || 'Your sales team',
    code: meeting.code,
    ...roomSync(meeting),
    deal: publicDealView(meeting),
  }, 'Meeting link'));
});

const guestRequest = asyncHandler(async (req: Request, res: Response) => {
  let meeting = await findByToken(String(req.params.token || ''));
  meeting = await refresh(meeting);
  if (!meeting.shareActive || !meeting.dealRef) throw new ApiError(404, INVALID_LINK);
  if (meeting.status === 'ended') {
    return res.json(new ApiResponse(200, {
      ended: true, endedReason: meetingEndedMessage(meeting.endedReason), title: meeting.title,
    }, 'Meeting already ended'));
  }
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (name.length < 2) throw new ApiError(400, 'Please enter your name (at least 2 characters).');
  const email = String(req.body?.email || '').trim().slice(0, 120) || null;

  let previous: { guestId?: string; code?: string; organizationId?: string } | null = null;
  try {
    const pass = verifyGuest(req);
    if (pass.code === meeting.code && pass.organizationId === String(meeting.organizationId)) previous = pass;
  } catch { /* first visit */ }

  const guestId = previous?.guestId || `g${crypto.randomBytes(8).toString('hex')}`;
  const guestToken = signGuest({
    code: meeting.code,
    guestId,
    name,
    email,
    organizationId: String(meeting.organizationId),
    dealLink: true,
    dealLinkNonce: meeting.dealLinkNonce,
  });
  const live = meeting.status === 'live' && (isHostPresent(meeting) || hasScheduledMeetingOpened(meeting));
  res.json(new ApiResponse(200, {
    admitted: true,
    live,
    guestToken,
    code: meeting.code,
    title: meeting.title,
    scheduledAt: meeting.scheduledAt?.toISOString() ?? null,
    ...roomSync(meeting),
    deal: publicDealView(meeting),
  }, 'Admitted'));
});

export default { create, list, revoke, preview, guestRequest };
