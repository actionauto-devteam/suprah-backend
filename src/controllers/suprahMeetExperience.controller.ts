import { Request, Response } from 'express';
import crypto from 'crypto';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import Meeting, { IMeeting } from '../models/Meeting.model';
import {
  MEET_EVENTS, audioFlags, audioView, cleanEmoji, experienceView, parseLayout, parseTheme, roomSync,
} from '../services/suprahMeetExperience.service';
import { emitMeet } from '../services/suprahMeetRealtime.service';
import { isParticipantPresent, participantKey } from '../services/suprahMeetPresence.service';
import { verifyGuest } from '../services/suprahMeetGuestPass.service';

/**
 * In-room controls that the Chime data channel cannot persist: shared layout
 * and theme, raise-hand, emoji reactions, and the room audio policy.
 * Host mute / remove stay on the meeting controller and emit the same events.
 */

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

function isHost(user: any, meeting: IMeeting): boolean {
  return meeting.hostCrmUserId.toString() === user._id.toString();
}

function assertOpen(meeting: IMeeting) {
  if (meeting.status === 'ended') throw new ApiError(409, 'This meeting has ended.');
}

function selfParticipant(meeting: IMeeting, user: any) {
  return meeting.participants.find((person) => person.crmUserId && String(person.crmUserId) === String(user._id));
}

function emitHand(meeting: IMeeting, person: any, raised: boolean, at: Date | null) {
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.hand, {
    code: meeting.code,
    participantId: participantKey(person),
    name: person.fullName,
    raised,
    at: at ? at.toISOString() : null,
  });
}

const setLayout = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can change the shared layout.');
  assertOpen(meeting);
  const layout = parseLayout(req.body?.layout);
  const theme = parseTheme(req.body?.theme, (meeting as any).experience?.theme);
  const updatedAt = new Date();
  (meeting as any).experience = {
    layout,
    theme,
    updatedAt,
    updatedById: user._id,
    updatedByName: user.fullName,
  };
  meeting.markModified?.('experience');
  await meeting.save();
  const experience = experienceView(meeting);
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.layout, { code: meeting.code, ...experience });
  res.json(new ApiResponse(200, { experience, ...roomSync(meeting) }, 'Layout updated'));
});

const setAudioPolicy = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can change room audio settings.');
  assertOpen(meeting);
  const body = req.body ?? {};
  const touched = ['noiseCancellation', 'volumeLeveling', 'echoReduction'].filter((key) => body[key] !== undefined);
  if (touched.length === 0) throw new ApiError(400, 'Send noiseCancellation, volumeLeveling, or echoReduction.');
  for (const key of touched) {
    if (typeof body[key] !== 'boolean') throw new ApiError(400, `${key} must be true or false.`);
  }
  const next = { ...audioFlags(meeting), ...Object.fromEntries(touched.map((key) => [key, body[key]])) };
  (meeting as any).audio = next;
  meeting.markModified?.('audio');
  await meeting.save();
  const echoReductionTiming = body.echoReduction !== undefined && meeting.chimeMeetingId
    ? 'next-chime-room'
    : 'on-create';
  const audio = { ...audioView(meeting), echoReductionTiming };
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.audio, { code: meeting.code, ...audio });
  res.json(new ApiResponse(200, { audio }, echoReductionTiming === 'next-chime-room'
    ? 'Audio settings saved. Noise cancellation and volume leveling apply now. Echo reduction applies the next time the media room is created.'
    : 'Audio settings saved'));
});

const setHand = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  assertOpen(meeting);
  if (typeof req.body?.raised !== 'boolean') throw new ApiError(400, 'Send raised: true or false.');
  const raised = req.body.raised === true;
  const requestedId = typeof req.body?.participantId === 'string' ? req.body.participantId : '';
  const self = selfParticipant(meeting, user);
  const targetId = requestedId && requestedId !== String(user._id) ? requestedId : '';
  let person = self;
  if (targetId) {
    if (!isHost(user, meeting)) throw new ApiError(403, 'Only the meeting host can lower someone else\'s hand.');
    if (raised) throw new ApiError(400, 'The host can lower a hand, not raise one for somebody else.');
    person = meeting.participants.find((p) => participantKey(p) === targetId && !p.leftAt);
    if (!person) throw new ApiError(404, 'That participant is no longer in this meeting.');
  } else {
    if (!self || !isParticipantPresent(self)) throw new ApiError(403, 'Join the meeting before raising your hand.');
    person = self;
  }
  const at = raised ? new Date() : null;
  (person as any).handRaised = raised;
  (person as any).handRaisedAt = at ?? undefined;
  meeting.markModified?.('participants');
  await meeting.save();
  emitHand(meeting, person, raised, at);
  res.json(new ApiResponse(200, {
    participantId: participantKey(person!), raised, at: at ? at.toISOString() : null, hands: roomSync(meeting).hands,
  }, raised ? 'Hand raised' : 'Hand lowered'));
});

