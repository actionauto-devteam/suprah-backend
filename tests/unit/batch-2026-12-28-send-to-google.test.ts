/**
 * Batch 2026-12-28: "Send my appointments to Google Calendar". A staff member
 * sends their own open appointments from today on that Google doesn't have yet,
 * through the same sending booking uses, while holding the calendar's sync lock.
 * Only the database and Google are mocked.
 *
 * 2026-12-29: connecting sends them all by itself (paced, a round at a time),
 * a new Google account gets them, a same-moment edit and send leave one copy,
 * a sent appointment never becomes a second Meet room, and presses are limited.
 *
 * Later on 2026-12-29: earlier days go too, from 3 months back (the window the
 * pull reads), everything but cancelled ones, the coming ones first; and a
 * Completed or No-show visit deleted in Google keeps its outcome in Suprah.
 */
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { addLeadNoteAndNotify } from '../../src/utils/leadNote';

const ME = '650000000000000000000001';
const ORG = '650000000000000000000099';
const OTHER = '650000000000000000000005';

const mockAppointment = { find: jest.fn(), exists: jest.fn(), countDocuments: jest.fn(),
  findOneAndUpdate: jest.fn(), findById: jest.fn(), updateMany: jest.fn(), bulkWrite: jest.fn() };
const mockCrm = { findOne: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(), findById: jest.fn(), find: jest.fn() };
const mockMeeting = { deleteMany: jest.fn(), find: jest.fn() };
const mockRoom = jest.fn();
const mockGoogle = { syncAppointmentToGoogleCalendar: jest.fn(), deleteFromGoogleCalendar: jest.fn() };
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const mockLocalTest = jest.fn();

