/**
 * Batch 2026-12-11: where a customer appointment happens. Staff pick a store
 * (its Online booking address goes to the customer), a Suprah Meet room (made
 * on save, link in the email and texts), or type another address.
 */
const appointmentFindOne = jest.fn();
const appointmentUpdateOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
const appointmentCreate = jest.fn();
const meetingFindOne = jest.fn();
const meetingFindOneAndUpdate = jest.fn();
const meetingCreate = jest.fn();
const meetingDeleteMany = jest.fn().mockResolvedValue({ deletedCount: 1 });
const crmUserExists = jest.fn();
const crmUserFindById = jest.fn();
const crmUserFindOne = jest.fn();
const userFindById = jest.fn();
const bookingLinkFindOne = jest.fn();
const bookingSettingsView = jest.fn();
const storeCodeForLead = jest.fn().mockResolvedValue(null);
const feedbackPageBase = jest.fn();
const recordAppointmentHistory = jest.fn().mockResolvedValue(undefined);
const loggerError = jest.fn();
const vehicleFind = jest.fn();
const leadFind = jest.fn();
const sendAutomatedSms = jest.fn();
const notifyCustomerOfReschedule = jest.fn();
const sendAppointmentUpdate = jest.fn().mockResolvedValue(undefined);

jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: { findOne: appointmentFindOne, findById: (id: string) => appointmentFindOne({ _id: id }), updateOne: appointmentUpdateOne, create: appointmentCreate },
}));
jest.mock('../../src/models/Meeting.model', () => ({
  __esModule: true,
  default: { findOne: meetingFindOne, findOneAndUpdate: meetingFindOneAndUpdate, create: meetingCreate, deleteMany: meetingDeleteMany },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { exists: crmUserExists, findById: crmUserFindById, findOne: crmUserFindOne },
}));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findById: userFindById } }));
jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { find: leadFind, findOne: jest.fn(), updateOne: jest.fn(), findOneAndUpdate: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../../src/models/Vehicle.model', () => ({ __esModule: true, default: { find: vehicleFind, findOne: jest.fn() } }));
jest.mock('../../src/models/BookingLink.model', () => ({ __esModule: true, default: { findOne: bookingLinkFindOne } }));
jest.mock('../../src/services/onlineBooking.service', () => ({
  bookingSettingsView,
  storeCodeForLead,
  createAppointmentBookingLink: jest.fn(),
  mapsUrl: (address: string) => `https://maps.example/?q=${encodeURIComponent(address)}`,
}));
jest.mock('../../src/services/customerFeedback.service', () => ({ feedbackPageBase }));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { error: loggerError, info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/appointmentHistory.service', () => ({
  ...jest.requireActual('../../src/services/appointmentHistory.service'),
  recordAppointmentHistory,
}));
jest.mock('../../src/services/contactRestriction.service', () => ({
  ...jest.requireActual('../../src/services/contactRestriction.service'),
  checkContactForSend: jest.fn(async () => ({ status: 'allowed' })),
}));
jest.mock('../../src/services/googleCalendar.service', () => ({
  __esModule: true,
  default: { syncAppointmentToGoogleCalendar: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../src/services/notification.service', () => ({
  __esModule: true,
  default: { createNotification: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendAppointmentInvitation: jest.fn().mockResolvedValue(undefined), sendAppointmentUpdate },
}));
jest.mock('../../src/services/customerbooking.service', () => ({
  __esModule: true,
  default: { updateBookingHistory: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ getSocketIO: jest.fn(), emitToOrg: jest.fn() }));
jest.mock('../../src/services/communication.service', () => ({
  notifyCustomerOfReschedule: (...args: unknown[]) => notifyCustomerOfReschedule(...args),
  isSmsOptedOut: jest.fn().mockResolvedValue(false),
  sendAutomatedSms: (...args: unknown[]) => sendAutomatedSms(...args),
}));

import appointmentService from '../../src/services/appointment.service';
import {
  MEET_ROOM_LOCATION,
  appointmentStoreOptions,
  meetGuestUrl,
  refreshAppointmentMeetRoom,
  resolveAppointmentStore,
  storeLocationText,
  syncAppointmentMeetRoom,
  takePlaceRequest,
} from '../../src/services/appointmentPlace.service';
import { appointmentTextFacts } from '../../src/services/appointmentTexts.service';
import { buildBookedText, buildDayBeforeText, buildPlaceChangeText, buildSoonText, type AppointmentTextFacts } from '../../src/utils/appointmentText';

const ORG = '64b000000000000000000001';
const STAFF = '64b000000000000000000002';
const REP = '64b000000000000000000003';
const SITE = 'https://app.example.com';
const STORES = [
  { code: 'orem', name: 'Orem', address: '123 State St, Orem, UT 84057', ready: true },
  { code: 'lehi', name: 'Lehi', address: '', ready: false },
];

const chain = (value: unknown) => {
  const query: any = {};
  for (const step of ['sort', 'select', 'lean', 'limit']) query[step] = jest.fn(() => query);
  query.then = (resolve: any, reject: any) => Promise.resolve(value).then(resolve, reject);
  return query;
};

const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

function bookingData(overrides: Record<string, any> = {}) {
  const start = inDays(2);
  return {
    title: 'Test drive with Alex',
    startTime: start,
    endTime: new Date(start.getTime() + 60 * 60 * 1000),
    type: 'test-drive',
    entryType: 'appointment',
    participants: [],
    location: '',
    customerBooking: { isCustomerBooking: true, firstName: 'Alex', lastName: 'Lee', email: '', phone: '+18015550142' },
    ...overrides,
  } as any;
}

function savedAppointment(overrides: Record<string, any> = {}) {
  const appointment: any = {
    _id: '64b0000000000000000000aa',
    organizationId: ORG,
    status: 'scheduled',
    entryType: 'appointment',
    type: 'video',
    title: 'Video call with Alex',
    startTime: inDays(3),
    endTime: new Date(inDays(3).getTime() + 60 * 60 * 1000),
    createdBy: { _id: STAFF },
    createdByModel: 'CrmUser',
    participants: [STAFF],
    guestEmails: [],
    statusHistory: [],
    reminderSent: false,
    ...overrides,
  };
  appointment.save = jest.fn().mockResolvedValue(undefined);
  appointment.populate = jest.fn().mockResolvedValue(appointment);
  return appointment;
}

beforeEach(() => {
  jest.clearAllMocks();
  feedbackPageBase.mockReturnValue(SITE);
  bookingSettingsView.mockResolvedValue({ stores: STORES });
  crmUserExists.mockResolvedValue({ _id: STAFF });
  crmUserFindById.mockReturnValue(chain({ fullName: 'Sam Staff', email: 'sam@example.com' }));
  crmUserFindOne.mockImplementation((filter: any) => chain({ _id: filter._id }));
  userFindById.mockReturnValue(chain(null));
  appointmentFindOne.mockReturnValue(chain(null));
  appointmentCreate.mockImplementation(async (doc: any) => savedAppointment(doc));
  meetingFindOne.mockReturnValue(chain(null));
  meetingCreate.mockImplementation(async (doc: any) => ({ ...doc }));
  bookingLinkFindOne.mockReturnValue(chain(null));
  vehicleFind.mockReturnValue(chain([]));
  leadFind.mockReturnValue(chain([]));
  sendAutomatedSms.mockResolvedValue(true);
  notifyCustomerOfReschedule.mockResolvedValue(true);
});

describe('picking a place on the Schedule form', () => {
  it('takes the place fields out of what the browser sends', () => {
    const { rest, storeCode, wantsRoom, typedAddress } = takePlaceRequest({
      title: 'Visit', storeCode: 'orem', generateMeetingRoom: true, meetingRoomCode: 'MEET-11111111', locationTyped: true,
    });
    expect(rest).toEqual({ title: 'Visit' });
    expect(storeCode).toBe('orem');
    expect(wantsRoom).toBe(true);
    expect(typedAddress).toBe(true);
    expect(takePlaceRequest({ generateMeetingRoom: 'true', locationTyped: 'true' })).toMatchObject({ wantsRoom: false, typedAddress: false });
  });

  it('lists the stores with their saved address, blank when none is saved', async () => {
    await expect(appointmentStoreOptions(ORG)).resolves.toEqual([
      { code: 'orem', name: 'Orem', address: '123 State St, Orem, UT 84057' },
      { code: 'lehi', name: 'Lehi', address: '' },
    ]);
  });

  it('saves the store name and its full address as the location', async () => {
    await expect(resolveAppointmentStore(ORG, ' OREM ')).resolves.toEqual({
      storeCode: 'orem',
      location: 'Orem, 123 State St, Orem, UT 84057',
    });
    expect(storeLocationText({ name: 'Lehi', address: '' })).toBe('Lehi');
    expect(storeLocationText({ name: 'X', address: 'y'.repeat(400) })).toHaveLength(300);
  });

  it('refuses a missing or unknown store', async () => {
    await expect(resolveAppointmentStore(ORG, '')).rejects.toMatchObject({ statusCode: 400 });
    await expect(resolveAppointmentStore(ORG, { $ne: null })).rejects.toMatchObject({ statusCode: 400 });
    await expect(resolveAppointmentStore(ORG, 'provo')).rejects.toMatchObject({
      statusCode: 400,
      message: "That store isn't available anymore. Pick another location.",
    });
  });
});

describe('making an appointment', () => {
  it('saves the picked store and its address instead of what was typed', async () => {
    await appointmentService.createAppointment(STAFF, ORG, bookingData({ storeCode: 'orem', location: 'typed text' }));
    const saved = appointmentCreate.mock.calls[0][0];
    expect(saved.location).toBe('Orem, 123 State St, Orem, UT 84057');
    expect(saved.storeCode).toBe('orem');
    expect(saved.meetingRoomCode).toBeUndefined();
    expect(meetingCreate).not.toHaveBeenCalled();
  });

  it('keeps a typed address as before when no store or room is picked', async () => {
    await appointmentService.createAppointment(STAFF, ORG, bookingData({ location: '500 Main St, Provo' }));
    const saved = appointmentCreate.mock.calls[0][0];
    expect(saved.location).toBe('500 Main St, Provo');
    expect(saved.storeCode).toBeUndefined();
    expect(saved.locationTyped).toBeUndefined();
    expect(meetingFindOne).not.toHaveBeenCalled();
  });

  it('marks an Other address so the texts send it', async () => {
    await appointmentService.createAppointment(STAFF, ORG, bookingData({ location: '500 Main St, Provo', locationTyped: true }));
    expect(appointmentCreate.mock.calls[0][0]).toMatchObject({ location: '500 Main St, Provo', locationTyped: true });
  });

  it('does not mark an empty address, a store or a room as typed', async () => {
    await appointmentService.createAppointment(STAFF, ORG, bookingData({ location: '  ', locationTyped: true }));
    await appointmentService.createAppointment(STAFF, ORG, bookingData({ storeCode: 'orem', location: 'typed', locationTyped: true }));
    await appointmentService.createAppointment(STAFF, ORG, bookingData({ generateMeetingRoom: true, location: 'typed', locationTyped: true }));
    for (const [saved] of appointmentCreate.mock.calls) expect(saved.locationTyped).toBeUndefined();
  });

  it('does not save an unknown store', async () => {
    await expect(appointmentService.createAppointment(STAFF, ORG, bookingData({ storeCode: 'provo' })))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(appointmentCreate).not.toHaveBeenCalled();
  });

  it('makes a private Suprah Meet room and saves its guest link', async () => {
    await appointmentService.createAppointment(STAFF, ORG, bookingData({
      generateMeetingRoom: true,
      type: 'in-person',
      location: 'typed text',
      meetingLink: 'https://elsewhere.example/call',
      meetingRoomCode: 'MEET-00000001',
    }));
    const room = meetingCreate.mock.calls[0][0];
    const saved = appointmentCreate.mock.calls[0][0];
    expect(room).toMatchObject({
      organizationId: ORG,
      visibility: 'private',
      status: 'scheduled',
      inviteAll: false,
      invitationNotificationPending: false,
      calendarSourceId: `appointment:${String(saved._id)}`,
    });
    expect(String(room.hostCrmUserId)).toBe(STAFF);
    expect(room.code).toMatch(/^MEET-\d{8}$/);
    expect(saved).toMatchObject({
      type: 'video',
      location: MEET_ROOM_LOCATION,
      meetingRoomCode: room.code,
      meetingLink: `${SITE}/meet/${room.code}`,
    });
  });

  it('lets the salesperson host the room when one is chosen', async () => {
    const appointmentHistory = jest.requireMock('../../src/services/appointmentHistory.service');
    const resolveSalesperson = jest.spyOn(appointmentHistory, 'resolveSalesperson')
      .mockResolvedValue({ userId: REP, crmUserId: REP, name: 'Riley Rep' });
    const available = jest.spyOn(appointmentHistory, 'assertSalespersonAvailable').mockResolvedValue(undefined);
    try {
      await appointmentService.createAppointment(STAFF, ORG, bookingData({ generateMeetingRoom: true, salespersonUserId: REP }));
      expect(String(meetingCreate.mock.calls[0][0].hostCrmUserId)).toBe(REP);
    } finally {
      resolveSalesperson.mockRestore();
      available.mockRestore();
    }
  });

  it('refuses a store and a room together', async () => {
    await expect(appointmentService.createAppointment(STAFF, ORG, bookingData({ storeCode: 'orem', generateMeetingRoom: true })))
      .rejects.toMatchObject({ statusCode: 400, message: 'Choose either a store or a Suprah Meet room.' });
    expect(meetingCreate).not.toHaveBeenCalled();
  });

  it('lets only team members make a room', async () => {
    crmUserExists.mockResolvedValue(null);
    await expect(appointmentService.createAppointment(STAFF, ORG, bookingData({ generateMeetingRoom: true })))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(meetingCreate).not.toHaveBeenCalled();
    expect(appointmentCreate).not.toHaveBeenCalled();
  });

  it('removes the new room when the appointment cannot be saved', async () => {
    appointmentCreate.mockRejectedValueOnce(new Error('save failed'));
    await expect(appointmentService.createAppointment(STAFF, ORG, bookingData({ generateMeetingRoom: true })))
      .rejects.toThrow('save failed');
    const scope = meetingCreate.mock.calls[0][0];
    expect(meetingDeleteMany).toHaveBeenCalledWith({
      organizationId: ORG,
      calendarSourceId: scope.calendarSourceId,
      status: 'scheduled',
    });
  });
});

describe('the Suprah Meet room', () => {
  it('does nothing for an appointment without a room', async () => {
    await expect(syncAppointmentMeetRoom(savedAppointment())).resolves.toBeNull();
    expect(meetingFindOne).not.toHaveBeenCalled();
  });

  it('removes the room when the appointment is cancelled', async () => {
    const appointment = savedAppointment({ status: 'cancelled', meetingRoomCode: 'MEET-12345678' });
    await expect(syncAppointmentMeetRoom(appointment)).resolves.toBeNull();
    expect(meetingDeleteMany).toHaveBeenCalledWith({
      organizationId: ORG, calendarSourceId: `appointment:${appointment._id}`, status: 'scheduled',
    });
  });

  it('moves the room with the appointment and resets its reminder', async () => {
    const appointment = savedAppointment({ meetingRoomCode: 'MEET-12345678' });
    meetingFindOne.mockReturnValue(chain({
      _id: 'room-1', code: 'MEET-12345678', status: 'scheduled', scheduledAt: inDays(1), hostCrmUserId: STAFF,
    }));
    meetingFindOneAndUpdate.mockImplementation(async (_filter: any, update: any) => ({ code: 'MEET-12345678', ...update.$set }));
    await expect(syncAppointmentMeetRoom(appointment)).resolves.toEqual({ code: 'MEET-12345678', url: `${SITE}/meet/MEET-12345678` });
    const [filter, update] = meetingFindOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'room-1', status: 'scheduled' });
    expect(update.$set.scheduledAt).toEqual(new Date(appointment.startTime));
    expect(update.$set.reminderSentAt).toBeNull();
  });

  it('tries another room code when one is taken', async () => {
    meetingCreate.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 11000 }));
    const room = await syncAppointmentMeetRoom(savedAppointment(), { create: true });
    expect(meetingCreate).toHaveBeenCalledTimes(2);
    expect(room?.url).toBe(`${SITE}/meet/${room?.code}`);
  });

  it('needs the website address and a team member to let the customer in', async () => {
    feedbackPageBase.mockReturnValue(null);
    await expect(syncAppointmentMeetRoom(savedAppointment(), { create: true })).rejects.toMatchObject({ statusCode: 500 });
    feedbackPageBase.mockReturnValue(SITE);
    crmUserFindOne.mockImplementation(() => chain(null));
    await expect(syncAppointmentMeetRoom(savedAppointment(), { create: true })).rejects.toMatchObject({ statusCode: 400 });
    expect(meetingCreate).not.toHaveBeenCalled();
  });

  it('does not make a room for a time that has passed', async () => {
    await expect(syncAppointmentMeetRoom(savedAppointment({ startTime: inDays(-1) }), { create: true })).resolves.toBeNull();
    expect(meetingCreate).not.toHaveBeenCalled();
  });

  it('saves the new link when the room had to be made again', async () => {
    const appointment = savedAppointment({ meetingRoomCode: 'MEET-12345678', meetingLink: `${SITE}/meet/MEET-12345678` });
    await refreshAppointmentMeetRoom(appointment);
    const code = meetingCreate.mock.calls[0][0].code;
    expect(appointmentUpdateOne).toHaveBeenCalledWith(
      { _id: appointment._id },
      { $set: { meetingRoomCode: code, meetingLink: `${SITE}/meet/${code}` } },
      { timestamps: false },
    );
  });

  it('never fails the edit when the room cannot be updated', async () => {
    meetingFindOne.mockImplementation(() => { throw new Error('database down'); });
    await expect(refreshAppointmentMeetRoom(savedAppointment({ meetingRoomCode: 'MEET-12345678' }))).resolves.toBeUndefined();
    expect(loggerError).toHaveBeenCalled();
  });

  it('builds the guest link from the website address', () => {
    expect(meetGuestUrl('MEET-12345678')).toBe(`${SITE}/meet/MEET-12345678`);
    feedbackPageBase.mockReturnValue(null);
    expect(meetGuestUrl('MEET-12345678')).toBeNull();
  });
});

