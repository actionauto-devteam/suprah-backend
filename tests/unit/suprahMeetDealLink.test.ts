const countDocuments = jest.fn();
const createMeeting = jest.fn();
const findMeetings = jest.fn();
const findOne = jest.fn();
const findOneAndUpdate = jest.fn();
const findDeal = jest.fn();
const findHost = jest.fn();
const contextFromRequest = jest.fn();
const canViewDeal = jest.fn();
const signGuest = jest.fn(() => 'guest-token');
const verifyGuest = jest.fn(() => { throw new Error('no pass'); });
const notifyMeetingCreated = jest.fn();
const deleteChimeAttendee = jest.fn();

jest.mock('../../src/utils/asyncHandler', () => ({ asyncHandler: (handler: unknown) => handler }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { error: jest.fn() } }));
jest.mock('../../src/models/Meeting.model', () => ({
  __esModule: true,
  default: { countDocuments, create: createMeeting, find: findMeetings, findOne, findOneAndUpdate },
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({ __esModule: true, default: { findOne: findDeal } }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { findById: findHost } }));
jest.mock('../../src/services/dealDesk/access', () => ({ contextFromRequest, canViewDeal }));
jest.mock('../../src/services/suprahMeetGuestPass.service', () => ({ signGuest, verifyGuest }));
jest.mock('../../src/services/suprahMeetNotification.service', () => ({ notifyMeetingCreated }));
jest.mock('../../src/services/suprahMeetLifecycle.service', () => ({
  openScheduledMeeting: async (meeting: any) => meeting,
  closeAbandonedMeeting: async (meeting: any) => meeting,
  reconcilePersistedPresence: async (meeting: any) => meeting,
}));
jest.mock('../../src/services/suprahMeetAws.service', () => ({ deleteChimeAttendee }));

import controller from '../../src/controllers/suprahMeetDealLink.controller';

const ORG = '507f1f77bcf86cd799439012';
const HOST = '507f1f77bcf86cd799439011';
const FM = '507f1f77bcf86cd799439013';
const DEAL = '507f1f77bcf86cd799439014';

const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn(), set: jest.fn() });
const invoke = (handler: any, req: any, res: any) => handler(req, res, jest.fn());

const deal = {
  _id: DEAL,
  dealNumber: 42,
  stage: 'in_fi',
  customer: { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com' },
  vehicle: { year: 2022, make: 'Toyota', model: 'Camry', stockNumber: 'A12' },
  fourSquare: { purchaseType: 'finance' },
  analysis: { amountFinanced: 21000 },
  salesperson: { id: HOST, name: 'Sam Sales' },
  financeManager: { id: FM, name: 'Fran Finance' },
  createdBy: { id: HOST, name: 'Sam Sales' },
};

beforeEach(() => {
  jest.clearAllMocks();
  contextFromRequest.mockResolvedValue({
    actor: { id: HOST, name: 'Sam Sales', orgId: ORG, role: 'employee' },
    roles: { isStaff: false },
  });
  canViewDeal.mockReturnValue(true);
  findDeal.mockResolvedValue(deal);
  countDocuments.mockResolvedValue(0);
  notifyMeetingCreated.mockResolvedValue(undefined);
  deleteChimeAttendee.mockResolvedValue(undefined);
  signGuest.mockReturnValue('guest-token');
  verifyGuest.mockImplementation(() => { throw new Error('no pass'); });
});

it('creates a private meeting carrying the deal and an unguessable customer link', async () => {
  let saved: any;
  createMeeting.mockImplementation(async (doc: any) => {
    saved = doc;
    return { ...doc, _id: 'meet-1', toObject() { return { ...doc, _id: 'meet-1' }; } };
  });
  const res: any = response();
  await invoke(controller.create, { params: { id: DEAL }, body: {} }, res);
  expect(res.status).toHaveBeenCalledWith(201);
  expect(saved).toMatchObject({
    organizationId: ORG,
    hostCrmUserId: HOST,
    visibility: 'private',
    roomType: 'standard',
    status: 'scheduled',
    shareActive: true,
    dealLinkNonce: 1,
    invitationNotificationPending: true,
  });
  expect(saved.shareToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(saved.code).toMatch(/^MEET-\d{4}$/);
  expect(saved.invitees.map(String)).toEqual([FM]);
  expect(saved.dealRef).toMatchObject({
    dealNumber: 42, customerName: 'Jane Doe', customerEmail: 'jane@example.com',
    vehicleLabel: '2022 Toyota Camry', amountFinanced: 21000, purchaseType: 'finance',
  });
  const body = res.json.mock.calls[0][0].data.meeting;
  expect(body.share).toMatchObject({ token: saved.shareToken, path: `/meet/d/${saved.shareToken}` });
  expect(body.deal).toMatchObject({ customerName: 'Jane Doe', amountFinanced: 21000, shareActive: true });
  expect(body.roomPath).toBe(`/crm/suprah-meet/room/${saved.code}`);
  expect(notifyMeetingCreated).toHaveBeenCalled();
});

it('does not create a link for someone who cannot view the deal', async () => {
  canViewDeal.mockReturnValue(false);
  await expect(invoke(controller.create, { params: { id: DEAL }, body: {} }, response()))
    .rejects.toMatchObject({ statusCode: 404 });
  expect(createMeeting).not.toHaveBeenCalled();
});

it('lists links for the team and omits a revoked token', async () => {
  const token = 'a'.repeat(43);
  findMeetings.mockReturnValue({
    select: () => ({ sort: () => ({ limit: () => ({ lean: async () => [
      { _id: 'm1', code: 'MEET-1000', title: 'Deal', status: 'scheduled', hostCrmUserId: HOST,
        shareActive: true, shareToken: token, dealRef: { dealId: DEAL, customerName: 'Jane Doe', customerEmail: 'jane@example.com', amountFinanced: 1 }, createdAt: new Date() },
      { _id: 'm2', code: 'MEET-1001', title: 'Old', status: 'ended', hostCrmUserId: HOST,
        shareActive: false, dealRef: { dealId: DEAL, customerName: 'Jane Doe' }, createdAt: new Date() },
    ] }) }) }),
  });
  const res: any = response();
  await invoke(controller.list, { params: { id: DEAL } }, res);
  const [open, closed] = res.json.mock.calls[0][0].data.meetings;
  expect(open.share.token).toBe(token);
  expect(open.deal.customerEmail).toBe('jane@example.com');
  expect(closed.share).toBeNull();
});

it('revokes the token, drops customer sessions, and tells the room', async () => {
  const meeting = {
    _id: 'meet-1', code: 'MEET-2222', organizationId: ORG, hostCrmUserId: HOST, title: 'Deal',
    status: 'live', shareActive: true, dealLinkNonce: 1, chimeMeetingId: 'chime-1',
    dealRef: { dealId: DEAL, customerName: 'Jane Doe' },
    participants: [
      { crmUserId: HOST, fullName: 'Sam', role: 'host', toObject() { return { crmUserId: HOST, fullName: 'Sam', role: 'host' }; } },
      { isGuest: true, guestId: 'g1', fullName: 'Jane', sessions: [{ attendeeId: 'att-1' }], toObject() { return { isGuest: true, guestId: 'g1', fullName: 'Jane', sessions: [{ attendeeId: 'att-1' }] }; } },
    ],
  };
  findOne.mockResolvedValue(meeting);
  findOneAndUpdate.mockImplementation(async (_q: any, update: any) => ({
    ...meeting, ...update.$set, shareToken: undefined,
    toObject() { return { ...meeting, ...update.$set }; },
  }));
  const res: any = response();
  await invoke(controller.revoke, { params: { id: DEAL, code: 'meet-2222' } }, res);
  expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ code: 'MEET-2222', 'dealRef.dealId': DEAL }));
  expect(findOneAndUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ shareActive: true }),
    expect.objectContaining({ $unset: { shareToken: '' }, $set: expect.objectContaining({ shareActive: false, dealLinkNonce: 2 }) }),
    { new: true },
  );
  expect(deleteChimeAttendee).toHaveBeenCalledWith('chime-1', 'att-1');
  expect(res.json.mock.calls[0][0].data.meeting.share).toBeNull();
  const guests = findOneAndUpdate.mock.calls[0][1].$set.participants.filter((person: any) => person.isGuest);
  expect(guests[0].sessions).toEqual([]);
  expect(guests[0].leftAt).toBeInstanceOf(Date);
});

