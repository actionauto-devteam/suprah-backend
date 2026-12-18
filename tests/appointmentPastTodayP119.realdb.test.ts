const mockEmailCalls: Record<string, jest.Mock> = {};
const mockSendBookedText = jest.fn().mockResolvedValue(true);
jest.mock('../src/services/googleCalendar.service', () => ({
  __esModule: true,
  default: {
    syncAppointmentToGoogleCalendar: jest.fn().mockResolvedValue(undefined),
    deleteFromGoogleCalendar: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../src/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, {
    get: (_target, key: string) => {
      if (!mockEmailCalls[key]) mockEmailCalls[key] = jest.fn().mockResolvedValue(true);
      return mockEmailCalls[key];
    },
  }),
}));
jest.mock('../src/services/appointmentTexts.service', () => ({
  ...jest.requireActual('../src/services/appointmentTexts.service'),
  sendBookedText: (...args: unknown[]) => mockSendBookedText(...args),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/utils/safeNotification', () => ({
  notifyOrgAdmins: jest.fn().mockResolvedValue(undefined),
  notifyUsers: jest.fn().mockResolvedValue(undefined),
  safeCreateNotification: jest.fn().mockResolvedValue(undefined),
}));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import UserActivity from '../src/models/UserActivity.model';
import appointmentService from '../src/services/appointment.service';
import { crmCalendarController } from '../src/controllers/crmCalendar.controller';
import { zoneDateStr } from '../src/utils/companyTimezone';
import { CALENDAR_TZ } from '../src/constants/calendarTimezone';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const kamUser = new mongoose.Types.ObjectId();
const kamCrm = new mongoose.Types.ObjectId();
let slot = 0;
const NOON_DENVER = new Date('2026-12-15T19:00:00.000Z');

const denverDay = (value: Date) => zoneDateStr(value, CALENDAR_TZ);

function earlierToday() {
  slot += 1;
  const now = new Date();
  const start = new Date(now.getTime() - (60 + slot * 5) * 60 * 1000);
  expect(denverDay(start)).toBe(denverDay(now));
  return { startTime: start, endTime: new Date(start.getTime() + 4 * 60 * 1000) };
}

function laterSlot() {
  slot += 1;
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 4);
  start.setUTCHours(16, 0, 0, 0);
  start.setUTCMinutes(slot * 40);
  return { startTime: start, endTime: new Date(start.getTime() + 30 * 60 * 1000) };
}

function booking(times: { startTime: Date; endTime: Date }, customer: Record<string, unknown> = {}) {
  return {
    title: 'Walk-around video',
    type: 'other',
    entryType: 'appointment',
    participants: [],
    customerBooking: { isCustomerBooking: true, firstName: 'Kim', lastName: 'Video', phone: '+18015559119', email: 'kim.video@example.com', ...customer },
    ...times,
  } as any;
}

function callHandler(handler: any, req: Record<string, unknown>) {
  return new Promise<{ statusCode: number; body: any }>((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { resolve({ statusCode: this.statusCode, body }); return this; },
    };
    handler(req, res, (error: unknown) => (error ? reject(error) : resolve({ statusCode: res.statusCode, body: null })));
  });
}

const crmReq = (body: Record<string, unknown>) => ({
  body,
  params: {},
  query: {},
  crmUser: { _id: kamCrm, organizationId: orgId, fullName: 'Kamden Dodge' },
});

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    User.collection.deleteMany({ organizationId: orgId }),
    CrmUser.collection.deleteMany({ organizationId: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
    Appointment.collection.deleteMany({ organizationId: { $in: [ORG, orgId] } }),
    UserActivity.collection.deleteMany({ organizationId: { $in: [orgId, ORG] } }),
  ]);
}

