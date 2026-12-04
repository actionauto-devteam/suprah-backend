const mockSendAutomatedSms = jest.fn();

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
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import CrmLocation from '../src/models/CrmLocation.model';
import CrmBookingSettings from '../src/models/CrmBookingSettings.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import BookingLink from '../src/models/BookingLink.model';
import Notification from '../src/models/Notification.model';
import publicRoutes from '../src/routes/onlineBookingPublic.routes';
import { createBookingLinkHandler } from '../src/controllers/onlineBooking.controller';
import { computeAliasKeys } from '../src/services/crmLocation.service';
import { mapsUrl } from '../src/services/onlineBooking.service';
import { runDayBeforeReminderSweep } from '../src/services/appointmentTexts.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ids = { repUser: new mongoose.Types.ObjectId(), repCrm: new mongoose.Types.ObjectId() };
let rep: any = null;

const app = express();
app.use(express.json());
app.use('/api/booking', publicRoutes);
app.use((req: any, _res, next) => {
  req.crmUser = rep;
  req.orgId = ORG;
  next();
});
app.post('/api/crm/booking/links', createBookingLinkHandler);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const OREM_ADDRESS = '1 Main St, Orem, UT 84057';
const LEHI_ADDRESS = '2 Center St, Lehi, UT 84043';
const tz = 'America/Denver';
const allWeek = (open: string, close: string) => [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open, close }));
const tomorrow = () => formatInTimeZone(new Date(Date.now() + 24 * 60 * 60 * 1000), tz, 'yyyy-MM-dd');
const at = (date: string, time: string) => fromZonedTime(`${date}T${time}:00`, tz).toISOString();
const tokenOf = (url: string) => url.split('/book/')[1];
let phoneSerial = 0;
const nextPhone = () => `+1801555${String(8100 + (++phoneSerial)).slice(-4)}`;

async function saveSettings(oremAddress = OREM_ADDRESS) {
  await CrmBookingSettings.findOneAndUpdate(
    { organizationId: ORG },
    {
      $set: {
        slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 120,
        stores: [
          { code: 'orem', address: oremAddress, hours: allWeek('08:00', '20:00') },
          { code: 'lehi', address: LEHI_ADDRESS, hours: allWeek('10:00', '12:00') },
        ],
        updatedBy: { userId: String(ids.repCrm), name: 'Beth Rep' },
      },
    },
    { upsert: true },
  );
}

async function oremLink() {
  const lead = await Lead.create({
    organizationId: orgId, createdBy: ids.repUser, firstName: 'Pat', lastName: 'Lee', phone: nextPhone(),
    source: 'Website Inquiry', channel: 'web', status: 'New', location: 'Action Auto - Orem', vehicle: { year: '2022', make: 'Toyota', model: 'Tacoma' },
  } as any);
  const res = await request(app).post('/api/crm/booking/links').send({ leadId: String(lead._id) });
  expect(res.status).toBe(201);
  return { lead, token: tokenOf(res.body.data.url), message: String(res.body.data.message), url: String(res.body.data.url) };
}