it('previews a link without price or email and admits a named guest', async () => {
  const token = 'b'.repeat(43);
  const meeting = {
    _id: 'meet-1', code: 'MEET-3333', organizationId: ORG, hostCrmUserId: HOST, title: 'Deal #42 — Jane Doe',
    status: 'scheduled', shareActive: true, dealLinkNonce: 4, chimeMeetingId: undefined,
    dealRef: {
      dealId: DEAL, dealNumber: 42, customerName: 'Jane Doe', customerEmail: 'jane@example.com',
      vehicleLabel: '2022 Toyota Camry', purchaseType: 'finance', amountFinanced: 21000,
    },
    participants: [],
  };
  findOne.mockImplementation(async (query: any) => (query.shareToken === token && query.shareActive ? meeting : null));
  findHost.mockReturnValue({ select: () => ({ lean: async () => ({ fullName: 'Sam Sales' }) }) });

  await expect(invoke(controller.preview, { params: { token: 'nope' } }, response()))
    .rejects.toMatchObject({ statusCode: 404 });
  expect(findOne).not.toHaveBeenCalled();

  const preview: any = response();
  await invoke(controller.preview, { params: { token } }, preview);
  const shown = preview.json.mock.calls[0][0].data;
  expect(shown).toMatchObject({
    title: 'Deal #42 — Jane Doe', code: 'MEET-3333', hostName: 'Sam Sales', status: 'scheduled', live: false,
  });
  expect(shown.deal).toEqual({
    id: DEAL, dealNumber: 42, customerName: 'Jane Doe', vehicleLabel: '2022 Toyota Camry', purchaseType: 'finance',
  });
  expect(JSON.stringify(shown)).not.toContain('jane@example.com');
  expect(JSON.stringify(shown)).not.toContain('21000');

  const admitted: any = response();
  await invoke(controller.guestRequest, { params: { token }, body: { name: 'Jane Doe', email: 'jane@example.com' }, headers: {} }, admitted);
  expect(signGuest).toHaveBeenCalledWith(expect.objectContaining({
    code: 'MEET-3333', dealLink: true, dealLinkNonce: 4, name: 'Jane Doe', organizationId: ORG,
  }));
  expect(admitted.json.mock.calls[0][0].data).toMatchObject({ admitted: true, guestToken: 'guest-token', code: 'MEET-3333' });
  expect(admitted.json.mock.calls[0][0].data.deal.amountFinanced).toBeUndefined();
});