jest.mock('../../src/models/Appointment.model', () => ({ __esModule: true, default: mockAppointment }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: mockCrm }));
jest.mock('../../src/services/googleCalendar.service', () => ({ __esModule: true, default: mockGoogle }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: mockLogger }));
jest.mock('../../src/utils/aiOutboundSafety', () => ({ isLocalUiAcceptanceMode: mockLocalTest }));
// Only for the real Google Calendar service below (its pull and its saving).
jest.mock('../../src/models/Meeting.model', () => ({ __esModule: true, default: mockMeeting }));
jest.mock('../../src/services/calendarMeetSync.service', () => ({ syncCalendarMeeting: mockRoom }));
jest.mock('../../src/utils/leadNote', () => ({ addLeadNoteAndNotify: jest.fn() }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/models/OrgLeadConfig.model', () => ({ __esModule: true, default: {} }));

import {
  AUTO_AT_ONCE, AUTO_BUSY_TRIES, AUTO_BUSY_WAIT_MS, AUTO_PAUSE_MS, AUTO_ROUNDS, MONTHS_BACK,
  LOCAL_TEST_MESSAGE, NOT_CONNECTED_MESSAGE, SEND_LIMIT, SETTLE_MS, STOP_AFTER_FAILURES, SYNC_RUNNING_MESSAGE, TIME_BUDGET_MS,
  forgetOtherAccountCopies, monthsBefore, sendAppointmentsAfterConnect, sendFrom, sendMyAppointmentsToGoogle, switchedGoogleAccount,
  unsentFilter,
} from '../../src/services/appointmentGoogleSend.service';
import {
  SEND_TO_GOOGLE_LIMIT_MESSAGE, sendAppointmentsToGoogle, sendToGoogleLimiter,
} from '../../src/controllers/appointmentGoogle.controller';

// 8:00 PM on December 28 in Utah: "today" started at 7:00 AM UTC.
const NOW = new Date('2026-12-29T03:00:00.000Z');
const UTAH_TODAY = new Date('2026-12-28T07:00:00.000Z');
// Three months back: the start of September 28 in Utah (summer time, 6 hours behind UTC).
const SEND_FROM = new Date('2026-09-28T06:00:00.000Z');
const SENT_STATUSES = ['scheduled', 'confirmed', 'completed', 'no-show'];

const apt = (n: number) => ({ _id: `64000000000000000000000${n}`, title: `Visit ${n}`, startTime: new Date(NOW.getTime() + n * 3600e3) });
/** An earlier day's appointment, n days before today. */
const past = (n: number) => ({ _id: `64000000000000000000010${n}`, title: `Earlier visit ${n}`, startTime: new Date(UTAH_TODAY.getTime() - n * 86400e3) });
const eventOf = (row: { _id: string }) => `evt-${row._id}`;

interface Setup {
  connected?: boolean;
  claimed?: boolean;
  picked?: ReturnType<typeof apt>[];
  /** Earlier days' appointments the press finds once the coming ones are fewer than a round. */
  earlier?: ReturnType<typeof past>[];
  /** What the appointments look like when the press checks them at the end. */
  after?: Array<{ _id: string; status: string; googleCalendarEventId?: string }>;
  /** Changed by someone just before their turn. */
  changed?: string[];
  left?: number;
  waiting?: number;
}

/** How the press loaded its appointments, each time: what it asked for, the fields, the order and how many. */
const loads: Array<{ filter: any; fields: string; order: unknown; limit: number }> = [];

function database({ connected = true, claimed = true, picked = [], earlier = [], after, changed = [], left = 0, waiting = 0 }: Setup = {}) {
  loads.length = 0;
  mockCrm.findOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ googleCalendar: { calendarConnected: connected } }) }) });
  mockCrm.findOneAndUpdate.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(claimed ? { _id: ME } : null) }) });
  mockCrm.updateOne.mockResolvedValue({ modifiedCount: 1 });
  mockAppointment.find.mockImplementation((filter: any) => ({
    select: (fields: string) => ({
      sort: (order: unknown) => ({ limit: (limit: number) => {
        loads.push({ filter, fields, order, limit });
        return Promise.resolve(filter?.startTime?.$lt ? earlier : picked);
      } }),
      lean: () => Promise.resolve(after ?? [...picked, ...earlier].map((row) => ({ _id: row._id, status: 'scheduled', googleCalendarEventId: eventOf(row) }))),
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
  test('only my own appointments from 3 months back on (Utah), all but cancelled, that Google does not have yet', () => {
    expect(unsentFilter(ME, ORG, NOW)).toEqual({
      organizationId: ORG,
      createdBy: ME,
      entryType: { $in: ['appointment', null] },
      status: { $in: SENT_STATUSES },
      startTime: { $gte: SEND_FROM },
      $or: [{ googleCalendarEventId: null }, { googleCalendarEventId: '' }],
    });
    expect(MONTHS_BACK).toBe(3);
  });

  test('3 months back is the same Utah day, or the last day of a shorter month', () => {
    expect(monthsBefore('2026-12-28', 3)).toBe('2026-09-28');
    expect(monthsBefore('2027-01-15', 3)).toBe('2026-10-15'); // into the year before
    expect(monthsBefore('2026-05-31', 3)).toBe('2026-02-28');
    expect(monthsBefore('2028-05-31', 3)).toBe('2028-02-29'); // a leap year
    expect(monthsBefore('2026-03-31', 3)).toBe('2025-12-31');
    expect(sendFrom(NOW)).toEqual(SEND_FROM);
    // In winter Utah is 7 hours behind UTC: 8:00 PM on February 10 → the start of November 10.
    expect(sendFrom(new Date('2027-02-11T03:00:00.000Z'))).toEqual(new Date('2026-11-10T07:00:00.000Z'));
  });

  test('the coming ones first, soonest first, a few per press, and nothing booked or changed in the last 2 minutes', async () => {
    database({ picked: [apt(1)] });
    await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    const [{ filter, order, limit, fields }] = loads;
    const { startTime: _window, ...mine } = unsentFilter(ME, ORG, NOW);
    expect(filter).toMatchObject(mine);
    expect(filter.startTime).toEqual({ $gte: UTAH_TODAY });
    expect(filter.createdAt).toEqual({ $lte: new Date(NOW.getTime() - SETTLE_MS) });
    expect(filter.updatedAt).toEqual({ $lte: new Date(NOW.getTime() - SETTLE_MS) });
    expect(order).toEqual({ startTime: 1, _id: 1 });
    expect(limit).toBe(SEND_LIMIT);
    expect(SEND_LIMIT).toBe(25);
    // What Google gets: the appointment's own details, never its guests or customer contacts.
    expect(fields.split(' ').sort()).toEqual(['description', 'endTime', 'entryType', 'googleCalendarEventId', 'location', 'meetingLink', 'startTime', 'title', 'type']);
  });

  test('then earlier days, newest first, filling the rest of the round', async () => {
    database({ picked: [apt(1), apt(2)], earlier: [past(1), past(5)] });
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(loads).toHaveLength(2);
    const { filter, order, limit, fields } = loads[1];
    const { startTime: _window, ...mine } = unsentFilter(ME, ORG, NOW);
    expect(filter).toMatchObject(mine);
    expect(filter.startTime).toEqual({ $gte: SEND_FROM, $lt: UTAH_TODAY });
    expect(filter.createdAt).toEqual({ $lte: new Date(NOW.getTime() - SETTLE_MS) });
    expect(order).toEqual({ startTime: -1, _id: -1 });
    expect(limit).toBe(SEND_LIMIT - 2);
    expect(fields).toBe(loads[0].fields);
    expect(mockGoogle.syncAppointmentToGoogleCalendar.mock.calls.map(([row]) => row._id))
      .toEqual([apt(1)._id, apt(2)._id, past(1)._id, past(5)._id]);
    expect(result).toMatchObject({ sent: 4, failed: 0 });
  });

  test('a full round of coming ones leaves earlier days for the next press', async () => {
    database({ picked: Array.from({ length: SEND_LIMIT }, (_, n) => apt(n + 1)), earlier: [past(1)] });
    await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(loads).toHaveLength(1);
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(SEND_LIMIT);
  });

  test('with no coming ones, a whole round of earlier days', async () => {
    database({ earlier: [past(2), past(3)] });
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(loads.map(({ limit }) => limit)).toEqual([SEND_LIMIT, SEND_LIMIT]);
    expect(result).toMatchObject({ sent: 2 });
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
    expect(check).toMatchObject({ _id: second._id, createdBy: ME, organizationId: ORG, status: { $in: SENT_STATUSES } });
    expect(check.updatedAt.$lte.getTime()).toBeLessThanOrEqual(Date.now() - SETTLE_MS);
  });

  test('one cancelled or sent by someone else in the same moment is skipped, not called a failure', async () => {
    database({ picked: [apt(1), apt(2)], left: 1 });
    mockGoogle.syncAppointmentToGoogleCalendar.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    // Each appointment is asked about before it's sent and again after Google says no.
    const answers: Record<string, Array<{ _id: string } | null>> = {
      [apt(1)._id]: [{ _id: apt(1)._id }, null], // cancelled by the time Google answered
      [apt(2)._id]: [{ _id: apt(2)._id }, { _id: apt(2)._id }], // still waiting: Google refused it
    };
    mockAppointment.exists.mockImplementation((filter: { _id: string }) => Promise.resolve(answers[String(filter._id)].shift() ?? null));
    const result = await sendMyAppointmentsToGoogle(ME, ORG, NOW);
    expect(mockGoogle.syncAppointmentToGoogleCalendar).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ sent: 0, failed: 1 });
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
    expect(mockAppointment.find.mock.calls.map(([filter]) => filter).find((filter) => filter._id)).toEqual({ _id: { $in: rows.map((row) => row._id) } });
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
    const route = routes.indexOf("router.post('/appointments/send-to-google', sendToGoogleLimiter, sendAppointmentsToGoogle);");
    expect(signIn).toBeGreaterThan(0);
    expect(route).toBeGreaterThan(signIn);
  });
});

// ─── 2026-12-29 ───────────────────────────────────────────────────────────────

type RealGoogle = typeof import('../../src/services/googleCalendar.service');
const realGoogle = () => jest.requireActual<RealGoogle>('../../src/services/googleCalendar.service');

describe('one Google copy per appointment, even when an edit and a send meet', () => {
  const row = (over: Record<string, unknown> = {}) => ({ _id: 'apt-7', title: 'Store visit: Ana', description: 'Trade-in',
    startTime: new Date('2030-03-09T16:00:00Z'), endTime: new Date('2030-03-09T17:00:00Z'), location: 'Main lot',
    status: 'scheduled', entryType: 'appointment', type: 'in-person', ...over });
  let events: Record<string, jest.Mock>;
  const target = { type: 'crmUser' as const, id: ME };
  beforeEach(() => {
    events = { insert: jest.fn().mockResolvedValue({ data: { id: 'mine' } }), update: jest.fn(), delete: jest.fn().mockResolvedValue({}) };
    jest.spyOn(realGoogle().default as any, 'getCalendarClient').mockResolvedValue({ events });
  });

  test('a new one is linked only while it has no Google copy and is not cancelled', async () => {
    mockAppointment.findOneAndUpdate.mockResolvedValue({ _id: 'apt-7' });
    expect(await realGoogle().default.syncAppointmentToGoogleCalendar(row() as any, target)).toBe('mine');
    expect(mockAppointment.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'apt-7', status: { $ne: 'cancelled' }, googleCalendarEventId: { $in: [null, ''] } },
      { googleCalendarEventId: 'mine', syncedWithGoogleCalendar: true, lastSyncedAt: expect.any(Date) });
    expect(events.delete).not.toHaveBeenCalled();
  });

  test('an edit and a send at the same moment: one copy stays, showing the latest details', async () => {
    mockAppointment.findOneAndUpdate.mockResolvedValue(null); // the other one linked its copy first
    mockAppointment.findById.mockResolvedValue(row({ googleCalendarEventId: 'theirs', title: 'Store visit: Ana (moved)' }));
    events.update.mockResolvedValue({ data: { id: 'theirs' } });
    expect(await realGoogle().default.syncAppointmentToGoogleCalendar(row() as any, target)).toBe('theirs');
    expect(events.delete).toHaveBeenCalledWith({ calendarId: 'primary', eventId: 'mine' });
    expect(events.update).toHaveBeenCalledTimes(1);
    expect(events.update.mock.calls[0][0]).toMatchObject({ calendarId: 'primary', eventId: 'theirs',
      requestBody: { summary: 'Store visit: Ana (moved)' } });
    expect(events.insert).toHaveBeenCalledTimes(1);
  });

  test('cancelled or deleted meanwhile: its copy comes out of Google again', async () => {
    mockAppointment.findOneAndUpdate.mockResolvedValue(null);
    mockAppointment.findById.mockResolvedValueOnce(row({ status: 'cancelled' })).mockResolvedValueOnce(null);
    expect(await realGoogle().default.syncAppointmentToGoogleCalendar(row() as any, target)).toBeNull();
    expect(await realGoogle().default.syncAppointmentToGoogleCalendar(row() as any, target)).toBeNull();
    expect(events.delete.mock.calls).toEqual([[{ calendarId: 'primary', eventId: 'mine' }], [{ calendarId: 'primary', eventId: 'mine' }]]);
    expect(events.update).not.toHaveBeenCalled();
  });

  test('a copy Google would not remove is logged by ids only, and the answer still comes', async () => {
    mockAppointment.findOneAndUpdate.mockResolvedValue(null);
    mockAppointment.findById.mockResolvedValue(row({ status: 'cancelled' }));
    events.delete.mockRejectedValue({ code: 503, message: 'Backend Error for Ana' });
    expect(await realGoogle().default.syncAppointmentToGoogleCalendar(row() as any, target)).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledWith({ appointmentId: 'apt-7', code: 503 }, '[CalendarSync] Extra Google copy not removed');
  });

  test('editing one Google already has updates that copy and saves nothing', async () => {
    events.update.mockResolvedValue({ data: { id: 'g-1' } });
    expect(await realGoogle().default.syncAppointmentToGoogleCalendar(row({ googleCalendarEventId: 'g-1' }) as any, target)).toBe('g-1');
    expect(events.insert).not.toHaveBeenCalled();
    expect(mockAppointment.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('appointments carry the hidden mark; events, tasks and reminders do not', async () => {
    const google = realGoogle();
    events.update.mockResolvedValue({ data: { id: 'g-1' } });
    for (const entryType of ['appointment', undefined, 'event', 'task', 'reminder']) {
      events.update.mockClear();
      await google.default.syncAppointmentToGoogleCalendar(row({ entryType, googleCalendarEventId: 'g-1' }) as any, target);
      const sent = events.update.mock.calls[0][0].requestBody;
      if (entryType === 'appointment' || entryType === undefined) {
        expect(sent.extendedProperties).toEqual({ private: { [google.SUPRAH_APPOINTMENT_PROPERTY]: 'apt-7' } });
        expect(google.isSuprahAppointmentEvent(sent)).toBe(true);
      } else {
        expect(sent.extendedProperties).toBeUndefined();
      }
      // Still no guests: nobody gets an invitation.
      expect(sent.attendees).toBeUndefined();
    }
  });
});

describe('a sent appointment never becomes a second Suprah Meet room', () => {
  const pull = async (event: Record<string, unknown>) => {
    const google = realGoogle();
    jest.spyOn(google.default as any, 'getCalendarClient').mockResolvedValue({});
    jest.spyOn(google.default as any, 'getSyncWindow').mockReturnValue({ timeMin: new Date('2030-01-01'), timeMax: new Date('2030-12-31') });
    jest.spyOn(google.default as any, 'fetchAllEventsFromGoogle').mockResolvedValue({ items: [event], nextSyncToken: 'next' });
    mockCrm.findById.mockResolvedValue({ _id: ME, organizationId: ORG,
      googleCalendar: { lastSyncAt: new Date(), syncToken: 't', meetRoomsSyncedAt: new Date(), meetRoomsSyncVersion: 2 } });
    mockCrm.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    mockCrm.updateOne.mockResolvedValue({});
    // The appointment it was sent from, already linked to this copy.
    mockAppointment.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: 'apt-7', googleCalendarEventId: event.id,
      title: event.summary, description: '', startTime: new Date('2030-03-09T16:00:00Z'), endTime: new Date('2030-03-09T17:00:00Z'),
      location: '', meetingLink: '', status: 'scheduled' }] }) });
    mockAppointment.bulkWrite.mockResolvedValue({ insertedCount: 0, modifiedCount: 0 });
    mockMeeting.deleteMany.mockResolvedValue({});
    await (google.default as any).syncInternal({ type: 'crmUser', id: ME });
  };
  const call = (marked: boolean) => ({ id: 'evt-ana', summary: 'Phone call with Ana', organizer: { self: true },
    start: { dateTime: '2030-03-09T16:00:00Z' }, end: { dateTime: '2030-03-09T17:00:00Z' },
    ...(marked ? { extendedProperties: { private: { suprahAppointment: 'apt-7' } } } : {}) });

  test('marked by Suprah: no room, and an unused extra room from before is cleared', async () => {
    await pull(call(true));
    expect(mockRoom).not.toHaveBeenCalled();
    expect(mockMeeting.deleteMany).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG,
      calendarSourceId: `google:${ME}:evt-ana`, status: 'scheduled', participants: { $size: 0 }, startedAt: null }));
  });

  test('a meeting made in Google itself still gets its room, as before', async () => {
    await pull(call(false));
    expect(mockRoom).toHaveBeenCalledWith(expect.objectContaining({ sourceKey: `google:${ME}:evt-ana`, title: 'Phone call with Ana' }));
  });
});

