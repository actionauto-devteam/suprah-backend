const mockSendAutomatedSms = jest.fn();
const mockSendSystemSms = jest.fn();

jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/services/communication.service', () => ({
  ...jest.requireActual('../src/services/communication.service'),
  sendAutomatedSms: (...args: unknown[]) => mockSendAutomatedSms(...args),
  sendSystemSms: (...args: unknown[]) => mockSendSystemSms(...args),
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import CrmLocation from '../src/models/CrmLocation.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import BookingLink from '../src/models/BookingLink.model';
import Notification from '../src/models/Notification.model';
import Vehicle from '../src/models/Vehicle.model';
import publicRoutes from '../src/routes/onlineBookingPublic.routes';
import { saveBookingSettingsHandler } from '../src/controllers/onlineBooking.controller';
import crmCalendarController from '../src/controllers/crmCalendar.controller';
import { computeAliasKeys } from '../src/services/crmLocation.service';
import { mapsUrl } from '../src/services/onlineBooking.service';
import { runAppointmentReminderSweep, sendReminderFor } from '../src/schedulers/appointmentReminder.scheduler';
import {
  REMINDER_LEAD_MINUTES,
  answerNoShowReply,
  cancelByCustomerText,
  noShowTextFor,
  pickNewTimeReply,
  runDayBeforeReminderSweep,
  sendBookedText,
} from '../src/services/appointmentTexts.service';
import {
  BRING_LIST,
  buildBookedText,
  buildCancelledText,
  buildDayBeforeText,
  buildNoShowText,
  buildRepChangeText,
  buildSoonText,
  cleanFirstName,
  visitLabel,
  whenText,
} from '../src/utils/appointmentText';
import { NOT_INTERESTED_KEYWORDS, normalizeSmsCommand } from '../src/utils/smsKeywords';

const tz = 'America/Denver';
const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ids = {
  bethUser: new mongoose.Types.ObjectId(),
  coleUser: new mongoose.Types.ObjectId(),
  bethCrm: new mongoose.Types.ObjectId(),
  coleCrm: new mongoose.Types.ObjectId(),
  miaCrm: new mongoose.Types.ObjectId(),
  danCrm: new mongoose.Types.ObjectId(),
  vehicle: new mongoose.Types.ObjectId(),
};
const crmUsers: Record<string, any> = {};
let current: any = null;

const app = express();
app.use(express.json());
app.use('/api/booking', publicRoutes);
app.use((req: any, _res, next) => {
  req.crmUser = current;
  req.orgId = ORG;
  next();
});
app.put('/api/crm/booking/settings', saveBookingSettingsHandler);
app.get('/api/crm/calendar/team', crmCalendarController.getTeamStatus);
app.post('/api/crm/calendar/appointments', crmCalendarController.createAppointment);
app.put('/api/crm/calendar/appointments/:id', crmCalendarController.updateAppointment);
app.post('/api/crm/calendar/appointments/:id/cancel', crmCalendarController.cancelAppointment);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const as = (who: 'beth' | 'mia') => {
  current = crmUsers[who];
  return request(app);
};

const OREM_ADDRESS = '1 Main St, Orem, UT 84057';
const dayPlus = (n: number) => formatInTimeZone(new Date(Date.now() + n * 24 * 60 * 60 * 1000), tz, 'yyyy-MM-dd');
const at = (date: string, time: string) => fromZonedTime(`${date}T${time}:00`, tz);
const allWeek = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '08:00', close: '20:00' }));
const tokenOf = (url: string) => url.split('/book/')[1];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let phoneSerial = 0;
const nextPhone = () => `+1801555${String(8000 + (++phoneSerial)).slice(-4)}`;

async function makeLead(phone: string) {
  return Lead.create({
    organizationId: orgId, createdBy: ids.bethUser, firstName: 'Pat', lastName: 'Lee', phone,
    source: 'Website Inquiry', channel: 'web', status: 'New', location: 'Action Auto - Orem',
    vehicle: { year: '2022', make: 'Toyota', model: 'Tacoma' },
  });
}

const textsTo = (phone: string) => mockSendAutomatedSms.mock.calls.map((call) => call[0]).filter((sms) => sms.toPhone === phone);

async function waitForText(phone: string, match: (body: string) => boolean, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const hit = textsTo(phone).find((sms) => match(String(sms.body)));
    if (hit) return hit;
    await pause(50);
  }
  throw new Error(`No matching text to ${phone}`);
}

