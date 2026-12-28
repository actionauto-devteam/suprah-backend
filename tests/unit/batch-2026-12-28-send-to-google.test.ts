/**
 * Batch 2026-12-28: "Send my appointments to Google Calendar". A staff member
 * sends their own open appointments from today on that Google doesn't have yet,
 * through the same sending booking uses, while holding the calendar's sync lock.
 * Only the database and Google are mocked.
 */
import fs from 'fs';
import path from 'path';

const ME = '650000000000000000000001';
const ORG = '650000000000000000000099';
const OTHER = '650000000000000000000005';

const mockAppointment = { find: jest.fn(), exists: jest.fn(), countDocuments: jest.fn() };
const mockCrm = { findOne: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() };
const mockGoogle = { syncAppointmentToGoogleCalendar: jest.fn(), deleteFromGoogleCalendar: jest.fn() };
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockLocalTest = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({ __esModule: true, default: mockAppointment }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: mockCrm }));
jest.mock('../../src/services/googleCalendar.service', () => ({ __esModule: true, default: mockGoogle }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: mockLogger }));
jest.mock('../../src/utils/aiOutboundSafety', () => ({ isLocalUiAcceptanceMode: mockLocalTest }));

import {
  LOCAL_TEST_MESSAGE, NOT_CONNECTED_MESSAGE, SEND_LIMIT, SETTLE_MS, STOP_AFTER_FAILURES, SYNC_RUNNING_MESSAGE, TIME_BUDGET_MS,
  sendMyAppointmentsToGoogle, unsentFilter,
} from '../../src/services/appointmentGoogleSend.service';
import { sendAppointmentsToGoogle } from '../../src/controllers/appointmentGoogle.controller';

// 8:00 PM on December 28 in Utah: "today" started at 7:00 AM UTC.
const NOW = new Date('2026-12-29T03:00:00.000Z');
const UTAH_TODAY = new Date('2026-12-28T07:00:00.000Z');

const apt = (n: number) => ({ _id: `64000000000000000000000${n}`, title: `Visit ${n}`, startTime: new Date(NOW.getTime() + n * 3600e3) });
const eventOf = (row: { _id: string }) => `evt-${row._id}`;

interface Setup {
  connected?: boolean;
  claimed?: boolean;
  picked?: ReturnType<typeof apt>[];
  /** What the appointments look like when the press checks them at the end. */
  after?: Array<{ _id: string; status: string; googleCalendarEventId?: string }>;
  /** Changed by someone just before their turn. */
  changed?: string[];
  left?: number;
  waiting?: number;
}

/** How the press loaded its appointments: the fields, the order and how many. */
const loaded: { fields?: string; order?: unknown; limit?: number } = {};

function database({ connected = true, claimed = true, picked = [], after, changed = [], left = 0, waiting = 0 }: Setup = {}) {
  mockCrm.findOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ googleCalendar: { calendarConnected: connected } }) }) });
  mockCrm.findOneAndUpdate.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(claimed ? { _id: ME } : null) }) });
  mockCrm.updateOne.mockResolvedValue({ modifiedCount: 1 });
  mockAppointment.find.mockImplementation(() => ({
    select: (fields: string) => ({
      sort: (order: unknown) => ({ limit: (limit: number) => { Object.assign(loaded, { fields, order, limit }); return Promise.resolve(picked); } }),
      lean: () => Promise.resolve(after ?? picked.map((row) => ({ _id: row._id, status: 'scheduled', googleCalendarEventId: eventOf(row) }))),
    }),
  }));
  mockAppointment.exists.mockImplementation((filter: { _id: string }) => Promise.resolve(changed.includes(String(filter._id)) ? null : { _id: filter._id }));
  mockAppointment.countDocuments.mockImplementation((filter: { $and?: unknown }) => Promise.resolve(filter.$and ? waiting : left));
  mockGoogle.syncAppointmentToGoogleCalendar.mockImplementation(async (row: { _id: string }) => eventOf(row));
  mockGoogle.deleteFromGoogleCalendar.mockResolvedValue(undefined);
}

const lockedTo = () => mockCrm.findOneAndUpdate.mock.calls[0][1].$set['googleCalendar.syncClaimToken'];

beforeEach(() => {
  jest.resetAllMocks();
  mockLocalTest.mockReturnValue(false);
});
afterEach(() => jest.restoreAllMocks());

describe('which appointments are sent', () => {
  test('only my own open appointments from today on (Utah) that Google does not have yet', () => {
    expect(unsentFilter(ME, ORG, NOW)).toEqual({
      organizationId: ORG,
      createdBy: ME,
      entryType: { $in: ['appointment', null] },
      status: { $in: ['scheduled', 'confirmed'] },
      startTime: { $gte: UTAH_TODAY },
      $or: [{ googleCalendarEventId: null }, { googleCalendarEventId: '' }],
    });
  });

  test('earliest first, a few per press, and nothing booked or changed in the last 2 minutes', async () => {
    database({ picked: [apt(1)] });
    await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    const filter = mockAppointment.find.mock.calls[0][0];
    expect(filter).toMatchObject(unsentFilter(ME, ORG, NOW));
    expect(filter.createdAt).toEqual({ $lte: new Date(NOW.getTime() - SETTLE_MS) });
    expect(filter.updatedAt).toEqual({ $lte: new Date(NOW.getTime() - SETTLE_MS) });
    expect(loaded.order).toEqual({ startTime: 1, _id: 1 });
    expect(loaded.limit).toBe(SEND_LIMIT);
    expect(SEND_LIMIT).toBe(25);
    // What Google gets: the appointment's own details, never its guests or customer contacts.
    expect(loaded.fields?.split(' ').sort()).toEqual(['description', 'endTime', 'entryType', 'googleCalendarEventId', 'location', 'meetingLink', 'startTime', 'title', 'type']);
  });
});