describe('Real-DB: Phase 119 booked text choice and earlier times today (local test DB only)', () => {
  beforeAll(async () => {
    jest.useFakeTimers({ now: NOON_DENVER, advanceTimers: true, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'hrtime', 'performance'] });
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await cleanup();
    await Organization.collection.insertOne({ _id: orgId, name: 'Video Motors', slug: `p119-${orgId}`, status: 'active', metadata: {} } as any);
    await User.collection.insertOne({ _id: kamUser, organizationId: orgId, name: 'Kamden Dodge', email: `kamden-${ORG}@example.com`, role: 'employee', isActive: true, password: 'x' } as any);
    await CrmUser.collection.insertOne({
      _id: kamCrm, organizationId: orgId, fullName: 'Kamden Dodge', username: `u-${kamCrm}`, email: `kamden-${ORG}@example.com`, role: 'employee', isActive: true, password: 'x', isOffboarded: false, isSystem: false,
    } as any);
  });

  beforeEach(() => {
    mockSendBookedText.mockClear();
    for (const fn of Object.values(mockEmailCalls)) fn.mockClear();
  });

  afterAll(async () => {
    await cleanup();
    jest.useRealTimers();
  });

  it('CRM booking: an earlier time today is saved, with no booked text, no reminder and no invite email', async () => {
    const times = earlierToday();
    const result = await callHandler(crmCalendarController.createAppointment, crmReq(booking(times)));
    expect(result.statusCode).toBe(201);
    const saved: any = await Appointment.findById(result.body.data._id).lean();
    expect(saved.status).toBe('scheduled');
    expect(new Date(saved.startTime).getTime()).toBe(times.startTime.getTime());
    expect(saved.reminderSent).not.toBe(true);
    expect(mockSendBookedText).toHaveBeenCalledTimes(1);
    const actual = jest.requireActual('../src/services/appointmentTexts.service');
    await expect(actual.sendBookedText(saved._id)).resolves.toBe(false);
    expect(mockEmailCalls.sendAppointmentInvitation?.mock.calls.length ?? 0).toBe(0);
  });

  it('CRM booking: "Text the customer" off skips the booked text and does not save the choice on the appointment', async () => {
    const result = await callHandler(crmCalendarController.createAppointment, crmReq({ ...booking(laterSlot()), textCustomer: false }));
    expect(result.statusCode).toBe(201);
    expect(mockSendBookedText).not.toHaveBeenCalled();
    const saved: any = await Appointment.findById(result.body.data._id).lean();
    expect(saved).not.toHaveProperty('textCustomer');
  });

  it('CRM booking: the booked text still goes out when the box is on or not sent at all', async () => {
    const on = await callHandler(crmCalendarController.createAppointment, crmReq({ ...booking(laterSlot()), textCustomer: true }));
    const missing = await callHandler(crmCalendarController.createAppointment, crmReq(booking(laterSlot())));
    expect(on.statusCode).toBe(201);
    expect(missing.statusCode).toBe(201);
    expect(mockSendBookedText).toHaveBeenCalledTimes(2);
    expect(mockEmailCalls.sendAppointmentInvitation?.mock.calls.length ?? 0).toBe(2);
  });

  it('CRM booking: a past day is saved with how the visit went, and the customer gets nothing (2026-12-19)', async () => {
    const start = new Date(Date.now() - 26 * 60 * 60 * 1000);
    const result = await callHandler(crmCalendarController.createAppointment, crmReq({
      ...booking({ startTime: start, endTime: new Date(start.getTime() + 30 * 60 * 1000) }), visitResult: 'completed',
    }));
    expect(result.statusCode).toBe(201);
    const saved: any = await Appointment.findById(result.body.data._id).lean();
    expect(saved).toMatchObject({ status: 'completed', customerMessagesOff: true });
    const actual = jest.requireActual('../src/services/appointmentTexts.service');
    await expect(actual.sendBookedText(saved._id)).resolves.toBe(false);
    expect(mockEmailCalls.sendAppointmentInvitation?.mock.calls.length ?? 0).toBe(0);
  });

  it('other booking paths still block an earlier time today', async () => {
    const times = earlierToday();
    await expect(appointmentService.createAppointment(String(kamCrm), ORG, booking(times)))
      .rejects.toMatchObject({ statusCode: 400, message: 'Cannot schedule appointments in the past' });
  });
});