async function staffBook(start: Date, extra: Record<string, unknown> = {}) {
  const phone = nextPhone();
  const lead = await makeLead(phone);
  const res = await as('beth').post('/api/crm/calendar/appointments').send({
    title: 'Test drive', type: 'test-drive', entryType: 'appointment',
    startTime: start.toISOString(), endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
    participants: [], leadId: String(lead._id), vehicleIds: [String(ids.vehicle)],
    customerBooking: { firstName: 'Pat', lastName: 'Lee', email: '', phone, isCustomerBooking: true },
    salespersonUserId: String(ids.bethUser), allowDoubleBooking: true, ...extra,
  });
  expect(res.status).toBe(201);
  const booked = await waitForText(phone, (body) => body.startsWith("You're booked"));
  await pause(100);
  const appointment: any = await Appointment.findById(res.body.data._id).lean();
  return { phone, lead, appointment, booked };
}

beforeAll(async () => {
  const dbName = mongoose.connection.db?.databaseName || '';
  if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) throw new Error(`Refusing to run against ${dbName}`);
  await Organization.collection.insertOne({ _id: orgId, name: 'Texts Test Dealer', slug: `texts-${orgId}`, status: 'active', metadata: {} } as any);
  await User.collection.insertMany([
    { _id: ids.bethUser, name: 'Beth Rep', email: `beth-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true },
    { _id: ids.coleUser, name: 'Cole Rep', email: `cole-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true },
  ] as any[]);
  await CrmUser.collection.insertMany([
    { _id: ids.bethCrm, organizationId: orgId, fullName: 'Beth Rep', username: `b-${ids.bethCrm}`, email: `beth-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
    { _id: ids.coleCrm, organizationId: orgId, fullName: 'Cole Rep', username: `c-${ids.coleCrm}`, email: `cole-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
    { _id: ids.miaCrm, organizationId: orgId, fullName: 'Mia Manager', username: `m-${ids.miaCrm}`, email: `mia-${orgId}@example.com`, role: 'manager', isActive: true, password: 'x' },
    { _id: ids.danCrm, organizationId: orgId, fullName: 'Dan Desk', username: `d-${ids.danCrm}`, email: `dan-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x', googleCalendar: { calendarConnected: true, lastSyncAt: new Date('2026-12-03T15:30:00Z') } },
    { _id: new mongoose.Types.ObjectId(), organizationId: orgId, fullName: 'Ava System', username: `s-${orgId}`, email: `ava-${orgId}@example.com`, role: 'employee', isActive: true, isSystem: true, password: 'x' },
    { _id: new mongoose.Types.ObjectId(), organizationId: orgId, fullName: 'Old Rep', username: `o-${orgId}`, email: `old-${orgId}@example.com`, role: 'employee', isActive: true, isOffboarded: true, password: 'x' },
    { _id: new mongoose.Types.ObjectId(), organizationId: orgId, fullName: 'Off Rep', username: `f-${orgId}`, email: `off-${orgId}@example.com`, role: 'employee', isActive: false, password: 'x' },
    { _id: new mongoose.Types.ObjectId(), organizationId: new mongoose.Types.ObjectId(), fullName: 'Other Dealer Rep', username: `x-${orgId}`, email: `x-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x', googleCalendar: { calendarConnected: true } },
  ] as any[]);
  for (const who of ['beth', 'mia'] as const) crmUsers[who] = await CrmUser.findById(who === 'beth' ? ids.bethCrm : ids.miaCrm).lean();
  const actor = { userId: String(ids.miaCrm), name: 'Mia Manager', role: 'manager' };
  for (const [code, name, prefix] of [['orem', 'Action Auto Orem', 'M'], ['lehi', 'Action Auto Lehi', 'L']]) {
    await CrmLocation.collection.insertOne({
      organizationId: ORG, code, name, aliases: [], aliasKeys: computeAliasKeys(code, name, []), stockPrefixes: [prefix], status: 'active', revision: 1,
      createdBy: actor, updatedBy: actor, createdAt: new Date(), updatedAt: new Date(),
    } as any);
  }
  const saved = await as('mia').put('/api/crm/booking/settings').send({
    slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 60,
    stores: [{ code: 'orem', address: OREM_ADDRESS, hours: allWeek }, { code: 'lehi', address: '2 Center St, Lehi, UT 84043', hours: allWeek }],
  });
  expect(saved.status).toBe(200);
  await Vehicle.collection.insertOne({
    _id: ids.vehicle, organizationId: ORG, vin: '1FTFW1E50PFA12345', year: 2023, make: 'Ford', modelName: 'F-150', trim: 'XLT',
    status: 'Ready for Sale', isDeleted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date(),
  } as any);
});

beforeEach(() => {
  mockSendAutomatedSms.mockReset();
  mockSendAutomatedSms.mockResolvedValue(true);
  mockSendSystemSms.mockReset();
  mockSendSystemSms.mockResolvedValue({ status: 'queued' });
});

describe('Phase 91: text wording', () => {
  const facts = {
    firstName: 'Pat', visit: 'Test drive', kind: 'test-drive', start: fromZonedTime('2026-12-10T14:00:00', tz), vehicleName: '2023 Ford F-150 XLT', vinTail: 'A12345', moreVehicles: 1,
    storeName: 'Action Auto Orem', address: OREM_ADDRESS, directionsUrl: 'https://maps.example/orem', repFirstName: 'Beth',
  };
  const sameDay = fromZonedTime('2026-12-10T12:00:00', tz);

  test('every text has labels and details, never an emoji', () => {
    const all = [
      buildBookedText(facts),
      buildBookedText(facts, { bringList: true }),
      buildDayBeforeText(facts),
      buildSoonText(facts, sameDay),
      buildNoShowText(facts, 'Beth from Action Auto', 'https://suprah.example/book/abc', sameDay),
      buildCancelledText(facts, null, { greet: true }),
      buildRepChangeText({ ...facts, repFirstName: 'Cole' }),
    ];
    expect(all[0]).toBe([
      "You're booked, Pat!",
      'Test drive: Thu, Dec 10 at 2:00 PM',
      'This is an in-person test drive at the dealership.',
      'Vehicle: 2023 Ford F-150 XLT, VIN ending A12345 (+1 more)',
      `Address: Action Auto Orem, ${OREM_ADDRESS}`,
      'Directions: https://maps.example/orem',
      'Rep: Beth',
      'Reply RESCHEDULE or CANCEL to make changes. Reply STOP to opt out.',
    ].join('\n'));
    expect(all[1]).toContain(`Rep: Beth\n${BRING_LIST}\nReply RESCHEDULE or CANCEL`);
    expect(all[2]).toBe([
      'Hi Pat, reminder of your in-person test drive tomorrow at 2:00 PM with Beth for the 2023 Ford F-150 XLT (VIN ending A12345).',
      `Address: Action Auto Orem, ${OREM_ADDRESS}`,
      'Directions: https://maps.example/orem',
      'Reply YES to confirm or RESCHEDULE to change. Reply STOP to opt out.',
    ].join('\n'));
    expect(all[3]).toMatch(/^See you soon, Pat! Your in-person test drive is today at 2:00 PM\.\n/);
    expect(all[3]).toContain(`\n${BRING_LIST}\nReply YES to confirm or RESCHEDULE to change.`);
    expect(all[4]).toBe([
      "Hi Pat, this is Beth from Action Auto. We noticed you couldn't make it to your test drive for the 2023 Ford F-150 XLT today.",
      'Reply RESCHEDULE to pick a new time, or NOT INTERESTED if you no longer want to come in.',
      'Book a new time here: https://suprah.example/book/abc',
      'Reply STOP to opt out.',
    ].join('\n'));
    expect(all[5]).toBe([
      'Hi Pat, your test drive for the 2023 Ford F-150 XLT (VIN ending A12345) on Thu, Dec 10 at 2:00 PM has been cancelled.',
      "Reply to this text anytime if you'd like a new time.",
      'Reply STOP to opt out.',
    ].join('\n'));
    expect(all[6]).toBe('Hi Pat, your test drive on Thu, Dec 10 at 2:00 PM is still on. Cole will be helping you now.\nReply STOP to opt out.');
    for (const text of all) expect(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text)).toBe(false);
    expect(buildBookedText({ ...facts, firstName: cleanFirstName('unknown') })).toMatch(/^You're booked!\n/);
    expect(BRING_LIST).toBe("Please bring your driver's license and proof of insurance. Trading in? Bring the title and keys.");
  });

  test('a phone or video appointment never gets the address, directions or the bring list', () => {
    const call = { ...facts, visit: visitLabel('phone'), kind: 'phone', remote: true };
    expect(buildSoonText(call, sameDay)).toBe('Hi, Pat, Beth will call you today at 2:00 PM.\nReply YES to confirm or RESCHEDULE to change. Reply STOP to opt out.');
    const booked = buildBookedText(call, { bringList: true });
    expect(booked).toMatch(/^You're booked, Pat!\nPhone call: Thu, Dec 10 at 2:00 PM\n/);
    expect(booked).not.toMatch(/Address:|Directions:|driver's license/);
    expect(buildDayBeforeText({ ...call, visit: visitLabel('Video') })).not.toMatch(/Address:|Directions:/);
    expect(visitLabel('video')).toBe('Video call');
    expect(visitLabel('meeting')).toBe('Appointment');
  });

  test('NOT INTERESTED is understood with any spacing, case, curly apostrophe or period', () => {
    for (const reply of ['not interested', '  Not   Interested. ', 'I’m not interested!', 'no longer interested', 'NOT INTERESTED ANYMORE']) {
      expect(NOT_INTERESTED_KEYWORDS.has(normalizeSmsCommand(reply))).toBe(true);
    }
    expect(NOT_INTERESTED_KEYWORDS.has(normalizeSmsCommand('not interested in the truck, but the car yes'))).toBe(false);
  });
});

describe('Phase 91: texts for staff bookings', () => {
  test('a staff booking texts the customer the details, and the 2-hour reminder is the default', async () => {
    expect(REMINDER_LEAD_MINUTES).toBe(120);
    const start = at(dayPlus(3), '14:00');
    const { phone, lead, appointment } = await staffBook(start);
    const sms = await waitForText(phone, (body) => body.startsWith("You're booked"));
    expect(sms.body).toBe([
      "You're booked, Pat!",
      `Test drive: ${whenText(start)}`,
      'This is an in-person test drive at the dealership.',
      'Vehicle: 2023 Ford F-150 XLT, VIN ending A12345',
      `Address: Action Auto Orem, ${OREM_ADDRESS}`,
      `Directions: ${mapsUrl(OREM_ADDRESS)}`,
      'Rep: Beth',
      'Reply RESCHEDULE or CANCEL to make changes. Reply STOP to opt out.',
    ].join('\n'));
    expect(String(sms.leadId)).toBe(String(lead._id));
    expect(textsTo(phone)).toHaveLength(1);
    const saved: any = await Appointment.findById(appointment._id).lean();
    expect(saved.confirmationRequestedAt).toBeTruthy();
    expect(saved.reminderSent).toBe(false);
  });

  test('a vehicle from another dealership is never named; the lead’s own vehicle is used instead', async () => {
    const otherVehicle = new mongoose.Types.ObjectId();
    await Vehicle.collection.insertOne({
      _id: otherVehicle, organizationId: String(new mongoose.Types.ObjectId()), vin: '5YJ3E1EA7KF999999', year: 2019, make: 'Tesla', modelName: 'Model 3',
      status: 'Ready for Sale', isDeleted: false, isArchived: false, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    const { booked } = await staffBook(at(dayPlus(3), '16:00'), { vehicleIds: [String(otherVehicle)] });
    expect(booked.body).toContain('\nVehicle: 2022 Toyota Tacoma\n');
    expect(booked.body).not.toMatch(/Tesla|999999/);
  });

  test('a visit less than 2 hours away gets the bring list in the booked text and no separate 2-hour reminder', async () => {
    const start = new Date(Date.now() + 90 * 60_000);
    const { phone, appointment } = await staffBook(start);
    const sms = await waitForText(phone, (body) => body.startsWith("You're booked"));
    expect(sms.body).toContain(`Rep: Beth\n${BRING_LIST}\nReply RESCHEDULE or CANCEL`);
    const saved: any = await Appointment.findById(appointment._id).lean();
    expect(saved.reminderSent).toBe(true);
    const { runAppointmentReminderSweep } = await import('../src/schedulers/appointmentReminder.scheduler');
    await runAppointmentReminderSweep();
    expect(mockSendSystemSms.mock.calls.some((call) => call[0].toPhone === phone)).toBe(false);
  });

  test('if the booked text cannot go out, the 2-hour reminder is kept for later', async () => {
    mockSendAutomatedSms.mockResolvedValue(false);
    const start = new Date(Date.now() + 100 * 60_000);
    const { phone, appointment } = await staffBook(start);
    await waitForText(phone, (body) => body.startsWith("You're booked"));
    await pause(100);
    const saved: any = await Appointment.findById(appointment._id).lean();
    expect(saved.reminderSent).toBe(false);
    expect(saved.reminderSentAt ?? null).toBeNull();
    expect(saved.confirmationRequestedAt ?? null).toBeNull();
  });

  test('the 2-hour reminder of a staff booking has the store, directions and the bring list', async () => {
    const start = at(dayPlus(4), '15:00');
    const { phone, appointment } = await staffBook(start);
    await sendReminderFor(appointment);
    const sms = mockSendSystemSms.mock.calls.map((call) => call[0]).find((call) => call.toPhone === phone);
    expect(sms.body).toBe([
      `See you soon, Pat! Your test drive is on ${whenText(start)}.`,
      `Address: Action Auto Orem, ${OREM_ADDRESS}`,
      `Directions: ${mapsUrl(OREM_ADDRESS)}`,
      BRING_LIST,
      'Reply YES to confirm or RESCHEDULE to change. Reply STOP to opt out.',
    ].join('\n'));
  });

  test('the day-before reminder goes to every customer visit once, between 9 AM and 8 PM, but not to same-day or cancelled bookings', async () => {
    const start = at(dayPlus(2), '11:00');
    const { phone, appointment } = await staffBook(start);
    const cancelled = await staffBook(at(dayPlus(2), '12:00'));
    await Appointment.updateOne({ _id: cancelled.appointment._id }, { $set: { status: 'cancelled' } });
    const internal = await Appointment.create({
      organizationId: ORG, title: 'Team meeting', startTime: at(dayPlus(2), '13:00'), endTime: at(dayPlus(2), '13:30'), type: 'in-person', entryType: 'appointment', status: 'scheduled',
      createdBy: ids.bethCrm, createdByModel: 'CrmUser', participants: [ids.bethCrm], participantModel: 'CrmUser',
      customerBooking: { firstName: 'Not', lastName: 'Customer', email: '', phone: nextPhone(), isCustomerBooking: false },
    });
    mockSendAutomatedSms.mockClear();
    expect((await runDayBeforeReminderSweep(at(dayPlus(1), '08:45'))).sent).toBe(0);
    expect((await runDayBeforeReminderSweep(at(dayPlus(1), '20:15'))).sent).toBe(0);
    await runDayBeforeReminderSweep(at(dayPlus(1), '09:30'));
    expect(textsTo(phone).map((sms) => sms.body)).toEqual([[
      'Hi Pat, reminder of your test drive tomorrow at 11:00 AM with Beth for the 2023 Ford F-150 XLT (VIN ending A12345).',
      `Address: Action Auto Orem, ${OREM_ADDRESS}`,
      `Directions: ${mapsUrl(OREM_ADDRESS)}`,
      'Reply YES to confirm or RESCHEDULE to change. Reply STOP to opt out.',
    ].join('\n')]);
    expect(textsTo(cancelled.phone)).toHaveLength(0);
    expect(textsTo(String(internal.customerBooking?.phone))).toHaveLength(0);
    expect(((await Appointment.findById(appointment._id).lean()) as any).dayBeforeReminderSentAt).toBeTruthy();
    await runDayBeforeReminderSweep(at(dayPlus(1), '11:00'));
    expect(textsTo(phone)).toHaveLength(1);

    const sameDay = await staffBook(at(dayPlus(1), '18:00'));
    mockSendAutomatedSms.mockClear();
    await runDayBeforeReminderSweep(at(dayPlus(0), '19:30'));
    expect(textsTo(sameDay.phone)).toHaveLength(0);
  });

  test('a staff booking for a phone call gets no address or directions', async () => {
    const start = at(dayPlus(12), '10:00');
    const { phone, appointment, booked } = await staffBook(start, { type: 'phone', title: 'Phone call' });
    expect(booked.body).toBe([
      "You're booked, Pat!",
      `Phone call: ${whenText(start)}`,
      'Beth will call you at that time.',
      'Vehicle: 2023 Ford F-150 XLT, VIN ending A12345',
      'Rep: Beth',
      'Reply RESCHEDULE or CANCEL to make changes. Reply STOP to opt out.',
    ].join('\n'));
    await sendReminderFor(appointment);
    const sms = mockSendSystemSms.mock.calls.map((call) => call[0]).find((call) => call.toPhone === phone);
    expect(sms.body).toBe(`Hi, Pat, Beth will call you on ${whenText(start)}.\nReply YES to confirm or RESCHEDULE to change. Reply STOP to opt out.`);
  });

  test('if the details cannot be loaded, the 2-hour reminder is not used up, and the reminder still goes out with the basics', async () => {
    const phone = nextPhone();
    const lead = await makeLead(phone);
    const start = new Date(Date.now() + 90 * 60_000);
    const { insertedId } = await Appointment.collection.insertOne({
      organizationId: ORG, title: 'Test drive', type: 'test-drive', entryType: 'appointment', status: 'scheduled',
      startTime: start, endTime: new Date(start.getTime() + 30 * 60_000), leadId: lead._id,
      createdBy: ids.bethCrm, createdByModel: 'CrmUser', participants: [ids.bethCrm], participantModel: 'CrmUser', guestEmails: [],
      customerBooking: { firstName: 'Pat', lastName: 'Lee', email: '', phone, isCustomerBooking: true },
      salesperson: { userId: ids.bethUser, crmUserId: ids.bethCrm, name: 'Beth Rep' },
      reminderSent: false, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    const failOnce = () => jest.spyOn(Lead, 'findOne').mockImplementationOnce((() => ({ select: () => ({ lean: () => Promise.reject(new Error('lookup failed')) }) })) as any);
    const first = failOnce();
    await expect(sendBookedText(insertedId)).rejects.toThrow('lookup failed');
    first.mockRestore();
    expect(((await Appointment.findById(insertedId).lean()) as any).reminderSent).toBe(false);
    expect(textsTo(phone)).toHaveLength(0);

    const second = failOnce();
    await sendReminderFor(await Appointment.findById(insertedId).lean());
    second.mockRestore();
    const sms = mockSendSystemSms.mock.calls.map((call) => call[0]).find((call) => call.toPhone === phone);
    expect(sms.body).toMatch(/^See you soon, Pat! Your test drive is (today at|on) [^\n]+\.\n/);
    expect(sms.body).toContain(`\n${BRING_LIST}\nReply YES to confirm or RESCHEDULE to change. Reply STOP to opt out.`);
    expect(sms.body).not.toContain('Address:');
  });

  test('a 2-hour reminder due before 8 AM waits until 8 AM, unless the visit is too early to wait', async () => {
    const day = dayPlus(13);
    const later = await staffBook(at(day, '08:45'));
    const early = await staffBook(at(day, '08:15'));
    mockSendSystemSms.mockClear();
    await runAppointmentReminderSweep(at(day, '07:00'));
    const at7 = mockSendSystemSms.mock.calls.map((call) => call[0].toPhone);
    expect(at7).toContain(early.phone);
    expect(at7).not.toContain(later.phone);
    expect(((await Appointment.findById(later.appointment._id).lean()) as any).reminderSent).toBe(false);
    await runAppointmentReminderSweep(at(day, '08:00'));
    expect(mockSendSystemSms.mock.calls.map((call) => call[0].toPhone)).toContain(later.phone);
  });

  test('no day-before reminder on the day a visit was moved, because the "moved" text already went out', async () => {
    const { phone, appointment } = await staffBook(at(dayPlus(15), '10:00'));
    const next = at(dayPlus(1), '16:30');
    const res = await as('beth').put(`/api/crm/calendar/appointments/${appointment._id}`).send({
      startTime: next.toISOString(), endTime: new Date(next.getTime() + 30 * 60_000).toISOString(),
    });
    expect(res.status).toBe(200);
    await Appointment.collection.updateOne({ _id: appointment._id }, { $set: { createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } });
    mockSendAutomatedSms.mockClear();
    await runDayBeforeReminderSweep(at(dayPlus(0), '12:00'));
    expect(textsTo(phone)).toHaveLength(0);
    await Appointment.collection.updateOne({ _id: appointment._id }, { $set: { 'rescheduleNotice.updatedAt': new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } });
    await runDayBeforeReminderSweep(at(dayPlus(0), '12:00'));
    expect(textsTo(phone).map((sms) => sms.body)[0]).toMatch(/^Hi Pat, reminder of your test drive tomorrow at 4:30 PM with Beth/);
  });
});

describe('Phase 91: replies and the no-show text', () => {
  test('the no-show text has the vehicle, RESCHEDULE / NOT INTERESTED and a fresh booking link', async () => {
    const { appointment } = await staffBook(at(dayPlus(5), '10:00'));
    await Appointment.updateOne({ _id: appointment._id }, { $set: { status: 'no-show' } });
    const text = await noShowTextFor(appointment, 'Beth from Texts Test Dealer');
    const lines = text.split('\n');
    expect(lines[0]).toBe(`Hi Pat, this is Beth from Texts Test Dealer. We noticed you couldn't make it to your test drive for the 2023 Ford F-150 XLT on ${formatInTimeZone(appointment.startTime, tz, 'EEE, MMM d')}.`);
    expect(lines[1]).toBe('Reply RESCHEDULE to pick a new time, or NOT INTERESTED if you no longer want to come in.');
    expect(lines[2]).toMatch(/^Book a new time here: .+\/book\/[A-Za-z0-9_-]{16}$/);
    expect(lines[3]).toBe('Reply STOP to opt out.');
    const view = (await request(app).get(`/api/booking/${tokenOf(lines[2])}`)).body.data;
    expect(view).toMatchObject({ booked: null, store: { name: 'Action Auto Orem' } });
  });

  test('RESCHEDULE sends a link that moves the same appointment', async () => {
    const first = at(dayPlus(6), '10:00');
    const { lead, appointment } = await staffBook(first);
    const reply = await pickNewTimeReply(appointment);
    expect(reply).toMatch(/^No problem, Pat\. Pick a new time here: .+\/book\/[A-Za-z0-9_-]{16}$/);
    const token = tokenOf(String(reply));
    const view = (await request(app).get(`/api/booking/${token}`)).body.data;
    expect(view).toMatchObject({ canChange: true });
    expect(view.booked.start).toBe(first.toISOString());
    const next = at(dayPlus(7), '11:30');
    const moved = await request(app).post(`/api/booking/${token}/change`).send({ start: next.toISOString() });
    expect(moved.status).toBe(200);
    expect(await Appointment.countDocuments({ leadId: lead._id })).toBe(1);
    const saved: any = await Appointment.findById(appointment._id).lean();
    expect(saved.startTime.toISOString()).toBe(next.toISOString());
    expect(saved.vehicleIds.map(String)).toEqual([String(ids.vehicle)]);
  });

  test('CANCEL cancels the appointment, replies with a booking link, and tells the rep', async () => {
    const { phone, lead, appointment } = await staffBook(at(dayPlus(8), '10:00'));
    const statusBefore = ((await Lead.findById(lead._id).lean()) as any).status;
    mockSendAutomatedSms.mockClear();
    await cancelByCustomerText(appointment, 'cancel');
    const saved: any = await Appointment.findById(appointment._id).lean();
    expect(saved.status).toBe('cancelled');
    expect(saved.changeHistory.at(-1)).toMatchObject({ action: 'cancelled', byName: 'Pat Lee (by text)' });
    const [sms] = textsTo(phone);
    expect(sms.body).toMatch(new RegExp(`^Your test drive for the 2023 Ford F-150 XLT \\(VIN ending A12345\\) on ${whenText(appointment.startTime)} has been cancelled\\.\\nWant a new time\\? Book here: .+/book/[A-Za-z0-9_-]{16}$`));
    const link: any = await BookingLink.findOne({ leadId: lead._id, createdByName: 'Appointment texts' }).sort({ createdAt: -1 }).lean();
    expect(link.appointmentId ?? null).toBeNull();
    const notice: any = await Notification.findOne({ 'metadata.appointmentId': String(appointment._id), title: 'Cancelled by text' }).lean();
    expect(notice?.message).toBe(`Pat Lee cancelled their test drive for ${whenText(appointment.startTime)} by text.`);
    expect(notice?.metadata?.route).toBe(`/crm/leads?leadId=${lead._id}`);
    expect(((await Lead.findById(lead._id).lean()) as any).status).toBe(statusBefore);
  });

  test('NOT INTERESTED cancels an upcoming visit with a thank-you, leaves the lead status, and tells the rep', async () => {
    const { phone, lead, appointment } = await staffBook(at(dayPlus(8), '12:00'));
    const statusBefore = ((await Lead.findById(lead._id).lean()) as any).status;
    mockSendAutomatedSms.mockClear();
    await cancelByCustomerText(appointment, 'not_interested');
    expect(((await Appointment.findById(appointment._id).lean()) as any).status).toBe('cancelled');
    expect(textsTo(phone).map((sms) => sms.body)).toEqual(['Thanks for letting us know, Pat. If anything changes, just text us here.']);
    const notice: any = await Notification.findOne({ 'metadata.appointmentId': String(appointment._id), title: 'Not interested anymore' }).lean();
    expect(notice?.message).toBe(`Pat Lee said they're not interested anymore. Their test drive for ${whenText(appointment.startTime)} was cancelled.`);
    expect(((await Lead.findById(lead._id).lean()) as any).status).toBe(statusBefore);
  });

  test('if Suprah cannot cancel it, the customer gets no "cancelled" text and the rep is asked to cancel it', async () => {
    const phone = nextPhone();
    const lead = await makeLead(phone);
    const start = at(dayPlus(8), '15:00');
    const { insertedId } = await Appointment.collection.insertOne({
      organizationId: ORG, title: 'Test drive', type: 'test-drive', entryType: 'appointment', status: 'scheduled',
      startTime: start, endTime: new Date(start.getTime() + 30 * 60_000), leadId: lead._id,
      createdBy: new mongoose.Types.ObjectId(), createdByModel: 'CrmUser', participants: [ids.bethCrm], participantModel: 'CrmUser', guestEmails: [],
      customerBooking: { firstName: 'Pat', lastName: 'Lee', email: '', phone, isCustomerBooking: true },
      salesperson: { userId: ids.bethUser, crmUserId: ids.bethCrm, name: 'Beth Rep' },
      reminderSent: false, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    await cancelByCustomerText(insertedId, 'cancel');
    expect(((await Appointment.findById(insertedId).lean()) as any).status).toBe('scheduled');
    expect(textsTo(phone)).toHaveLength(0);
    const notice: any = await Notification.findOne({ 'metadata.appointmentId': String(insertedId) }).lean();
    expect(notice).toMatchObject({ title: 'Cancel request by text', type: 'appointment_updated' });
    expect(notice.message).toBe(`Pat Lee replied CANCEL to their test drive for ${whenText(start)}, but Suprah couldn't cancel it. Please cancel it from the appointment.`);
  });

  test('after a no-show, RESCHEDULE gets a new-booking link and NOT INTERESTED gets a thank-you; the no-show stays', async () => {
    const missed = await staffBook(at(dayPlus(9), '10:00'));
    await Appointment.updateOne({ _id: missed.appointment._id }, { $set: { status: 'no-show' } });
    mockSendAutomatedSms.mockClear();
    await answerNoShowReply(missed.appointment, 'reschedule');
    expect(textsTo(missed.phone)[0].body).toMatch(/^No problem, Pat\. Pick a new time here: .+\/book\/[A-Za-z0-9_-]{16}$/);
    const link: any = await BookingLink.findOne({ leadId: missed.lead._id, createdByName: 'Appointment texts' }).lean();
    expect(link.appointmentId ?? null).toBeNull();
    expect(await Notification.exists({ 'metadata.appointmentId': String(missed.appointment._id), type: 'appointment_reschedule_requested' })).toBeTruthy();
    const rescheduleNotice: any = await Notification.findOne({ 'metadata.appointmentId': String(missed.appointment._id), type: 'appointment_reschedule_requested' }).lean();
    expect(rescheduleNotice?.metadata?.route).toBe(`/crm/leads?leadId=${missed.lead._id}`);

    const gone = await staffBook(at(dayPlus(9), '12:00'));
    await Appointment.updateOne({ _id: gone.appointment._id }, { $set: { status: 'no-show' } });
    mockSendAutomatedSms.mockClear();
    await answerNoShowReply(gone.appointment, 'not_interested');
    expect(textsTo(gone.phone).map((sms) => sms.body)).toEqual(['Thanks for letting us know, Pat. If anything changes, just text us here.']);
    expect(((await Appointment.findById(gone.appointment._id).lean()) as any).status).toBe('no-show');
    const notice: any = await Notification.findOne({ 'metadata.appointmentId': String(gone.appointment._id), title: 'Not interested anymore' }).lean();
    expect(notice?.message).toBe("Pat Lee missed their test drive and said they're not interested anymore.");
  });
});

describe('Phase 91: staff changes', () => {
  test('staff cancel texts the customer only when "Text the customer" is ticked', async () => {
    const ticked = await staffBook(at(dayPlus(10), '10:00'));
    await waitForText(ticked.phone, (body) => body.startsWith("You're booked"));
    const res = await as('beth').post(`/api/crm/calendar/appointments/${ticked.appointment._id}/cancel`).send({ textCustomer: true });
    expect(res.status).toBe(200);
    const sms = await waitForText(ticked.phone, (body) => body.includes('has been cancelled'));
    expect(sms.body).toMatch(new RegExp(`^Hi Pat, your test drive for the 2023 Ford F-150 XLT \\(VIN ending A12345\\) on ${whenText(ticked.appointment.startTime)} has been cancelled\\.\\nWant a new time\\? Book here: .+/book/[A-Za-z0-9_-]{16}\\nReply STOP to opt out\\.$`));

    const quiet = await staffBook(at(dayPlus(10), '12:00'));
    await waitForText(quiet.phone, (body) => body.startsWith("You're booked"));
    expect((await as('beth').post(`/api/crm/calendar/appointments/${quiet.appointment._id}/cancel`).send({})).status).toBe(200);
    await pause(300);
    expect(textsTo(quiet.phone).some((sms) => String(sms.body).includes('has been cancelled'))).toBe(false);

    expect((await as('beth').post(`/api/crm/calendar/appointments/${quiet.appointment._id}/cancel`).send({ textCustomer: true })).status).toBe(200);
    await pause(300);
    expect(textsTo(quiet.phone).some((sms) => String(sms.body).includes('has been cancelled'))).toBe(false);
  });

  test('a new rep gets a "still on" text, but not when the time changes too', async () => {
    const swapped = await staffBook(at(dayPlus(11), '10:00'));
    await waitForText(swapped.phone, (body) => body.startsWith("You're booked"));
    const res = await as('beth').put(`/api/crm/calendar/appointments/${swapped.appointment._id}`).send({ salespersonUserId: String(ids.coleUser) });
    expect(res.status).toBe(200);
    const sms = await waitForText(swapped.phone, (body) => body.includes('is still on'));
    expect(sms.body).toBe(`Hi Pat, your test drive on ${whenText(swapped.appointment.startTime)} is still on. Cole will be helping you now.\nReply STOP to opt out.`);

    const moved = await staffBook(at(dayPlus(11), '12:00'));
    await waitForText(moved.phone, (body) => body.startsWith("You're booked"));
    const later = at(dayPlus(11), '15:00');
    const both = await as('beth').put(`/api/crm/calendar/appointments/${moved.appointment._id}`).send({
      salespersonUserId: String(ids.coleUser), startTime: later.toISOString(), endTime: new Date(later.getTime() + 30 * 60_000).toISOString(),
    });
    expect(both.status).toBe(200);
    await pause(300);
    expect(textsTo(moved.phone).some((sms) => String(sms.body).includes('is still on'))).toBe(false);
  });
});

describe('Phase 91: team calendars', () => {
  test('managers see who connected Google Calendar; reps are refused', async () => {
    expect((await as('beth').get('/api/crm/calendar/team')).status).toBe(403);
    const res = await as('mia').get('/api/crm/calendar/team');
    expect(res.status).toBe(200);
    expect(res.body.data.map((row: any) => [row.name, row.connected])).toEqual([
      ['Dan Desk', true],
      ['Beth Rep', false],
      ['Cole Rep', false],
      ['Mia Manager', false],
    ]);
    expect(res.body.data[0].lastSyncAt).toBe('2026-12-03T15:30:00.000Z');
    expect(res.body.data[1].lastSyncAt).toBeNull();
    expect(JSON.stringify(res.body)).not.toMatch(/example\.com|token/i);
  });
});