describe('editing an appointment', () => {
  const edit = (appointment: any, changes: Record<string, any>) => {
    appointmentFindOne.mockReturnValueOnce({ populate: jest.fn().mockResolvedValue(appointment) });
    crmUserExists.mockResolvedValue(null);
    return appointmentService.updateAppointment(String(appointment._id), ORG, STAFF, changes as any);
  };

  it('unlinks the store when a different address is typed', async () => {
    const appointment = savedAppointment({ type: 'test-drive', storeCode: 'orem', location: 'Orem, 123 State St, Orem, UT 84057' });
    await edit(appointment, { location: '500 Main St, Provo', locationTyped: true });
    expect(appointment.storeCode).toBeUndefined();
    expect(appointment.location).toBe('500 Main St, Provo');
    expect(appointment.locationTyped).toBe(true);
  });

  it('keeps the store when the same address is sent back', async () => {
    const appointment = savedAppointment({ type: 'test-drive', storeCode: 'orem', location: 'Orem, 123 State St, Orem, UT 84057' });
    await edit(appointment, { location: 'Orem, 123 State St, Orem, UT 84057', notes: 'Bring keys', locationTyped: true });
    expect(appointment.storeCode).toBe('orem');
    expect(appointment.locationTyped).toBeUndefined();
  });

  it('removes the room when its link is replaced', async () => {
    const appointment = savedAppointment({ meetingRoomCode: 'MEET-12345678', meetingLink: `${SITE}/meet/MEET-12345678` });
    await edit(appointment, { meetingLink: 'https://elsewhere.example/call' });
    expect(appointment.meetingRoomCode).toBeUndefined();
    expect(appointment.meetingLink).toBe('https://elsewhere.example/call');
    expect(meetingDeleteMany).toHaveBeenCalled();
    expect(meetingCreate).not.toHaveBeenCalled();
  });

  it('removes the room and its link when the visit is no longer a video call', async () => {
    const appointment = savedAppointment({ meetingRoomCode: 'MEET-12345678', meetingLink: `${SITE}/meet/MEET-12345678` });
    await edit(appointment, { type: 'in-person', meetingLink: `${SITE}/meet/MEET-12345678` });
    expect(appointment.meetingRoomCode).toBeUndefined();
    expect(appointment.meetingLink).toBeUndefined();
    expect(meetingDeleteMany).toHaveBeenCalled();
  });

  it('keeps the room in step when other details change', async () => {
    const appointment = savedAppointment({ meetingRoomCode: 'MEET-12345678', meetingLink: `${SITE}/meet/MEET-12345678` });
    meetingFindOne.mockReturnValue(chain({
      _id: 'room-1', code: 'MEET-12345678', status: 'scheduled', scheduledAt: new Date(appointment.startTime), hostCrmUserId: STAFF,
    }));
    meetingFindOneAndUpdate.mockResolvedValue({ code: 'MEET-12345678' });
    await edit(appointment, { title: 'Video call with Alex Lee' });
    expect(meetingFindOneAndUpdate.mock.calls[0][1].$set.title).toBe('Video call with Alex Lee');
    expect(meetingDeleteMany).not.toHaveBeenCalled();
    expect(appointment.meetingRoomCode).toBe('MEET-12345678');
  });
});

