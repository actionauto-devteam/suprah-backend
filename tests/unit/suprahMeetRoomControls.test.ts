const findMeeting = jest.fn();
const updateMeeting = jest.fn();

jest.mock('../../src/utils/asyncHandler', () => ({ asyncHandler: (handler: unknown) => handler }));
jest.mock('../../src/models/Meeting.model', () => ({ __esModule: true, default: { findOne: findMeeting, updateOne: updateMeeting } }));
jest.mock('../../src/services/suprahMeetGuestPass.service', () => ({ verifyGuest: jest.fn() }));

import controller from '../../src/controllers/suprahMeetExperience.controller';
import { verifyGuest } from '../../src/services/suprahMeetGuestPass.service';

const response = () => {
  const res: any = { json: jest.fn() };
  return res;
};
const request = (id: string, role = 'employee', body: any = {}, params: any = {}) => ({
  crmUser: { _id: id, organizationId: 'org-1', role, fullName: id === 'host' ? 'Host Person' : 'Pat Participant' },
  params: { code: 'MEET-1234', ...params },
  body,
});
const invoke = (handler: any, req: any, res: any) => handler(req, res, jest.fn());

let meeting: any;

beforeEach(() => {
  jest.clearAllMocks();
  meeting = {
    _id: 'meeting-1', organizationId: 'org-1', hostCrmUserId: 'host', code: 'MEET-1234',
    status: 'live', chimeMeetingId: 'chime-1',
    participants: [
      { crmUserId: 'host', fullName: 'Host Person', role: 'host' },
      { crmUserId: 'participant', fullName: 'Pat Participant', role: 'participant' },
    ],
    save: jest.fn().mockResolvedValue(undefined),
    markModified: jest.fn(),
  };
  findMeeting.mockResolvedValue(meeting);
  updateMeeting.mockResolvedValue({ modifiedCount: 1 });
});

it('lets anyone currently in the meeting change the shared layout and names them', async () => {
  const res = response();
  await invoke(controller.setLayout, request('participant', 'employee', { layout: 'Together', theme: 'showroom' }), res);
  expect(meeting.experience).toMatchObject({
    layout: 'together', theme: 'showroom', updatedByParticipantId: 'participant', updatedByName: 'Pat Participant',
  });
  expect(meeting.save).toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].data.experience).toMatchObject({
    layout: 'together',
    theme: 'showroom',
    updatedBy: { id: 'participant', name: 'Pat Participant' },
  });

  meeting.participants[1].leftAt = new Date();
  await expect(invoke(controller.setLayout, request('participant', 'admin', { layout: 'classroom' }), response()))
    .rejects.toMatchObject({ statusCode: 403, message: 'Join the meeting before changing the shared layout.' });
  await expect(invoke(controller.setLayout, request('outsider', 'manager', { layout: 'classroom' }), response()))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(invoke(controller.setLayout, request('host', 'employee', { layout: 'arena' }), response()))
    .rejects.toMatchObject({ statusCode: 400 });
});

it('saves room audio policy from any present participant and names them on the broadcast payload', async () => {
  const res = response();
  await invoke(controller.setAudioPolicy, request('participant', 'employee', { noiseCancellation: false, volumeLeveling: true }), res);
  expect(res.json.mock.calls[0][0].data.audio).toMatchObject({
    noiseCancellation: false,
    volumeLeveling: true,
    echoReduction: true,
    echoReductionTiming: 'on-create',
    updatedBy: { id: 'participant', name: 'Pat Participant' },
  });
  expect(res.json.mock.calls[0][0].data.audio.clientAudio.noiseSuppression).toBe(false);
  expect(res.json.mock.calls[0][0].data.audio.clientAudio.volumeLeveling.enabled).toBe(true);

  const echo = response();
  await invoke(controller.setAudioPolicy, request('host', 'employee', { echoReduction: false }), echo);
  expect(echo.json.mock.calls[0][0].data.audio.echoReductionTiming).toBe('next-chime-room');
  expect(echo.json.mock.calls[0][0].data.audio.echoReduction).toBe(false);
  expect(echo.json.mock.calls[0][0].data.audio.updatedBy).toEqual({ id: 'host', name: 'Host Person' });

  await expect(invoke(controller.setAudioPolicy, request('outsider', 'manager', { noiseCancellation: false }), response()))
    .rejects.toMatchObject({ statusCode: 403, message: 'Join the meeting before changing the room audio.' });
});