describe('deleting a finished visit in Google keeps it as it is in Suprah', () => {
  const pullDeleted = async (saved: { status: string; leadId?: string }) => {
    const google = realGoogle();
    jest.spyOn(google.default as any, 'getCalendarClient').mockResolvedValue({});
    jest.spyOn(google.default as any, 'getSyncWindow').mockReturnValue({ timeMin: new Date('2026-09-01'), timeMax: new Date('2027-12-31') });
    jest.spyOn(google.default as any, 'fetchAllEventsFromGoogle').mockResolvedValue({ items: [{ id: 'evt-old', status: 'cancelled' }], nextSyncToken: 'next' });
    mockCrm.findById.mockResolvedValue({ _id: ME, organizationId: ORG,
      googleCalendar: { lastSyncAt: new Date(), syncToken: 't', meetRoomsSyncedAt: new Date(), meetRoomsSyncVersion: 2 } });
    mockCrm.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    mockCrm.updateOne.mockResolvedValue({});
    mockAppointment.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: 'apt-old', googleCalendarEventId: 'evt-old',
      organizationId: ORG, title: 'Store visit: Ana', startTime: new Date('2026-11-02T17:00:00Z'), endTime: new Date('2026-11-02T18:00:00Z'), ...saved }] }) });
    mockAppointment.updateMany.mockResolvedValue({ modifiedCount: 0 });
    mockAppointment.bulkWrite.mockResolvedValue({ insertedCount: 0, modifiedCount: 0 });
    mockMeeting.deleteMany.mockResolvedValue({});
    (addLeadNoteAndNotify as jest.Mock).mockResolvedValue(undefined);
    await (google.default as any).syncInternal({ type: 'crmUser', id: ME });
  };

  test('only one still on is cancelled: Completed, No-show and cancelled ones are left out of the change', async () => {
    await pullDeleted({ status: 'completed' });
    expect(mockAppointment.updateMany).toHaveBeenCalledWith(
      { googleCalendarEventId: { $in: ['evt-old'] }, createdBy: ME, status: { $nin: ['cancelled', 'completed', 'no-show'] } },
      { $set: { status: 'cancelled' }, $push: { changeHistory: expect.objectContaining({ action: 'cancelled' }) } });
  });

  test("a finished visit's lead notes never say it was cancelled", async () => {
    for (const status of ['completed', 'no-show']) {
      jest.clearAllMocks();
      await pullDeleted({ status, leadId: 'lead-1' });
      expect(addLeadNoteAndNotify).not.toHaveBeenCalled();
    }
  });

  test('one still on is cancelled and its lead hears it, as before', async () => {
    await pullDeleted({ status: 'scheduled', leadId: 'lead-1' });
    expect(addLeadNoteAndNotify).toHaveBeenCalledTimes(1);
    expect((addLeadNoteAndNotify as jest.Mock).mock.calls[0][0]).toMatchObject({ leadId: 'lead-1', authorName: 'Google Calendar' });
  });
});