describe('moving an appointment to another address (2026-12-15)', () => {
  const OREM = 'Orem, 123 State St, Orem, UT 84057';
  const visit = (overrides: Record<string, any> = {}) => savedAppointment({
    type: 'test-drive', storeCode: 'orem', location: OREM,
    customerBooking: { isCustomerBooking: true, firstName: 'Alex', lastName: 'Lee', email: '', phone: '+18015550142' },
    ...overrides,
  });
  const edit = async (appointment: any, changes: Record<string, any>, options: Record<string, any> = { staffEditor: true }) => {
    appointmentFindOne.mockImplementation((filter: any) => (filter.organizationId
      ? { populate: jest.fn().mockResolvedValue(appointment) }
      : chain(appointment)));
    crmUserExists.mockResolvedValue(null);
    await appointmentService.updateAppointment(String(appointment._id), ORG, STAFF, changes as any, options);
    // The text goes out in the background.
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const texts = () => sendAutomatedSms.mock.calls.map(([message]) => message.body);

  it('saves the picked store with its Online booking address and texts the customer', async () => {
    const appointment = visit({ storeCode: undefined, location: '500 Main St, Provo', locationTyped: true });
    await edit(appointment, { storeCode: 'orem', location: 'typed by the browser' });
    expect(appointment).toMatchObject({ storeCode: 'orem', location: OREM, locationTyped: undefined });
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatch(/^Hi Alex, your test drive on .* has a new address\.\nAddress: Orem, 123 State St, Orem, UT 84057\nDirections: https:\/\/maps\.example\/.*\nReply STOP to opt out\.$/);
  });

  it('texts a typed address', async () => {
    const appointment = visit();
    await edit(appointment, { location: '500 Main St, Provo', locationTyped: true });
    expect(appointment).toMatchObject({ storeCode: undefined, location: '500 Main St, Provo', locationTyped: true });
    expect(texts()[0]).toContain('Address: 500 Main St, Provo\nDirections: ');
  });

  it('refuses a store that is not one of the dealership\'s, and saves nothing', async () => {
    const appointment = visit();
    await expect(edit(appointment, { storeCode: 'elsewhere' })).rejects.toMatchObject({ statusCode: 400 });
    expect(appointment.save).not.toHaveBeenCalled();
  });

  it.each([
    ['the address is the same', {}, { location: `  ${OREM} ` }],
    ['the same store is picked again', {}, { storeCode: 'orem' }],
    ['only other details change', {}, { notes: 'Bring keys' }],
    ['it is a phone call', { type: 'phone' }, { location: '500 Main St', locationTyped: true }],
    ['it was cancelled', { status: 'cancelled' }, { location: '500 Main St', locationTyped: true }],
    ['it already started', { startTime: new Date(Date.now() - 60_000) }, { location: '500 Main St', locationTyped: true }],
    ['there is no phone number', { customerBooking: { isCustomerBooking: true, firstName: 'Alex', lastName: 'Lee', email: 'a@b.co', phone: '' } }, { location: '500 Main St', locationTyped: true }],
    ['it is a meeting without a customer', { customerBooking: undefined }, { location: '500 Main St', locationTyped: true }],
  ])('sends nothing when %s', async (_why, overrides, changes) => {
    await edit(visit(overrides), changes);
    expect(sendAutomatedSms).not.toHaveBeenCalled();
  });

  it('only texts for edits made by staff', async () => {
    await edit(visit(), { location: '500 Main St, Provo', locationTyped: true }, {});
    expect(sendAutomatedSms).not.toHaveBeenCalled();
  });

  it('puts the new time and the new address in one text', async () => {
    const start = inDays(5);
    await edit(visit(), { storeCode: 'lehi', startTime: start, endTime: new Date(start.getTime() + 3_600_000) });
    expect(sendAutomatedSms).not.toHaveBeenCalled();
    expect(notifyCustomerOfReschedule).toHaveBeenCalledTimes(1);
    expect(notifyCustomerOfReschedule.mock.calls[0][1]).toEqual({ newPlace: 'Address: Lehi' });
    const { buildRescheduleNoticeMessage } = jest.requireActual('../../src/services/communication.service');
    expect(buildRescheduleNoticeMessage('Orem Auto', 'Alex', 'Fri, Dec 18 at 3:00 PM', 'Address: Lehi')).toBe(
      'Hi Alex, this is Orem Auto. Your appointment has been moved to Fri, Dec 18 at 3:00 PM and has a new address.\nAddress: Lehi\nReply STOP to opt out.',
    );
    expect(buildRescheduleNoticeMessage('Orem Auto', 'Alex', 'Fri, Dec 18 at 3:00 PM')).toBe(
      'Hi Alex, this is Orem Auto. Your appointment has been moved to Fri, Dec 18 at 3:00 PM. Reply STOP to opt out.',
    );
  });

  it('still saves the edit when the address text fails', async () => {
    sendAutomatedSms.mockRejectedValue(new Error('text service down'));
    const appointment = visit();
    await edit(appointment, { location: '500 Main St, Provo', locationTyped: true });
    expect(appointment.save).toHaveBeenCalledTimes(1);
  });

  it('words a first address and a new rep in the same text', () => {
    const facts: AppointmentTextFacts = {
      firstName: '', visit: 'Test drive', start: new Date('2026-12-18T22:00:00.000Z'), vehicleName: '', vinTail: '', moreVehicles: 0,
      storeName: 'Lehi', address: '', directionsUrl: null, repFirstName: 'Maria',
    };
    expect(buildPlaceChangeText(facts, { first: true, newRep: true })).toBe(
      'Hi, here is the address for your test drive on Fri, Dec 18 at 3:00 PM.\nAddress: Lehi\nMaria will be helping you now.\nReply STOP to opt out.',
    );
  });
});

describe('changing an appointment\'s cars (2026-12-15)', () => {
  const CIVIC = '64b0000000000000000000c1';
  const CAMRY = '64b0000000000000000000c2';
  const INVENTORY = [
    { _id: CIVIC, organizationId: ORG, year: 2022, make: 'Honda', modelName: 'Civic', stockNumber: 'M1', vin: '1hgcv1f34na123456', dealerCity: 'Orem', dealerState: 'UT', dealerZip: '84057' },
    { _id: CAMRY, organizationId: ORG, year: 2023, make: 'Toyota', modelName: 'Camry', stockNumber: 'M2', vin: '4t1b11hk5ku654321' },
    { _id: '64b0000000000000000000c3', organizationId: 'another-dealership', year: 2020, make: 'Ford', modelName: 'F-150' },
  ];
  const edit = async (appointment: any, changes: Record<string, any>) => {
    vehicleFind.mockImplementation((filter: any) => chain(INVENTORY.filter((car) => filter.organizationId === car.organizationId && filter._id.$in.includes(car._id))));
    appointmentFindOne.mockReturnValueOnce({ populate: jest.fn().mockResolvedValue(appointment) });
    crmUserExists.mockResolvedValue(null);
    userFindById.mockReturnValue(chain({ name: 'Sam Staff', email: 'sam@example.com' }));
    await appointmentService.updateAppointment(String(appointment._id), ORG, STAFF, changes as any, { staffEditor: true });
    return recordAppointmentHistory.mock.calls[0][3];
  };
  const visit = (overrides: Record<string, any> = {}) => savedAppointment({
    type: 'test-drive', vehicleIds: [CIVIC],
    customerBooking: { isCustomerBooking: true, firstName: 'Alex', lastName: 'Lee', email: 'alex@example.com', phone: '' },
    ...overrides,
  });

  it('saves another car and writes both names in the history', async () => {
    const appointment = visit();
    const changes = await edit(appointment, { vehicleIds: [CAMRY, CAMRY] });
    expect(appointment.vehicleIds.map(String)).toEqual([CAMRY]);
    expect(appointment.vehicleId).toBeUndefined();
    expect(changes).toEqual([{ field: 'cars', label: 'Vehicle', from: '2022 Honda Civic', to: '2023 Toyota Camry' }]);
    expect(sendAppointmentUpdate).toHaveBeenCalledTimes(1);
  });

  it('keeps a website test drive\'s own car field in step, and can remove every car', async () => {
    const appointment = visit({ vehicleIds: [], vehicleId: CIVIC });
    await edit(appointment, { vehicleIds: [CAMRY] });
    expect(String(appointment.vehicleId)).toBe(CAMRY);
    recordAppointmentHistory.mockClear();
    await edit(appointment, { vehicleIds: [] });
    expect(appointment.vehicleIds).toEqual([]);
    expect(appointment.vehicleId).toBeUndefined();
  });

  it.each([
    ['another dealership\'s car', ['64b0000000000000000000c3']],
    ['something that is not a car', ['x']],
    ['a query instead of a list', { $ne: null }],
    ['too many cars', Array.from({ length: 31 }, (_, index) => `64b00000000000000000${String(index).padStart(4, '0')}`)],
  ])('refuses %s', async (_what, vehicleIds) => {
    const appointment = visit();
    await expect(edit(appointment, { vehicleIds })).rejects.toMatchObject({ statusCode: 400 });
    expect(appointment.save).not.toHaveBeenCalled();
  });

  it('saves where a car is for this visit only, without emailing the customer', async () => {
    const appointment = visit();
    const changes = await edit(appointment, { carLocations: [
      { car: CIVIC, location: '  Lehi   lot ' }, { car: CAMRY, location: 'Not on this appointment' }, null, { car: CIVIC },
    ] });
    expect(appointment.carLocations).toEqual([{ car: CIVIC, location: 'Lehi lot' }]);
    expect(changes).toEqual([{ field: 'carPlaces', label: 'Vehicle location', from: 'none', to: '2022 Honda Civic: Lehi lot' }]);
    expect(sendAppointmentUpdate).not.toHaveBeenCalled();
  });

  it('goes back to Inventory\'s location when it is cleared or the same, or the car is removed', async () => {
    const saved = () => visit({ carLocations: [{ car: CIVIC, location: 'Lehi lot' }] });
    for (const changes of [
      { carLocations: [] },
      { carLocations: [{ car: CIVIC, location: 'orem, ut, 84057' }] },
      { vehicleIds: [CAMRY] },
    ]) {
      const appointment = saved();
      await edit(appointment, changes);
      expect(appointment.carLocations).toBeUndefined();
    }
    const kept = saved();
    await edit(kept, { vehicleIds: [CIVIC, CAMRY] });
    expect(kept.carLocations).toEqual([{ car: CIVIC, location: 'Lehi lot' }]);
  });
});

describe('what the customer is texted', () => {
  const facts: AppointmentTextFacts = {
    firstName: 'Alex',
    visit: 'Video call',
    start: inDays(1),
    vehicleName: '',
    vinTail: '',
    moreVehicles: 0,
    storeName: 'Orem',
    address: '123 State St, Orem, UT 84057',
    directionsUrl: null,
    repFirstName: 'Sam',
    remote: true,
    meetingUrl: `${SITE}/meet/MEET-12345678`,
  };

  it('puts the room link in the booked text and both reminders', () => {
    for (const text of [buildBookedText(facts), buildDayBeforeText(facts), buildSoonText(facts)]) {
      expect(text).toContain(`Video call link: ${SITE}/meet/MEET-12345678`);
      expect(text).not.toContain('Address:');
    }
  });

  it('leaves the link out when there is no room or the visit is in person', () => {
    expect(buildBookedText({ ...facts, meetingUrl: null })).not.toContain('Video call link');
    const visit = buildBookedText({ ...facts, visit: 'Test drive', remote: false });
    expect(visit).not.toContain('Video call link');
    expect(visit).toContain('Address: Orem, 123 State St, Orem, UT 84057');
  });

  it('uses the store picked on the form for the address', async () => {
    bookingLinkFindOne.mockReturnValue(chain({ storeCode: 'orem' }));
    const result = await appointmentTextFacts(savedAppointment({ type: 'test-drive', storeCode: 'lehi', location: 'Lehi' }));
    expect(result.storeName).toBe('Lehi');
  });

  it('sends the typed address, with directions, when Other address was picked', async () => {
    bookingLinkFindOne.mockReturnValue(chain({ storeCode: 'orem' }));
    const result = await appointmentTextFacts(savedAppointment({ type: 'test-drive', location: ' 500 Main St, Provo ', locationTyped: true }));
    expect(result).toMatchObject({
      storeName: '',
      address: '500 Main St, Provo',
      directionsUrl: `https://maps.example/?q=${encodeURIComponent('500 Main St, Provo')}`,
    });
    expect(bookingSettingsView).not.toHaveBeenCalled();
  });

  it('keeps guessing the store for older appointments with a typed location', async () => {
    bookingLinkFindOne.mockReturnValue(chain({ storeCode: 'orem' }));
    const result = await appointmentTextFacts(savedAppointment({ type: 'test-drive', location: 'Lobby' }));
    expect(result).toMatchObject({ storeName: 'Orem', address: '123 State St, Orem, UT 84057' });
  });

  it('sends only the appointment\'s own room link', async () => {
    const room = await appointmentTextFacts(savedAppointment({ meetingRoomCode: 'MEET-12345678', meetingLink: `${SITE}/meet/MEET-12345678` }));
    expect(room.meetingUrl).toBe(`${SITE}/meet/MEET-12345678`);
    const typed = await appointmentTextFacts(savedAppointment({ meetingLink: 'https://elsewhere.example/call' }));
    expect(typed.meetingUrl).toBeNull();
  });
});