it('lets a participant raise their own hand and only the host lower someone else', async () => {
  const raised = response();
  await invoke(controller.setHand, request('participant', 'employee', { raised: true }), raised);
  expect(meeting.participants[1].handRaised).toBe(true);
  expect(raised.json.mock.calls[0][0].data).toMatchObject({ participantId: 'participant', raised: true });

  await expect(invoke(controller.setHand, request('participant', 'employee', { raised: false, participantId: 'host' }), response()))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(invoke(controller.setHand, request('host', 'employee', { raised: true, participantId: 'participant' }), response()))
    .rejects.toMatchObject({ statusCode: 400 });

  const lowered = response();
  await invoke(controller.setHand, request('host', 'employee', { raised: false, participantId: 'participant' }), lowered);
  expect(meeting.participants[1].handRaised).toBe(false);
  expect(lowered.json.mock.calls[0][0].data.raised).toBe(false);
});

it('stores a short-lived reaction for people already in the room', async () => {
  const res = response();
  await invoke(controller.sendReaction, request('participant', 'employee', { emoji: '🎉' }), res);
  const reaction = res.json.mock.calls[0][0].data.reaction;
  expect(reaction).toMatchObject({ emoji: '🎉', name: 'Pat Participant', participantId: 'participant', code: 'MEET-1234' });
  expect(updateMeeting).toHaveBeenCalledWith({ _id: 'meeting-1' }, {
    $push: { 'signals.reactions': { $each: [expect.objectContaining({ emoji: '🎉' })], $slice: -12 } },
  });
  meeting.participants = [{ crmUserId: 'host', fullName: 'Host Person' }];
  await expect(invoke(controller.sendReaction, request('participant', 'employee', { emoji: '👍' }), response()))
    .rejects.toMatchObject({ statusCode: 403 });
});

it('lets a present guest, including a deal-link guest, change layout and audio', async () => {
  (verifyGuest as jest.Mock).mockReturnValue({
    guest: true, code: 'MEET-1234', guestId: 'g-deal', name: 'Jane Doe', organizationId: 'org-1',
    dealLink: true, dealLinkNonce: 1,
  });
  meeting.participants.push({ isGuest: true, guestId: 'g-deal', fullName: 'Jane Doe', role: 'participant' });
  const layout = response();
  await invoke(controller.guestSetLayout, { params: { code: 'MEET-1234' }, body: { layout: 'classroom', theme: 'midnight' }, headers: {} }, layout);
  expect(layout.json.mock.calls[0][0].data.experience).toMatchObject({
    layout: 'classroom',
    theme: 'midnight',
    updatedBy: { id: 'guest:g-deal', name: 'Jane Doe' },
  });
  expect(meeting.experience.updatedById).toBeUndefined();

  const audio = response();
  await invoke(controller.guestSetAudioPolicy, { params: { code: 'MEET-1234' }, body: { volumeLeveling: false }, headers: {} }, audio);
  expect(audio.json.mock.calls[0][0].data.audio).toMatchObject({
    volumeLeveling: false,
    updatedBy: { id: 'guest:g-deal', name: 'Jane Doe' },
  });

  meeting.participants.pop();
  await expect(invoke(controller.guestSetLayout, { params: { code: 'MEET-1234' }, body: { layout: 'together' }, headers: {} }, response()))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(invoke(controller.guestSetAudioPolicy, { params: { code: 'MEET-1234' }, body: { echoReduction: false }, headers: {} }, response()))
    .rejects.toMatchObject({ statusCode: 403 });
});

it('lets a guest raise a hand on their own pass', async () => {
  (verifyGuest as jest.Mock).mockReturnValue({
    guest: true, code: 'MEET-1234', guestId: 'g1', name: 'Jane', organizationId: 'org-1',
  });
  meeting.participants.push({ isGuest: true, guestId: 'g1', fullName: 'Jane', role: 'participant' });
  const res = response();
  await invoke(controller.guestSetHand, { params: { code: 'MEET-1234' }, body: { raised: true }, headers: {} }, res);
  expect(res.json.mock.calls[0][0].data).toMatchObject({ participantId: 'guest:g1', raised: true });
});
