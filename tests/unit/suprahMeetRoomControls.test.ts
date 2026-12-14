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

it('lets only the host change the shared layout and theme', async () => {
  await expect(invoke(controller.setLayout, request('participant', 'admin', { layout: 'together' }), response()))
    .rejects.toMatchObject({ statusCode: 403 });
  const res = response();
  await invoke(controller.setLayout, request('host', 'employee', { layout: 'Classroom', theme: 'showroom' }), res);
  expect(meeting.experience).toMatchObject({ layout: 'classroom', theme: 'showroom', updatedByName: 'Host Person' });
  expect(meeting.save).toHaveBeenCalled();
  expect(res.json.mock.calls[0][0].data.experience).toMatchObject({ layout: 'classroom', theme: 'showroom' });
  await expect(invoke(controller.setLayout, request('host', 'employee', { layout: 'arena' }), response()))
    .rejects.toMatchObject({ statusCode: 400 });
});

it('saves room audio policy and reports when echo reduction waits for the next media room', async () => {
  const res = response();
  await invoke(controller.setAudioPolicy, request('host', 'employee', { noiseCancellation: false, volumeLeveling: true }), res);
  expect(res.json.mock.calls[0][0].data.audio).toMatchObject({
    noiseCancellation: false,
    volumeLeveling: true,
    echoReduction: true,
    echoReductionTiming: 'on-create',
  });
  expect(res.json.mock.calls[0][0].data.audio.clientAudio.noiseSuppression).toBe(false);
  expect(res.json.mock.calls[0][0].data.audio.clientAudio.volumeLeveling.enabled).toBe(true);

  const echo = response();
  await invoke(controller.setAudioPolicy, request('host', 'employee', { echoReduction: false }), echo);
  expect(echo.json.mock.calls[0][0].data.audio.echoReductionTiming).toBe('next-chime-room');
  expect(echo.json.mock.calls[0][0].data.audio.echoReduction).toBe(false);

  await expect(invoke(controller.setAudioPolicy, request('participant', 'manager', { noiseCancellation: false }), response()))
    .rejects.toMatchObject({ statusCode: 403 });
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

it('lets a guest raise a hand on their own pass', async () => {
  (verifyGuest as jest.Mock).mockReturnValue({
    guest: true, code: 'MEET-1234', guestId: 'g1', name: 'Jane', organizationId: 'org-1',
  });
  meeting.participants.push({ isGuest: true, guestId: 'g1', fullName: 'Jane', role: 'participant' });
  const res = response();
  await invoke(controller.guestSetHand, { params: { code: 'MEET-1234' }, body: { raised: true }, headers: {} }, res);
  expect(res.json.mock.calls[0][0].data).toMatchObject({ participantId: 'guest:g1', raised: true });
});