beforeAll(async () => {
  const dbName = mongoose.connection.db?.databaseName || '';
  if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) throw new Error(`Refusing to run against ${dbName}`);
  await Organization.collection.insertOne({ _id: orgId, name: 'Store Choice Dealer', slug: `store-choice-${orgId}`, status: 'active', metadata: {} } as any);
  await User.collection.insertOne({ _id: ids.repUser, name: 'Beth Rep', email: `beth-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true } as any);
  await CrmUser.collection.insertOne({ _id: ids.repCrm, organizationId: orgId, fullName: 'Beth Rep', username: `b-${ids.repCrm}`, email: `beth-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' } as any);
  rep = await CrmUser.findById(ids.repCrm).lean();
  const actor = { userId: String(ids.repCrm), name: 'Beth Rep', role: 'manager' };
  for (const [code, name, prefix] of [['orem', 'Action Auto Orem', 'M'], ['lehi', 'Action Auto Lehi', 'L']]) {
    await CrmLocation.collection.insertOne({
      organizationId: ORG, code, name, aliases: [], aliasKeys: computeAliasKeys(code, name, []), stockPrefixes: [prefix], status: 'active', revision: 1,
      createdBy: actor, updatedBy: actor, createdAt: new Date(), updatedAt: new Date(),
    } as any);
  }
  await saveSettings();
});

beforeEach(() => {
  mockSendAutomatedSms.mockReset();
  mockSendAutomatedSms.mockResolvedValue(true);
});

describe('Phase 89: the customer picks Orem or Lehi on the booking page', () => {
  test('the text says another store can be picked, and the page lists both stores with the lead’s store chosen first', async () => {
    const { token, message, url } = await oremLink();
    expect(message).toBe(`Hi Pat! Pick a time that works for you to visit us at Action Auto Orem. You can also pick another of our stores: ${url}`);
    const view = await request(app).get(`/api/booking/${token}`).expect(200);
    expect(view.body.data).toMatchObject({ storeCode: 'orem', store: { name: 'Action Auto Orem', address: OREM_ADDRESS }, unavailable: false });
    expect(view.body.data.stores).toEqual([{ code: 'lehi', name: 'Action Auto Lehi' }, { code: 'orem', name: 'Action Auto Orem' }]);
    const day = view.body.data.days.find((d: any) => d.date === tomorrow());
    expect(day.slots).toContain(at(tomorrow(), '08:00'));
  });

  test('choosing Lehi shows Lehi’s own open times, and an unknown store keeps the lead’s store', async () => {
    const { token } = await oremLink();
    const lehi = await request(app).get(`/api/booking/${token}?store=lehi`).expect(200);
    expect(lehi.body.data).toMatchObject({ storeCode: 'lehi', store: { name: 'Action Auto Lehi', address: LEHI_ADDRESS } });
    const day = lehi.body.data.days.find((d: any) => d.date === tomorrow());
    expect(day.slots).toEqual(['10:00', '10:30', '11:00', '11:30'].map((time) => at(tomorrow(), time)));
    const unknown = await request(app).get(`/api/booking/${token}?store=nope`).expect(200);
    expect(unknown.body.data.storeCode).toBe('orem');
  });

  test('booking at Lehi books the visit there, texts Lehi’s address, and the reminders use Lehi', async () => {
    const { lead, token } = await oremLink();
    const start = at(tomorrow(), '10:30');
    const booked = await request(app).post(`/api/booking/${token}`).send({ start, store: 'lehi' }).expect(200);
    expect(booked.body.data).toMatchObject({ storeCode: 'lehi', store: { name: 'Action Auto Lehi' }, stores: [] });
    expect(booked.body.data.booked.start).toBe(start);

    const link: any = await BookingLink.findOne({ leadId: lead._id }).lean();
    expect(link.storeCode).toBe('lehi');
    const appointment: any = await Appointment.findById(link.appointmentId).lean();
    expect(appointment.location).toBe(`Action Auto Lehi, ${LEHI_ADDRESS}`);
    const text = String(mockSendAutomatedSms.mock.calls[0][0].body);
    expect(text).toContain(`Address: Action Auto Lehi, ${LEHI_ADDRESS}`);
    expect(text).toContain(`Directions: ${mapsUrl(LEHI_ADDRESS)}`);
    const notice: any = await Notification.findOne({ 'metadata.appointmentId': String(appointment._id), title: 'Booked online' }).lean();
    expect(notice.message).toContain('at Action Auto Lehi.');

    await Appointment.collection.updateOne({ _id: appointment._id }, { $set: { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } });
    mockSendAutomatedSms.mockClear();
    const today = formatInTimeZone(new Date(), tz, 'yyyy-MM-dd');
    await runDayBeforeReminderSweep(fromZonedTime(`${today}T10:00:00`, tz));
    const reminder = mockSendAutomatedSms.mock.calls.map((call) => String(call[0].body)).find((body) => body.includes('reminder of your'));
    expect(reminder).toContain(`Address: Action Auto Lehi, ${LEHI_ADDRESS}`);
    expect(reminder).toContain(`Directions: ${mapsUrl(LEHI_ADDRESS)}`);
  });

  test('a time open only at Orem cannot be booked at Lehi, and a store that cannot take bookings is refused', async () => {
    const { token } = await oremLink();
    const early = at(tomorrow(), '08:00');
    const taken = await request(app).post(`/api/booking/${token}`).send({ start: early, store: 'lehi' });
    expect(taken.status).toBe(409);
    const unknown = await request(app).post(`/api/booking/${token}`).send({ start: early, store: 'nope' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toBe('That store can’t take online bookings right now. Please pick another store.');
    expect(await Appointment.countDocuments({ organizationId: ORG, startTime: new Date(early) })).toBe(0);
  });

  test('a visit booked at a store that is later archived does not show another store or offer its times', async () => {
    const { token } = await oremLink();
    const start = at(tomorrow(), '09:00');
    await request(app).post(`/api/booking/${token}`).send({ start, store: 'orem' }).expect(200);
    await CrmLocation.collection.updateOne({ organizationId: ORG, code: 'orem' }, { $set: { status: 'archived' } });
    try {
      for (const query of ['', '?store=lehi', '?change=1']) {
        const view = await request(app).get(`/api/booking/${token}${query}`).expect(200);
        expect(view.body.data).toMatchObject({ store: null, storeCode: null, canChange: false, stores: [], days: [] });
        expect(view.body.data.booked.start).toBe(start);
      }
    } finally {
      await CrmLocation.collection.updateOne({ organizationId: ORG, code: 'orem' }, { $set: { status: 'active' } });
    }
  });

  test('when the lead’s store stops taking bookings, the page offers the store that still does', async () => {
    const { token } = await oremLink();
    await saveSettings('');
    try {
      const view = await request(app).get(`/api/booking/${token}`).expect(200);
      expect(view.body.data).toMatchObject({ unavailable: false, storeCode: 'lehi', stores: [{ code: 'lehi', name: 'Action Auto Lehi' }] });
    } finally {
      await saveSettings();
    }
  });
});