const sendReaction = asyncHandler(async (req: Request, res: Response) => {
  const { user, meeting } = await findOrgMeeting(req);
  assertOpen(meeting);
  const self = selfParticipant(meeting, user);
  if (!self || !isParticipantPresent(self)) throw new ApiError(403, 'Join the meeting before sending a reaction.');
  const emoji = cleanEmoji(req.body?.emoji);
  const reaction = {
    id: `r_${crypto.randomBytes(6).toString('hex')}`,
    emoji,
    name: self.fullName,
    participantId: participantKey(self),
    at: new Date(),
  };
  await Meeting.updateOne({ _id: meeting._id }, {
    $push: { 'signals.reactions': { $each: [reaction], $slice: -12 } },
  });
  const payload = { ...reaction, at: reaction.at.toISOString(), code: meeting.code };
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.reaction, payload);
  res.json(new ApiResponse(200, { reaction: payload }, 'Reaction sent'));
});

async function findGuestMeeting(req: Request) {
  const guest = verifyGuest(req);
  const code = String(req.params.code || '').trim().toUpperCase();
  if (guest.code !== code) throw new ApiError(401, 'This guest pass is for a different meeting.');
  const meeting = await Meeting.findOne({ organizationId: guest.organizationId, code });
  if (!meeting) throw new ApiError(404, 'Meeting not found.');
  return { guest, meeting };
}

const guestSetHand = asyncHandler(async (req: Request, res: Response) => {
  const { guest, meeting } = await findGuestMeeting(req);
  assertOpen(meeting);
  if (typeof req.body?.raised !== 'boolean') throw new ApiError(400, 'Send raised: true or false.');
  const person = meeting.participants.find((p: any) => p.guestId === guest.guestId);
  if (!person || !isParticipantPresent(person)) throw new ApiError(403, 'Join the meeting before raising your hand.');
  const raised = req.body.raised === true;
  const at = raised ? new Date() : null;
  (person as any).handRaised = raised;
  (person as any).handRaisedAt = at ?? undefined;
  meeting.markModified?.('participants');
  await meeting.save();
  emitHand(meeting, person, raised, at);
  res.json(new ApiResponse(200, {
    participantId: participantKey(person), raised, at: at ? at.toISOString() : null,
  }, raised ? 'Hand raised' : 'Hand lowered'));
});

const guestSendReaction = asyncHandler(async (req: Request, res: Response) => {
  const { guest, meeting } = await findGuestMeeting(req);
  assertOpen(meeting);
  const person = meeting.participants.find((p: any) => p.guestId === guest.guestId);
  if (!person || !isParticipantPresent(person)) throw new ApiError(403, 'Join the meeting before sending a reaction.');
  const emoji = cleanEmoji(req.body?.emoji);
  const reaction = {
    id: `r_${crypto.randomBytes(6).toString('hex')}`,
    emoji,
    name: person.fullName,
    participantId: participantKey(person),
    at: new Date(),
  };
  await Meeting.updateOne({ _id: meeting._id }, {
    $push: { 'signals.reactions': { $each: [reaction], $slice: -12 } },
  });
  const payload = { ...reaction, at: reaction.at.toISOString(), code: meeting.code };
  emitMeet(meeting.organizationId, meeting.code, MEET_EVENTS.reaction, payload);
  res.json(new ApiResponse(200, { reaction: payload }, 'Reaction sent'));
});

export default {
  setLayout, setAudioPolicy, setHand, sendReaction, guestSetHand, guestSendReaction,
};
