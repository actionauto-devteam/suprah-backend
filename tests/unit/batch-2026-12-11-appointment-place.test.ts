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
const sendAppointmentInvitation = jest.fn().mockResolvedValue(undefined);
const sendAppointmentCancellation = jest.fn().mockResolvedValue(undefined);
const appointmentFind = jest.fn();
const leadUpdateOne = jest.fn().mockResolvedValue({});
const leadFindOneAndUpdate = jest.fn().mockResolvedValue(null);
const userCount = jest.fn().mockResolvedValue(0);
const crmUserCount = jest.fn().mockResolvedValue(0);
const syncToGoogle = jest.fn().mockResolvedValue(undefined);
const deleteFromGoogle = jest.fn().mockResolvedValue(undefined);

jest.mock('../../src/models/Appointment.model', () => ({
  __esModule: true,
  default: { find: appointmentFind, findOne: appointmentFindOne, findById: (id: string) => appointmentFindOne({ _id: id }), updateOne: appointmentUpdateOne, create: appointmentCreate, findByIdAndDelete: jest.fn() },
}));
jest.mock('../../src/models/Meeting.model', () => ({
  __esModule: true,
  default: { findOne: meetingFindOne, findOneAndUpdate: meetingFindOneAndUpdate, create: meetingCreate, deleteMany: meetingDeleteMany },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { exists: crmUserExists, findById: crmUserFindById, findOne: crmUserFindOne, countDocuments: crmUserCount },
}));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findById: userFindById, countDocuments: userCount } }));
jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { find: leadFind, findOne: jest.fn(), updateOne: leadUpdateOne, findOneAndUpdate: leadFindOneAndUpdate },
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
  default: {
    syncAppointmentToGoogleCalendar: (...args: unknown[]) => syncToGoogle(...args),
    deleteFromGoogleCalendar: (...args: unknown[]) => deleteFromGoogle(...args),
  },
}));
jest.mock('../../src/services/notification.service', () => ({
  __esModule: true,
  default: { createNotification: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendAppointmentInvitation, sendAppointmentUpdate, sendAppointmentCancellation },
}));
jest.mock('../../src/services/customerbooking.service', () => ({
  __esModule: true,
  default: { updateBookingHistory: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ getSocketIO: jest.fn(), emitToOrg: jest.fn() }));
jest.mock('../../src/utils/sendingWindow', () => ({ ...jest.requireActual('../../src/utils/sendingWindow'), isWithinSendingHours: () => true }));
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
import { appointmentTextFacts, sendBookedText } from '../../src/services/appointmentTexts.service';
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

describe('visits that already happened, quiet edits and the messages switch (2026-12-19)', () => {
  const staff = { staffBooking: true };
  const customer = { isCustomerBooking: true, firstName: 'Alex', lastName: 'Lee', email: 'alex@example.com', phone: '+18015550142' };
  const at = (start: Date, over: Record<string, any> = {}) => bookingData({
    startTime: start, endTime: new Date(start.getTime() + 3_600_000), customerBooking: customer, leadId: '64b0000000000000000000dd', ...over,
  });
  const saved = () => appointmentCreate.mock.calls[0][0];
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const open = (appointment: any) => appointmentFindOne.mockImplementation((filter: any) => (filter.organizationId
    ? { populate: jest.fn().mockResolvedValue(appointment) }
    : chain(appointment)));
  const edit = async (appointment: any, changes: Record<string, any>, options: Record<string, any> = {}, by = STAFF) => {
    open(appointment);
    await appointmentService.updateAppointment(String(appointment._id), ORG, by, changes as any, { staffEditor: true, accessChecked: true, ...options });
    await settle();
  };
  const visit = (over: Record<string, any> = {}) => savedAppointment({ type: 'test-drive', storeCode: 'orem', location: 'Orem, 123 State St, Orem, UT 84057', customerBooking: customer, ...over });
  const told = () => sendAutomatedSms.mock.calls.length + notifyCustomerOfReschedule.mock.calls.length + sendAppointmentUpdate.mock.calls.length;

  it('lets the team book any past day, and saves how the visit went', async () => {
    await appointmentService.createAppointment(STAFF, ORG, at(inDays(-40), { visitResult: 'no-show' }), staff);
    expect(saved()).toMatchObject({ status: 'no-show', customerMessagesOff: true });
    expect(saved().statusHistory).toEqual([expect.objectContaining({ from: 'scheduled', to: 'no-show', changedBy: STAFF })]);
    expect(saved()).not.toHaveProperty('visitResult');
    expect(sendAppointmentInvitation).not.toHaveBeenCalled();
    // It's over, so the lead isn't moved to "Appointment Set".
    expect(leadUpdateOne).not.toHaveBeenCalled();
    expect(leadFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('leaves a past visit without a result open, for Follow up', async () => {
    await appointmentService.createAppointment(STAFF, ORG, at(inDays(-2)), staff);
    expect(saved()).toMatchObject({ status: 'scheduled', customerMessagesOff: true });
    expect(saved()).not.toHaveProperty('statusHistory');
  });

  it('treats earlier today as still going on until staff say how it went', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-18T22:00:00Z'), doNotFake: ['setImmediate', 'nextTick', 'setTimeout'] });
    try {
      const earlier = new Date('2026-12-18T20:30:00Z');
      await appointmentService.createAppointment(STAFF, ORG, at(earlier), staff);
      expect(saved()).toMatchObject({ status: 'scheduled' });
      expect(saved()).not.toHaveProperty('customerMessagesOff');
      expect(sendAppointmentInvitation).not.toHaveBeenCalled();
      appointmentCreate.mockClear();
      await appointmentService.createAppointment(STAFF, ORG, at(earlier, { visitResult: 'completed' }), staff);
      expect(saved()).toMatchObject({ status: 'completed', customerMessagesOff: true });
    } finally {
      jest.useRealTimers();
    }
  });

  it('saves a past video call without making a room', async () => {
    await appointmentService.createAppointment(STAFF, ORG, at(inDays(-1), { generateMeetingRoom: true }), staff);
    expect(saved()).toMatchObject({ type: 'video', location: MEET_ROOM_LOCATION });
    expect(meetingCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['a result for a visit still to come', inDays(2), { visitResult: 'completed' }],
    ['a result that does not exist', inDays(-2), { visitResult: 'cancelled' }],
  ])('refuses %s', async (_why, start, over) => {
    await expect(appointmentService.createAppointment(STAFF, ORG, at(start, over), staff)).rejects.toMatchObject({ statusCode: 400 });
    expect(appointmentCreate).not.toHaveBeenCalled();
  });

  it('still refuses a past time from customers and online booking, and ignores the team\'s choices there', async () => {
    await expect(appointmentService.createAppointment(STAFF, ORG, at(inDays(-1)))).rejects.toMatchObject({ message: 'Cannot schedule appointments in the past' });
    await appointmentService.createAppointment(STAFF, ORG, at(inDays(2), { customerMessagesOff: true, visitResult: 'completed' }));
    expect(saved().status).toBe('scheduled');
    expect(saved()).not.toHaveProperty('customerMessagesOff');
    expect(sendAppointmentInvitation).toHaveBeenCalledTimes(1);
  });

  it('books quietly when the messages are off', async () => {
    await appointmentService.createAppointment(STAFF, ORG, at(inDays(2), { customerMessagesOff: true }), staff);
    expect(saved()).toMatchObject({ status: 'scheduled', customerMessagesOff: true });
    expect(sendAppointmentInvitation).not.toHaveBeenCalled();
    appointmentFindOne.mockReturnValue(chain(visit({ customerMessagesOff: true })));
    expect(await sendBookedText('64b0000000000000000000aa')).toBe(false);
    expect(sendAutomatedSms).not.toHaveBeenCalled();
  });

  const moved = () => { const start = inDays(6); return { startTime: start, endTime: new Date(start.getTime() + 3_600_000) }; };
  it.each([
    ['the box is unticked', {}, { notifyCustomer: false }],
    ['the messages are off', { customerMessagesOff: true }, {}],
  ])('tells the customer nothing about an edit when %s', async (_why, over, options) => {
    const time = visit(over);
    await edit(time, moved(), options);
    expect(time.rescheduleNotice).toBeUndefined();
    await edit(visit(over), { location: '500 Main St, Provo', locationTyped: true }, options);
    await edit(visit(over), { title: 'New title' }, options);
    expect(told()).toBe(0);
  });

  it('tells them when the box is ticked, and never about a visit that already happened', async () => {
    await edit(visit(), moved(), { notifyCustomer: true });
    expect(notifyCustomerOfReschedule).toHaveBeenCalledTimes(1);
    expect(sendAppointmentUpdate).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();
    const missed = visit({ status: 'no-show', startTime: inDays(-3), endTime: new Date(inDays(-3).getTime() + 3_600_000) });
    const start = inDays(-2);
    await edit(missed, { startTime: start, endTime: new Date(start.getTime() + 3_600_000) });
    expect(told()).toBe(0);
    // Correcting when a missed visit was keeps it missed.
    expect(missed.status).toBe('no-show');
  });

  it('turns the messages off and on again, writes it in the history, and does not email about it', async () => {
    const appointment = visit();
    await edit(appointment, { customerMessagesOff: true });
    expect(appointment.customerMessagesOff).toBe(true);
    expect(recordAppointmentHistory.mock.calls[0][3]).toEqual([{ field: 'customerMessages', label: 'Messages to the customer', from: 'On', to: 'Off' }]);
    await edit(appointment, { customerMessagesOff: false });
    expect(appointment.customerMessagesOff).toBeUndefined();
    expect(told()).toBe(0);
    // Only a plain yes or no, and only from the team.
    await edit(appointment, { customerMessagesOff: 'yes' });
    await edit(appointment, { customerMessagesOff: true }, { staffEditor: false });
    expect(appointment.customerMessagesOff).toBeUndefined();
  });

  it('lets another staff member change the people on a customer appointment, only from the team', async () => {
    const OTHER = '64b0000000000000000000e1';
    const appointment = visit();
    crmUserCount.mockResolvedValueOnce(1);
    await edit(appointment, { participants: [STAFF, REP], guestEmails: [{ email: 'friend@example.com', status: 'pending' }] }, {}, OTHER);
    expect(appointment.participants).toEqual([STAFF, REP]);
    expect(crmUserCount).toHaveBeenCalledWith({ _id: { $in: [REP] }, organizationId: ORG });
    await expect(edit(visit(), { participants: [STAFF, REP] }, {}, OTHER)).rejects.toMatchObject({ statusCode: 400, message: 'Choose participants from your team.' });
  });

  it('never lets an edit rewrite who made it, its dealership or its history', async () => {
    const appointment = visit({ changeHistory: [{ action: 'created' }], createdByModel: 'CrmUser' });
    await edit(appointment, {
      title: 'New title', organizationId: 'another-dealership', createdBy: REP, createdByModel: 'User', participantModel: 'User',
      salesperson: { userId: REP, name: 'Someone' }, statusHistory: [{ from: 'a', to: 'b' }], changeHistory: [],
    });
    expect(appointment).toMatchObject({ title: 'New title', organizationId: ORG, createdBy: { _id: STAFF }, createdByModel: 'CrmUser', statusHistory: [], changeHistory: [{ action: 'created' }, { action: 'updated', byUserId: STAFF, changes: [{ field: 'title' }] }] });
    expect(appointment.participantModel).toBeUndefined();
    expect(appointment.salesperson).toBeUndefined();
  });

  it('cancels and deletes without an email when the messages are off or the visit is over, unless staff tick the text', async () => {
    const cancel = async (over: Record<string, any>, options: Record<string, any> = {}) => {
      open(visit(over));
      await appointmentService.cancelAppointment('64b0000000000000000000aa', ORG, STAFF, { staffEditor: true, accessChecked: true, ...options });
      return sendAppointmentCancellation.mock.calls.length;
    };
    expect(await cancel({ customerMessagesOff: true })).toBe(0);
    expect(await cancel({ startTime: inDays(-1) })).toBe(0);
    expect(await cancel({ startTime: inDays(-1) }, { notifyCustomer: true })).toBe(0);
    expect(await cancel({})).toBe(1);
    expect(await cancel({ customerMessagesOff: true }, { notifyCustomer: true })).toBe(2);
    sendAppointmentCancellation.mockClear();
    open(visit({ customerMessagesOff: true }));
    await appointmentService.deleteAppointment('64b0000000000000000000aa', ORG, STAFF, { accessChecked: true });
    expect(sendAppointmentCancellation).not.toHaveBeenCalled();
  });

  it('skips these appointments in every reminder, no-show text and review request', async () => {
    const { runAppointmentReminderSweep, sendReminderFor } = await import('../../src/schedulers/appointmentReminder.scheduler');
    const { runDayBeforeReminderSweep } = await import('../../src/services/appointmentTexts.service');
    const { runNoShowFollowUpSweep } = await import('../../src/schedulers/appointmentNoShowFollowUp.scheduler');
    const { runReviewRequestSweep } = await import('../../src/schedulers/reviewRequest.scheduler');
    appointmentFind.mockReturnValue(chain([]));
    const env = { ...process.env };
    process.env.REVIEW_REQUEST_ENABLED = 'true';
    process.env.REVIEW_REQUEST_EMAIL_ENABLED = 'true';
    try {
      await runDayBeforeReminderSweep(new Date('2026-12-18T19:00:00.000Z'));
      await runNoShowFollowUpSweep();
      await runReviewRequestSweep();
    } finally {
      process.env = env;
    }
    expect(appointmentFind).toHaveBeenCalledTimes(4);
    for (const [filter] of appointmentFind.mock.calls) expect(filter.customerMessagesOff).toEqual({ $ne: true });

    appointmentFind.mockClear();
    await runAppointmentReminderSweep();
    expect(appointmentFind.mock.calls[0][0].$nor).toEqual([{ customerMessagesOff: true, 'guestEmails.0': { $exists: false } }]);
    // With guests on it, only they are reminded.
    const { default: email } = await import('../../src/services/email.service') as any;
    email.sendAppointmentReminder = jest.fn().mockResolvedValue(undefined);
    await sendReminderFor(visit({ customerMessagesOff: true, guestEmails: [{ email: 'friend@example.com', status: 'pending' }] }));
    expect(email.sendAppointmentReminder.mock.calls.map((args: any[]) => args[1])).toEqual(['friend@example.com']);
    expect(sendAutomatedSms).not.toHaveBeenCalled();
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

describe('one appointment, several people editing it (2026-12-22)', () => {
  const EDITOR = '64b000000000000000000009';
  const customer = { isCustomerBooking: true, firstName: 'Alex', lastName: 'Lee', email: 'alex@example.com', phone: '+18015550142' };
  const byMaria = (id: string, changes: Array<Record<string, string>>, action = 'updated') => ({ _id: id, action, byName: 'Maria', byUserId: REP, changes });
  const visit = (over: Record<string, any> = {}) => savedAppointment({ type: 'test-drive', customerBooking: { ...customer }, ...over });
  // The same customer's other visit at that minute (2026-12-28): none unless a test sets one.
  let sameVisit: unknown = null;
  const edit = async (appointment: any, changes: Record<string, any>, options: Record<string, any> = {}, by = EDITOR) => {
    appointmentFindOne.mockImplementation((filter: any) => (filter.$and ? chain(sameVisit) : filter.organizationId
      ? { populate: jest.fn().mockResolvedValue(appointment) }
      : chain(appointment)));
    const saved = await appointmentService.updateAppointment(String(appointment._id), ORG, by, changes as any, { staffEditor: true, accessChecked: true, ...options });
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    return saved;
  };

  it('updates the booker\'s Google Calendar, whoever edits it', async () => {
    await edit(visit(), { title: 'New title' });
    expect(syncToGoogle.mock.calls[0][1]).toEqual({ type: 'crmUser', id: STAFF });
  });

  it('still saves, emails and cancels when the account that booked it is gone', async () => {
    const gone = () => visit({ createdBy: null, populated: () => STAFF, googleCalendarEventId: 'g1' });
    crmUserFindById.mockImplementation((id: string) => chain(id === EDITOR ? { fullName: 'Eddie Editor', email: 'eddie@example.com' } : null));
    const start = inDays(6);
    await edit(gone(), { startTime: start, endTime: new Date(start.getTime() + 3_600_000) });
    expect(sendAppointmentUpdate.mock.calls[0][1]).toEqual({ name: 'Eddie Editor', email: 'eddie@example.com' });
    await edit(gone(), { status: 'cancelled' });
    expect(sendAppointmentCancellation).toHaveBeenCalledTimes(1);
    expect(deleteFromGoogle).toHaveBeenCalledWith('g1', { type: 'crmUser', id: STAFF });
  });

  it('writes only the details an edit can change', async () => {
    const appointment = visit({ leadId: 'lead-1', googleCalendarEventId: 'g1', vehicleId: undefined, reminderSent: true });
    await edit(appointment, {
      title: 'New', leadId: 'lead-2', quoteId: 'q', shipmentId: 's', vehicleId: 'car', googleCalendarEventId: 'g2', entryType: 'task',
      organizationId: 'other', createdBy: 'me', statusHistory: [], changeHistory: [], reviewRequestSentAt: new Date(), reminderSent: false,
      meetingRoomCode: 'MEET-1', madeUp: true,
    });
    expect(appointment).toMatchObject({
      title: 'New', leadId: 'lead-1', googleCalendarEventId: 'g1', entryType: 'appointment', organizationId: ORG, createdBy: { _id: STAFF }, reminderSent: true,
    });
    for (const field of ['quoteId', 'shipmentId', 'vehicleId', 'reviewRequestSentAt', 'meetingRoomCode', 'madeUp']) expect(appointment[field]).toBeUndefined();
  });

  it('saves a cleared description, notes and link', async () => {
    const appointment = visit({ description: 'Old', notes: 'Old', meetingLink: 'https://example.com/call' });
    await edit(appointment, { description: '', notes: '', meetingLink: '' });
    expect(appointment).toMatchObject({ description: '', notes: '', meetingLink: '' });
    expect(recordAppointmentHistory.mock.calls[0][3].map((change: any) => change.field)).toEqual(['description', 'notes', 'meetingLink']);
  });

  it('corrects the customer\'s contact details but never makes the visit private', async () => {
    const appointment = visit();
    await edit(appointment, { customerBooking: { isCustomerBooking: false, phone: '+18015550199', bookingHistory: null } });
    expect(appointment.customerBooking).toEqual({ ...customer, phone: '+18015550199' });
    const meeting = savedAppointment();
    await edit(meeting, { customerBooking: customer }, {}, STAFF);
    expect(meeting.customerBooking).toBeUndefined();
  });

  it('keeps the people and guests both editors added, and the answers guests gave', async () => {
    const accepted = { email: 'guest@example.com', status: 'accepted' };
    const appointment = visit({ participants: [STAFF, REP], guestEmails: [accepted, { email: 'new@example.com', status: 'pending' }] });
    crmUserCount.mockResolvedValueOnce(1);
    await edit(appointment, {
      participants: [STAFF, EDITOR],
      guestEmails: [{ email: 'Guest@example.com', status: 'pending' }, { email: 'mine@example.com', status: 'accepted' }],
    }, { seen: { participants: [STAFF], guestEmails: [accepted] } });
    expect(appointment.participants).toEqual([STAFF, EDITOR, REP]);
    expect(appointment.guestEmails).toEqual([accepted, { email: 'mine@example.com', status: 'pending' }, { email: 'new@example.com', status: 'pending' }]);

    const removed = visit({ participants: [STAFF] });
    crmUserCount.mockResolvedValueOnce(1);
    await edit(removed, { participants: [STAFF, REP, EDITOR] }, { seen: { participants: [STAFF, REP] } });
    expect(removed.participants).toEqual([STAFF, EDITOR]);
  });

  describe('when someone else changed the same detail first', () => {
    const history = [
      { _id: 'h1', action: 'created', byName: 'Sam', changes: [] },
      byMaria('h2', [{ field: 'startTime', label: 'Start', from: 'Mon', to: 'Tue, Dec 22, 3:00 PM MST' }, { field: 'endTime', label: 'End', from: 'Mon', to: 'Tue' }]),
    ];
    const later = () => { const start = inDays(8); return { startTime: start, endTime: new Date(start.getTime() + 3_600_000) }; };

    it('stops, says who and what, and saves or sends nothing', async () => {
      const newest = byMaria('h3', [{ field: 'notes', label: 'Notes', from: 'none', to: 'Bring keys' }]);
      const appointment = visit({ changeHistory: [...history, newest] });
      const attempt = edit(appointment, later(), { seen: { historyId: 'h1' } });
      await expect(attempt).rejects.toMatchObject({
        statusCode: 409,
        message: 'Maria already changed Start to Tue, Dec 22, 3:00 PM MST while you were editing.',
        errors: [{ code: 'APPOINTMENT_CHANGED', field: 'startTime', label: 'Start', by: 'Maria', now: 'Tue, Dec 22, 3:00 PM MST', same: true, historyId: 'h3' }],
      });
      expect(appointment.save).not.toHaveBeenCalled();
      expect(notifyCustomerOfReschedule).not.toHaveBeenCalled();
      expect(sendAppointmentUpdate).not.toHaveBeenCalled();
      expect(syncToGoogle).not.toHaveBeenCalled();

      // "Save mine instead" sends back the id it was given.
      await edit(appointment, later(), { seen: { historyId: 'h3' } });
      expect(appointment.save).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a different detail', { notes: 'Bring keys' }, 'h1', history],
      ['the window already showed it', later(), 'h2', history],
      ['the window is from before this check', later(), undefined, history],
      ['the entry it knew is gone', later(), 'h0', history],
      ['it was changed and changed back', later(), 'h1', [...history, byMaria('h3', [{ field: 'startTime', label: 'Start', from: 'Tue', to: 'Mon' }])]],
    ])('saves when it is %s', async (_why, changes, historyId, changeHistory) => {
      const appointment = visit({ changeHistory });
      await edit(appointment, changes, { seen: { historyId } });
      expect(appointment.save).toHaveBeenCalledTimes(1);
    });

    it('also stops any edit once it was cancelled, by the Cancel button too', async () => {
      for (const changes of [[], [{ field: 'status', label: 'Status', from: 'Scheduled', to: 'Cancelled' }]]) {
        const appointment = visit({ status: 'cancelled', changeHistory: [byMaria('h9', changes, 'cancelled')] });
        await expect(edit(appointment, later(), { seen: { historyId: '' } })).rejects.toMatchObject({
          statusCode: 409, message: 'Maria cancelled this appointment while you were editing it.', errors: [expect.objectContaining({ same: false })],
        });
      }
    });
  });

  it('cancelling from the Status list does what the Cancel button does, in one go', async () => {
    const appointment = visit({ participants: [STAFF, EDITOR], googleCalendarEventId: 'g1', guestEmails: [{ email: 'guest@example.com', status: 'accepted' }] });
    const start = inDays(9);
    await edit(appointment, { status: 'cancelled', notes: 'Customer called', startTime: start, endTime: new Date(start.getTime() + 3_600_000) });
    expect(appointment).toMatchObject({ status: 'cancelled', notes: 'Customer called' });
    expect(appointment.statusHistory).toHaveLength(1);
    expect(recordAppointmentHistory).toHaveBeenCalledTimes(1);
    expect(recordAppointmentHistory.mock.calls[0][2]).toBe('cancelled');
    expect(sendAppointmentCancellation).toHaveBeenCalledTimes(2);
    expect(sendAppointmentUpdate).not.toHaveBeenCalled();
    expect(notifyCustomerOfReschedule).not.toHaveBeenCalled();
    expect(deleteFromGoogle).toHaveBeenCalledWith('g1', { type: 'crmUser', id: STAFF });
    expect(syncToGoogle).not.toHaveBeenCalled();
  });

  it('keeps a cancellation quiet when asked, and an edit to a cancelled visit always', async () => {
    await edit(visit(), { status: 'cancelled' }, { notifyCustomer: false });
    await edit(visit({ customerMessagesOff: true }), { status: 'cancelled' });
    const start = inDays(9);
    await edit(visit({ status: 'cancelled' }), { startTime: start, endTime: new Date(start.getTime() + 3_600_000) });
    expect(sendAppointmentCancellation).not.toHaveBeenCalled();
    expect(sendAppointmentUpdate).not.toHaveBeenCalled();
    expect(notifyCustomerOfReschedule).not.toHaveBeenCalled();
    await edit(visit({ customerMessagesOff: true }), { status: 'cancelled' }, { notifyCustomer: true });
    expect(sendAppointmentCancellation).toHaveBeenCalledTimes(1);
  });

  describe('putting a cancelled one back on', () => {
    const later = () => { const start = inDays(8); return { startTime: start, endTime: new Date(start.getTime() + 3_600_000) }; };
    const cancelled = (over: Record<string, any> = {}) => visit({ status: 'cancelled', googleCalendarEventId: 'g1', ...over });

    it('tells the customer like a new booking, once, and puts it back on the calendar', async () => {
      const appointment = cancelled({ guestEmails: [{ email: 'guest@example.com', status: 'accepted' }] });
      await edit(appointment, { status: 'scheduled', ...later() });
      expect(appointment.status).toBe('scheduled');
      expect(sendAutomatedSms).toHaveBeenCalledTimes(1);
      expect(sendAutomatedSms.mock.calls[0][0].body).toContain('booked');
      expect(sendAppointmentInvitation.mock.calls.map((call) => call[2]).sort()).toEqual(['alex@example.com', 'guest@example.com']);
      expect(sendAppointmentUpdate).not.toHaveBeenCalled();
      expect(notifyCustomerOfReschedule).not.toHaveBeenCalled();
      expect(syncToGoogle.mock.calls[0][2]).toEqual({ reopened: true });
    });

    it.each([
      ['automatic messages are off', { customerMessagesOff: true }, {}],
      ['the box is not ticked', {}, { notifyCustomer: false }],
      ['the visit is over', { startTime: inDays(-1), endTime: inDays(-1) }, {}],
    ])('stays quiet when %s', async (_when, over, options) => {
      const appointment = cancelled(over);
      await edit(appointment, { status: 'confirmed' }, options);
      expect(appointment.status).toBe('confirmed');
      expect(sendAutomatedSms).not.toHaveBeenCalled();
      expect(sendAppointmentInvitation).not.toHaveBeenCalled();
      expect(sendAppointmentUpdate).not.toHaveBeenCalled();
    });

    it('checks the salesperson is still free, and Save anyway still saves', async () => {
      const busy = () => {
        const appointment = cancelled({ salesperson: { userId: REP, name: 'Rita Rep' } });
        const theirs = { title: 'Another visit', startTime: appointment.startTime, endTime: appointment.endTime };
        const open = { populate: jest.fn().mockResolvedValue(appointment) };
        appointmentFindOne.mockImplementation((filter: any) => (filter.$and ? chain(null) : filter.status ? chain(theirs) : filter.organizationId ? open : chain(appointment)));
        return appointment;
      };
      const save = (appointment: any, changes: Record<string, any>) => appointmentService.updateAppointment(String(appointment._id), ORG, EDITOR, changes as any, { staffEditor: true, accessChecked: true });
      const refused = busy();
      await expect(save(refused, { status: 'scheduled' })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Rita Rep already has "Another visit"') });
      expect(refused.save).not.toHaveBeenCalled();
      const kept = busy();
      await save(kept, { status: 'scheduled', allowDoubleBooking: true });
      expect(kept.save).toHaveBeenCalledTimes(1);
    });

    it('is not put back on when the customer already has that visit, even with Save anyway', async () => {
      sameVisit = { _id: '64b00000000000000000ffff', status: 'scheduled' };
      try {
        const appointment = cancelled({ salesperson: { userId: REP, name: 'Rita Rep' } });
        await expect(edit(appointment, { status: 'scheduled', allowDoubleBooking: true })).rejects.toMatchObject({
          statusCode: 409, message: 'This customer already has an appointment at that time.',
        });
        expect(appointment.save).not.toHaveBeenCalled();
        expect(sendAutomatedSms).not.toHaveBeenCalled();
        expect(sendAppointmentInvitation).not.toHaveBeenCalled();
        const asked = appointmentFindOne.mock.calls.map((call) => call[0]).find((filter: any) => filter.$and);
        expect(asked).toMatchObject({ organizationId: ORG, status: { $ne: 'cancelled' }, _id: { $ne: appointment._id } });
      } finally {
        sameVisit = null;
      }
    });

    it('an edit that leaves it cancelled does not put it back on the calendar or email anyone', async () => {
      await edit(cancelled({ guestEmails: [{ email: 'guest@example.com', status: 'accepted' }] }), { notes: 'Why' });
      expect(syncToGoogle).not.toHaveBeenCalled();
      expect(sendAppointmentUpdate).not.toHaveBeenCalled();
    });
  });

  describe('two saves at the same moment', () => {
    const notFound = Object.assign(new Error('No document found'), { name: 'DocumentNotFoundError' });
    const read = (...versions: any[]) => {
      let next = 0;
      appointmentFindOne.mockImplementation((filter: any) => {
        const appointment = versions[Math.min(filter.organizationId ? next++ : next, versions.length - 1)];
        return filter.organizationId ? { populate: jest.fn().mockResolvedValue(appointment) } : chain(appointment);
      });
    };
    const run = (work: 'updateAppointment' | 'cancelAppointment' | 'deleteAppointment', ...rest: any[]) => (appointmentService[work] as any)('64b0000000000000000000aa', ORG, EDITOR, ...rest, { staffEditor: true, accessChecked: true, seen: { historyId: '' } });

    it('saves the history with the change, only when no one else saved first', async () => {
      const appointment = visit({ changeHistory: [{ _id: 'h1', action: 'created' }] });
      let condition: unknown;
      appointment.save.mockImplementation(async () => { condition = appointment.$where; });
      await edit(appointment, { title: 'New' });
      expect(condition).toEqual({ 'changeHistory.1': { $exists: false } });
      expect(appointment.$where).toEqual({});
      expect(appointment.changeHistory[1]).toMatchObject({ action: 'updated', byUserId: EDITOR, changes: [{ field: 'title', to: 'New' }] });
      expect(recordAppointmentHistory.mock.calls[0][4]).toEqual({ saved: true });
    });

    it('reads it again and keeps both changes, or shows the clash when it is the same detail', async () => {
      const first = () => { const stale = visit(); stale.save.mockRejectedValue(notFound); return stale; };
      const newer = visit({ notes: 'Bring keys', changeHistory: [byMaria('h1', [{ field: 'notes', label: 'Notes', from: 'none', to: 'Bring keys' }])] });
      read(first(), newer);
      await run('updateAppointment', { title: 'New' });
      expect(newer).toMatchObject({ title: 'New', notes: 'Bring keys' });
      expect(newer.save).toHaveBeenCalledTimes(1);
      expect(sendAppointmentUpdate).toHaveBeenCalledTimes(1);
      read(first(), visit({ changeHistory: newer.changeHistory.slice(0, 1) }));
      await expect(run('updateAppointment', { notes: 'Mine' })).rejects.toMatchObject({ statusCode: 409, message: 'Maria already changed Notes to Bring keys while you were editing.' });
    });

    it('gives up after three tries, and passes on any other error', async () => {
      const busy = visit();
      busy.save.mockRejectedValue(notFound);
      read(busy);
      await expect(run('updateAppointment', { title: 'New' })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Try again in a moment') });
      expect(busy.save).toHaveBeenCalledTimes(3);
      const broken = visit();
      broken.save.mockRejectedValue(new Error('database down'));
      read(broken);
      await expect(run('updateAppointment', { title: 'New' })).rejects.toThrow('database down');
      expect(broken.save).toHaveBeenCalledTimes(1);
    });

    it('tells everyone about a cancellation once, whoever was first', async () => {
      const mine = visit();
      mine.save.mockRejectedValue(notFound);
      const theirs = visit({ status: 'cancelled' });
      read(mine, theirs);
      expect(await run('cancelAppointment')).toBe(theirs);
      expect(theirs.save).not.toHaveBeenCalled();
      expect(sendAppointmentCancellation).not.toHaveBeenCalled();
      // Deleting it later doesn't tell them again; deleting one that's still on does.
      const guestEmails = [{ email: 'guest@example.com', status: 'accepted' }];
      read(visit({ status: 'cancelled', guestEmails }));
      await run('deleteAppointment');
      expect(sendAppointmentCancellation).not.toHaveBeenCalled();
      read(visit({ guestEmails }));
      await run('deleteAppointment');
      expect(sendAppointmentCancellation).toHaveBeenCalledTimes(2);
    });
  });

  it('refuses an empty title in plain words', async () => {
    const appointment = visit();
    await expect(edit(appointment, { title: '  ' })).rejects.toMatchObject({ statusCode: 400, message: 'Add a title.' });
    expect(appointment.save).not.toHaveBeenCalled();
  });

  it('only its creator can cancel a meeting this way when nobody checked first', async () => {
    const meeting = savedAppointment({ participants: [STAFF, EDITOR] });
    await expect(edit(meeting, { status: 'cancelled' }, { accessChecked: false })).rejects.toMatchObject({ statusCode: 403 });
    expect(meeting.save).not.toHaveBeenCalled();
    await edit(meeting, { status: 'cancelled' }, { accessChecked: false }, STAFF);
    expect(meeting.status).toBe('cancelled');
  });

  describe('booking with cars', () => {
    const MINE = '64b0000000000000000000c1';
    const THEIRS = '64b0000000000000000000c3';
    beforeEach(() => vehicleFind.mockImplementation((filter: any) => chain(
      [{ _id: MINE, organizationId: ORG }, { _id: THEIRS, organizationId: 'another-dealership' }]
        .filter((car) => car.organizationId === filter.organizationId && filter._id.$in.includes(car._id)),
    )));

    it('refuses another dealership\'s car, and books its own', async () => {
      await expect(appointmentService.createAppointment(STAFF, ORG, bookingData({ vehicleIds: [MINE, THEIRS] }))).rejects.toMatchObject({ statusCode: 400 });
      expect(appointmentCreate).not.toHaveBeenCalled();
      await appointmentService.createAppointment(STAFF, ORG, bookingData({ vehicleIds: [MINE, MINE], vehicleId: MINE }));
      expect(appointmentCreate.mock.calls[0][0]).toMatchObject({ vehicleIds: [MINE], vehicleId: MINE });
    });

    it('still books when the lead\'s car is gone, and never saves records it was sent', async () => {
      await appointmentService.createAppointment(STAFF, ORG, bookingData({
        vehicleId: THEIRS, changeHistory: [{ byName: 'Me' }], googleCalendarEventId: 'g', createdBy: 'someone', organizationId: 'other',
      }));
      const saved = appointmentCreate.mock.calls[0][0];
      expect(saved.vehicleId).toBeUndefined();
      expect(saved).toMatchObject({ createdBy: STAFF, organizationId: ORG });
      expect(saved.changeHistory).toBeUndefined();
      expect(saved.googleCalendarEventId).toBeUndefined();
    });
  });
});