describe('sending', () => {
  test('sends each one to my own calendar the way booking does, with no guests or extras', async () => {
    database({ picked: [apt(1), apt(2)] });
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(result).toEqual({ sent: 2, failed: 0, left: 0, waiting: 0 });
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(2);
    for (const call of mockGoogle.syncAppointmentToGoogleCalendar.mock.calls) {
      expect(call).toHaveLength(2);
      expect(call[1]).toEqual({ type: 'crmUser', id: ME });
    }
    expect(mockGoogle.deleteFromGoogleCalendar).not.toHaveBeenCalled();
  });

  test('holds the sync lock while sending and lets go of only its own lock', async () => {
    database({ picked: [apt(1)] });
    await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    const [where, change] = mockCrm.findOneAndUpdate.mock.calls[0];
    expect(where).toEqual({ _id: ME, 'googleCalendar.calendarConnected': true,
      $or: [{ 'googleCalendar.syncClaimUntil': null }, { 'googleCalendar.syncClaimUntil': { $lte: expect.any(Date) } }] });
    const token = lockedTo();
    expect(token).toEqual(expect.any(String));
    expect(change.$set['googleCalendar.syncClaimUntil'].getTime()).toBeGreaterThan(Date.now());
    expect(mockCrm.updateOne).toHaveBeenCalledWith({ _id: ME, 'googleCalendar.syncClaimToken': token },
      { $unset: { 'googleCalendar.syncClaimToken': '', 'googleCalendar.syncClaimUntil': '' } });
    // The lock is taken before the first send and let go after the last.
    expect(mockCrm.findOneAndUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockGoogle.syncAppointmentToGoogleCalendar.mock.invocationCallOrder[0]);
    expect(mockCrm.updateOne.mock.invocationCallOrder[0]).toBeGreaterThan(mockGoogle.syncAppointmentToGoogleCalendar.mock.invocationCallOrder[0]);
  });

  test('the lock is let go even when loading fails', async () => {
    database();
    mockAppointment.find.mockImplementation(() => ({ select: () => ({ sort: () => ({ limit: () => Promise.reject(new Error('db down')) }) }) }));
    await expect(sendMyAppointmentsToGoogle(ME, ORG, NOW)).rejects.toThrow('db down');
    expect(mockCrm.updateOne).toHaveBeenCalledWith({ _id: ME, 'googleCalendar.syncClaimToken': lockedTo() }, expect.anything());
  });

  test('skips one a teammate changed just before its turn', async () => {
    const [first, second] = [apt(1), apt(2)];
    database({ picked: [first, second], changed: [second._id] });
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(result.sent).toBe(1);
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(1);
    const check = mockAppointment.exists.mock.calls[1][0];
    expect(check).toMatchObject({ _id: second._id, createdBy: ME, organizationId: ORG, status: { $in: ['scheduled', 'confirmed'] } });
    expect(check.updatedAt.$lte.getTime()).toBeLessThanOrEqual(Date.now() - SETTLE_MS);
  });

  test('stops after Google refuses several in a row, and counts them to try again', async () => {
    database({ picked: [apt(1), apt(2), apt(3), apt(4), apt(5)], left: 5 });
    mockGoogle.syncAppointmentToGoogleCalendar.mockResolvedValue(null);
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(STOP_AFTER_FAILURES);
    expect(result).toEqual({ sent: 0, failed: STOP_AFTER_FAILURES, left: 5, waiting: 0 });
  });

  test('a success in between starts the count of refusals again', async () => {
    database({ picked: [apt(1), apt(2), apt(3), apt(4), apt(5)] });
    mockGoogle.syncAppointmentToGoogleCalendar
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockImplementationOnce(async (row: { _id: string }) => eventOf(row))
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({ sent: 1, failed: 4 });
  });

  test('stops starting new ones when the press has taken too long', async () => {
    database({ picked: [apt(1), apt(2), apt(3)], left: 2 });
    let clock = NOW.getTime();
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    mockGoogle.syncAppointmentToGoogleCalendar.mockImplementation(async (row: { _id: string }) => {
      clock += TIME_BUDGET_MS + 1;
      return eventOf(row);
    });
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ sent: 1, left: 2 });
    // Well inside the page's usual 30-second wait, so a long press still gets its answer.
    expect(TIME_BUDGET_MS).toBeLessThanOrEqual(20_000);
  });

  test('takes its copy out of Google again when the appointment was cancelled, deleted or sent by someone else meanwhile', async () => {
    const rows = [apt(1), apt(2), apt(3), apt(4)];
    database({ picked: rows, after: [
      { _id: rows[0]._id, status: 'scheduled', googleCalendarEventId: eventOf(rows[0]) }, // fine: stays
      { _id: rows[1]._id, status: 'cancelled', googleCalendarEventId: eventOf(rows[1]) }, // cancelled meanwhile
      { _id: rows[2]._id, status: 'scheduled', googleCalendarEventId: 'teammates-copy' }, // a teammate's edit sent it too
      // rows[3] was deleted meanwhile
    ] });
    await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(mockAppointment.find.mock.calls[1][0]).toEqual({ _id: { $in: rows.map((row) => row._id) } });
    const removed = mockGoogle.deleteFromGoogleCalendar.mock.calls.map(([eventId, target]) => {
      expect(target).toEqual({ type: 'crmUser', id: ME });
      return eventId;
    });
    expect(removed).toEqual([eventOf(rows[1]), eventOf(rows[2]), eventOf(rows[3])]);
  });

  test('says how many are left, and how many were booked or changed just now', async () => {
    database({ picked: [apt(1)], left: 7, waiting: 2 });
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(result).toEqual({ sent: 1, failed: 0, left: 5, waiting: 2 });
    const waitingQuery = mockAppointment.countDocuments.mock.calls.map(([filter]) => filter).find((filter) => filter.$and);
    expect(waitingQuery).toMatchObject({ createdBy: ME, organizationId: ORG });
    expect(waitingQuery.$and[0].$or.map((part: Record<string, unknown>) => Object.keys(part)[0])).toEqual(['createdAt', 'updatedAt']);
    expect(waitingQuery.$or).toEqual([{ googleCalendarEventId: null }, { googleCalendarEventId: '' }]);
  });

  test('logs only ids and counts', async () => {
    database({ picked: [apt(1)] });
    await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(mockLogger.info).toHaveBeenCalledWith({ crmUserId: ME, sent: 1, failed: 0, left: 0, waiting: 0 }, '[AppointmentsToGoogle] Sent');
  });
});