describe('right after connecting Google Calendar', () => {
  let waits: number[];
  const me = (over: Record<string, unknown> = {}) => mockCrm.findById.mockReturnValue({ select: () => ({ lean: async () => ({
    organizationId: ORG, googleCalendar: { calendarConnected: true, gmailAddress: 'new@example.test' }, ...over }) }) });
  /** What is still left after each round. */
  const rounds = (...lefts: number[]) => {
    let round = 0;
    mockAppointment.countDocuments.mockImplementation((filter: { $and?: unknown }) => Promise.resolve(filter.$and ? 0 : lefts[Math.min(round++, lefts.length - 1)]));
  };
  beforeEach(() => {
    waits = [];
    // Rests happen at once here; their lengths are recorded.
    jest.spyOn(global, 'setTimeout').mockImplementation(((done: () => void, ms: number) => { waits.push(ms); done(); return { unref() {} }; }) as any);
    database({ picked: [apt(1), apt(2)] });
    me();
    mockAppointment.updateMany.mockResolvedValue({ modifiedCount: 3 });
  });

  test('sends them all, a round at a time with a rest in between, until none are left', async () => {
    rounds(30, 5, 0);
    await sendAppointmentsAfterConnect(ME);
    expect(mockCrm.findOneAndUpdate).toHaveBeenCalledTimes(3); // the lock, once per round
    expect(mockCrm.updateOne).toHaveBeenCalledTimes(3); // and let go each time
    expect(waits).toEqual([AUTO_PAUSE_MS, AUTO_PAUSE_MS]);
    expect(mockCrm.findById).toHaveBeenCalledWith(ME);
  });

  test('stops when Google refuses, or when a round sends nothing', async () => {
    rounds(30);
    mockGoogle.syncAppointmentToGoogleCalendar.mockResolvedValue(null);
    await sendAppointmentsAfterConnect(ME);
    expect(mockCrm.findOneAndUpdate).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    database({ picked: [] });
    me();
    rounds(30);
    await sendAppointmentsAfterConnect(ME);
    expect(mockCrm.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  test('never more than 500 for one connection', async () => {
    rounds(1000);
    await sendAppointmentsAfterConnect(ME);
    expect(mockCrm.findOneAndUpdate).toHaveBeenCalledTimes(AUTO_ROUNDS);
    expect(AUTO_ROUNDS * SEND_LIMIT).toBe(500);
  });

  test('waits for a pull from Google that is still running, a few times, then stops quietly', async () => {
    database({ claimed: false, picked: [apt(1)] });
    me();
    await expect(sendAppointmentsAfterConnect(ME)).resolves.toBeUndefined();
    expect(mockCrm.findOneAndUpdate).toHaveBeenCalledTimes(1 + AUTO_BUSY_TRIES);
    expect(waits).toEqual(Array(AUTO_BUSY_TRIES).fill(AUTO_BUSY_WAIT_MS));
    expect(mockLogger.warn).toHaveBeenCalledWith({ crmUserId: ME, reason: SYNC_RUNNING_MESSAGE }, '[AppointmentsToGoogle] Sending after connecting stopped');
  });

  test('never throws: a failure is logged by id and reason only', async () => {
    mockCrm.findById.mockReturnValue({ select: () => ({ lean: () => Promise.reject(new Error('db down')) }) });
    await expect(sendAppointmentsAfterConnect(ME)).resolves.toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledWith({ crmUserId: ME, reason: 'db down' }, '[AppointmentsToGoogle] Sending after connecting stopped');
  });

  test('disconnected again, or local test mode: sends nothing and changes nothing', async () => {
    me({ googleCalendar: { calendarConnected: false, gmailAddress: 'new@example.test' } });
    await sendAppointmentsAfterConnect(ME, 'old@example.test');
    mockLocalTest.mockReturnValue(true);
    me();
    await sendAppointmentsAfterConnect(ME, 'old@example.test');
    expect(mockCrm.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockAppointment.updateMany).not.toHaveBeenCalled();
    expect(mockCrm.findById).toHaveBeenCalledTimes(1);
  });

  test('one run per person, and at most two people at once on a server', async () => {
    expect(AUTO_AT_ONCE).toBe(2);
    rounds(0);
    const gates: Array<() => void> = [];
    mockCrm.findById.mockImplementation(() => ({ select: () => ({ lean: () => new Promise((resolve) => {
      gates.push(() => resolve({ organizationId: ORG, googleCalendar: { calendarConnected: true } }));
    }) }) }));
    const runs = [sendAppointmentsAfterConnect('person-1'), sendAppointmentsAfterConnect('person-1'),
      sendAppointmentsAfterConnect('person-2'), sendAppointmentsAfterConnect('person-3')];
    await new Promise((resolve) => setImmediate(resolve));
    // person-1's second run is dropped; person-3 waits for a turn.
    expect(mockCrm.findById.mock.calls.map(([id]) => id)).toEqual(['person-1', 'person-2']);
    gates[0]();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockCrm.findById.mock.calls.map(([id]) => id)).toEqual(['person-1', 'person-2', 'person-3']);
    gates[1]();
    gates[2]();
    await Promise.all(runs);
  });
});

describe('connecting a different Google account', () => {
  test('tells a different account from the same one', () => {
    expect(switchedGoogleAccount('old@example.test', 'new@example.test')).toBe(true);
    expect(switchedGoogleAccount('Ana@Example.test ', 'ana@example.test')).toBe(false);
    expect(switchedGoogleAccount(undefined, 'new@example.test')).toBe(false); // unknown before: left alone
    expect(switchedGoogleAccount('old@example.test', '')).toBe(false);
  });

  test('only my appointments from 3 months back on, all but cancelled, let go of the old account, and they are not marked as just changed', async () => {
    mockAppointment.updateMany.mockResolvedValue({ modifiedCount: 4 });
    expect(await forgetOtherAccountCopies(ME, ORG, NOW)).toBe(4);
    expect(mockAppointment.updateMany).toHaveBeenCalledWith({
      organizationId: ORG, createdBy: ME, entryType: { $in: ['appointment', null] },
      status: { $in: SENT_STATUSES }, startTime: { $gte: SEND_FROM },
      googleCalendarEventId: { $nin: [null, ''] },
    }, { $unset: { googleCalendarEventId: '' }, $set: { syncedWithGoogleCalendar: false } }, { timestamps: false });
  });

  test('after connecting a new account, they move to it before the sending starts', async () => {
    jest.spyOn(global, 'setTimeout').mockImplementation(((done: () => void) => { done(); return { unref() {} }; }) as any);
    database({ picked: [apt(1)] });
    mockCrm.findById.mockReturnValue({ select: () => ({ lean: async () => ({
      organizationId: ORG, googleCalendar: { calendarConnected: true, gmailAddress: 'new@example.test' } }) }) });
    mockAppointment.updateMany.mockResolvedValue({ modifiedCount: 1 });
    await sendAppointmentsAfterConnect(ME, 'old@example.test');
    expect(mockAppointment.updateMany).toHaveBeenCalledTimes(1);
    expect(mockAppointment.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mockCrm.findOneAndUpdate.mock.invocationCallOrder[0]);
    expect(mockLogger.info).toHaveBeenCalledWith({ crmUserId: ME, moved: 1 }, '[AppointmentsToGoogle] New Google account');

    jest.clearAllMocks();
    database({ picked: [apt(1)] });
    mockCrm.findById.mockReturnValue({ select: () => ({ lean: async () => ({
      organizationId: ORG, googleCalendar: { calendarConnected: true, gmailAddress: 'new@example.test' } }) }) });
    await sendAppointmentsAfterConnect(ME, 'NEW@example.test');
    expect(mockAppointment.updateMany).not.toHaveBeenCalled();
  });
});

describe('the connect step', () => {
  const source = () => fs.readFileSync(path.join(__dirname, '../../src/controllers/crmCalendar.controller.ts'), 'utf8');

  test('reads the account it had before saving the new one, only for a verified sign-in', () => {
    const code = source();
    const verified = code.indexOf('const verifiedState = readCalendarStateDetails(state);');
    const before = code.indexOf("const before = await CrmUser.findById(crmUserId).select('googleCalendar.gmailAddress').lean().catch(() => null);");
    const saved = code.indexOf('await CrmUser.findByIdAndUpdate(crmUserId, {');
    expect(verified).toBeGreaterThan(0);
    expect(before).toBeGreaterThan(verified);
    expect(saved).toBeGreaterThan(before);
  });

  test('sends after the first pull from Google, in the background', () => {
    const code = source();
    const pull = code.indexOf('googleCalendarService.syncCrmUserCalendar(crmUserId).catch(err => {');
    const send = code.indexOf('.then(() => sendAppointmentsAfterConnect(crmUserId, before?.googleCalendar?.gmailAddress));');
    const redirect = code.indexOf("backToAppointments('connected');");
    expect(pull).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(pull);
    expect(redirect).toBeGreaterThan(send); // nothing is awaited: the page comes back at once
    expect(code.slice(pull, send)).not.toContain('await');
  });
});

describe('presses are limited per person', () => {
  const appWith = () => {
    const app = express();
    app.use((req: any, _res, next) => { req.crmUser = { _id: req.headers['x-test-user'] }; next(); });
    app.post('/send', sendToGoogleLimiter, (_req, res) => res.status(200).json({ ok: true }));
    app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode || 500).json({ message: err.message }));
    return app;
  };
  beforeEach(() => { process.env.SKIP_RATE_LIMIT = 'false'; });
  afterAll(() => { delete process.env.SKIP_RATE_LIMIT; });

  test('20 presses in 10 minutes pass, the next one is told to wait, and others are not affected', async () => {
    const app = appWith();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1) statuses.push((await request(app).post('/send').set('x-test-user', 'limit-a')).status);
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    const last = await request(app).post('/send').set('x-test-user', 'limit-a');
    expect(last.status).toBe(429);
    expect(last.body.message).toBe(SEND_TO_GOOGLE_LIMIT_MESSAGE);
    expect((await request(app).post('/send').set('x-test-user', 'limit-b')).status).toBe(200);
  });
});