describe('when it can not send', () => {
  test('not connected: says so, takes no lock and sends nothing', async () => {
    database({ connected: false, picked: [apt(1)] });
    await expect(sendMyAppointmentsToGoogle(ME, ORG, NOW)).rejects.toMatchObject({ statusCode: 409, message: NOT_CONNECTED_MESSAGE });
    expect(mockCrm.findOne).toHaveBeenCalledWith({ _id: ME, organizationId: ORG });
    expect(mockCrm.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockGoogle.syncAppointmentToGoogleCalendar).not.toHaveBeenCalled();
  });

  test('a pull from Google, or another press, is running: try again in a minute', async () => {
    database({ claimed: false, picked: [apt(1)] });
    await expect(sendMyAppointmentsToGoogle(ME, ORG, NOW)).rejects.toMatchObject({ statusCode: 409, message: SYNC_RUNNING_MESSAGE });
    expect(mockAppointment.find).not.toHaveBeenCalled();
    expect(mockCrm.updateOne).not.toHaveBeenCalled();
  });

  test('local test mode never talks to Google', async () => {
    database({ picked: [apt(1)] });
    mockLocalTest.mockReturnValue(true);
    await expect(sendMyAppointmentsToGoogle(ME, ORG, NOW)).rejects.toMatchObject({ statusCode: 409, message: LOCAL_TEST_MESSAGE });
    expect(mockCrm.findOne).not.toHaveBeenCalled();
    expect(mockGoogle.syncAppointmentToGoogleCalendar).not.toHaveBeenCalled();
  });
});

describe('the page handler', () => {
  const call = async (req: Record<string, unknown>) => {
    const res = { set: jest.fn(), json: jest.fn() };
    const next = jest.fn();
    sendAppointmentsToGoogle(req as any, res as any, next);
    await new Promise((resolve) => setImmediate(resolve));
    return { res, next };
  };

  test('whose appointments and whose calendar come only from the sign-in', async () => {
    database({ picked: [apt(1)] });
    const { res, next } = await call({ crmUser: { _id: ME, organizationId: ORG }, body: { crmUserId: OTHER, organizationId: 'other-org' }, query: { id: OTHER } });
    expect(next).not.toHaveBeenCalled();
    expect(mockCrm.findOne).toHaveBeenCalledWith({ _id: ME, organizationId: ORG });
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { sent: 1, failed: 0, left: 0, waiting: 0 } });
  });

  test('not signed in: asks to sign in again', async () => {
    const { res, next } = await call({ body: {} });
    expect(res.json).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401 });
  });

  test('the route sits behind the CRM sign-in', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/crmCalendar.routes.ts'), 'utf8');
    const signIn = routes.indexOf('router.use(crmAuth());');
    const route = routes.indexOf("router.post('/appointments/send-to-google', sendAppointmentsToGoogle);");
    expect(signIn).toBeGreaterThan(0);
    expect(route).toBeGreaterThan(signIn);
  });
});
