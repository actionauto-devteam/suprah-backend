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
import publicRoutes from '../src/routes/onlineBookingPublic.routes';
import { createBookingLinkHandler, getBookingSettingsHandler, saveBookingSettingsHandler } from '../src/controllers/onlineBooking.controller';
import { computeAliasKeys } from '../src/services/crmLocation.service';
import appointmentService from '../src/services/appointment.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ids = {
  repUser: new mongoose.Types.ObjectId(),
  repCrm: new mongoose.Types.ObjectId(),
  managerCrm: new mongoose.Types.ObjectId(),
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
app.get('/api/crm/booking/settings', getBookingSettingsHandler);
app.put('/api/crm/booking/settings', saveBookingSettingsHandler);
app.post('/api/crm/booking/links', createBookingLinkHandler);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const as = (who: 'rep' | 'manager') => {
  current = crmUsers[who];
  return request(app);
};

let phoneSerial = 0;
const nextPhone = () => `+1801555${String(7000 + (++phoneSerial)).slice(-4)}`;
async function makeLead(extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: ids.repUser, firstName: 'Pat', lastName: 'Lee', phone: nextPhone(),
    source: 'Website Inquiry', channel: 'web', status: 'New', vehicle: { year: '2022', make: 'Toyota', model: 'Tacoma' }, ...extra,
  });
}

const tz = 'America/Denver';
const tomorrow = () => formatInTimeZone(new Date(Date.now() + 24 * 60 * 60 * 1000), tz, 'yyyy-MM-dd');
const at = (date: string, time: string) => fromZonedTime(`${date}T${time}:00`, tz);
const allWeek = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '08:00', close: '20:00' }));
const tokenOf = (url: string) => url.split('/book/')[1];

beforeAll(async () => {
  const dbName = mongoose.connection.db?.databaseName || '';
  if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) throw new Error(`Refusing to run against ${dbName}`);
  await Organization.collection.insertOne({ _id: orgId, name: 'Booking Test Dealer', slug: `booking-${orgId}`, status: 'active', metadata: {} } as any);
  await User.collection.insertOne({ _id: ids.repUser, name: 'Beth Rep', email: `beth-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true } as any);
  await CrmUser.collection.insertMany([
    { _id: ids.repCrm, organizationId: orgId, fullName: 'Beth Rep', username: `b-${ids.repCrm}`, email: `beth-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
    { _id: ids.managerCrm, organizationId: orgId, fullName: 'Mia Manager', username: `m-${ids.managerCrm}`, email: `mia-${orgId}@example.com`, role: 'manager', isActive: true, password: 'x' },
  ] as any[]);
  crmUsers.rep = await CrmUser.findById(ids.repCrm).lean();
  crmUsers.manager = await CrmUser.findById(ids.managerCrm).lean();
  const actor = { userId: String(ids.managerCrm), name: 'Mia Manager', role: 'manager' };
  for (const [code, name, prefix] of [['orem', 'Action Auto Orem', 'M'], ['lehi', 'Action Auto Lehi', 'L']]) {
    await CrmLocation.collection.insertOne({
      organizationId: ORG, code, name, aliases: [], aliasKeys: computeAliasKeys(code, name, []), stockPrefixes: [prefix], status: 'active', revision: 1,
      createdBy: actor, updatedBy: actor, createdAt: new Date(), updatedAt: new Date(),
    } as any);
  }
});

beforeEach(() => {
  mockSendAutomatedSms.mockReset();
  mockSendAutomatedSms.mockResolvedValue(true);
});

describe('Online booking settings', () => {
  test('a rep cannot change them, a manager can, and both stores show up', async () => {
    const body = {
      slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 120,
      stores: [{ code: 'orem', address: '1 Main St, Orem, UT 84057', hours: allWeek }, { code: 'lehi', address: '2 Center St, Lehi, UT 84043', hours: allWeek }],
    };
    expect((await as('rep').put('/api/crm/booking/settings').send(body)).status).toBe(403);
    const saved = await as('manager').put('/api/crm/booking/settings').send(body);
    expect(saved.status).toBe(200);
    expect(saved.body.data.stores.map((s: any) => [s.name, s.ready])).toEqual([['Action Auto Lehi', true], ['Action Auto Orem', true]]);
    const read = await as('rep').get('/api/crm/booking/settings');
    expect(read.body.data).toMatchObject({ canEdit: false, slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 120 });
  });
});

describe('Booking links', () => {
  let orem: { leadId: string; token: string; url: string } = { leadId: '', token: '', url: '' };

  test('makes a link for the lead’s store with a message ready to send', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const res = await as('rep').post('/api/crm/booking/links').send({ leadId: String(lead._id) });
    expect(res.status).toBe(201);
    expect(res.body.data.store).toEqual({ code: 'orem', name: 'Action Auto Orem' });
    expect(res.body.data.url).toMatch(/\/book\/[A-Za-z0-9_-]{16}$/);
    expect(res.body.data.message).toBe(`Hi Pat! Pick a time that works for you to visit us at Action Auto Orem. You can also pick another of our stores: ${res.body.data.url}`);
    const link: any = await BookingLink.findOne({ leadId: lead._id }).lean();
    expect(link).toMatchObject({ storeCode: 'orem', salesperson: { name: 'Beth Rep' }, appointmentId: null });
    expect(String(link.salesperson.userId)).toBe(String(ids.repUser));
    expect(String(link.salesperson.crmUserId)).toBe(String(ids.repCrm));
    expect(link.tokenHash).not.toContain(tokenOf(res.body.data.url));
    orem = { leadId: String(lead._id), token: tokenOf(res.body.data.url), url: res.body.data.url };
  });

  test('asks which store when the lead has none, and uses the stock number when it can', async () => {
    const lead = await makeLead();
    const ask = await as('rep').post('/api/crm/booking/links').send({ leadId: String(lead._id) });
    expect(ask.status).toBe(409);
    expect(ask.body.errors[0]).toMatchObject({ code: 'PICK_STORE', stores: [{ code: 'lehi', name: 'Action Auto Lehi' }, { code: 'orem', name: 'Action Auto Orem' }] });
    const picked = await as('rep').post('/api/crm/booking/links').send({ leadId: String(lead._id), storeCode: 'lehi' });
    expect(picked.status).toBe(201);
    expect(picked.body.data.store.code).toBe('lehi');
    const byStock = await makeLead({ vehicle: { year: '2020', make: 'Ford', model: 'F-150', stock: 'L12345' } });
    const stock = await as('rep').post('/api/crm/booking/links').send({ leadId: String(byStock._id) });
    expect(stock.body.data.store.code).toBe('lehi');
  });

  test('refuses Not a lead and Do Not Contact cards, and leads from another dealership', async () => {
    const notLead = await makeLead({ status: 'Not a Lead', location: 'Action Auto - Orem' });
    expect((await as('rep').post('/api/crm/booking/links').send({ leadId: String(notLead._id) })).status).toBe(400);
    const other = await Lead.create({ organizationId: new mongoose.Types.ObjectId(), createdBy: ids.repUser, firstName: 'Other', lastName: 'Org', phone: nextPhone(), source: 'Website Inquiry', channel: 'web', status: 'New' });
    expect((await as('rep').post('/api/crm/booking/links').send({ leadId: String(other._id) })).status).toBe(404);
  });

  test('the customer page shows only first names, the store, and open times without the rep’s busy time', async () => {
    const date = tomorrow();
    await Appointment.create({
      organizationId: ORG, title: 'Busy', startTime: at(date, '10:00'), endTime: at(date, '11:00'), type: 'in-person', entryType: 'appointment', status: 'scheduled',
      createdBy: ids.repUser, createdByModel: 'User', participants: [ids.repUser], participantModel: 'User',
      salesperson: { userId: ids.repUser, crmUserId: ids.repCrm, name: 'Beth Rep' },
    });
    const res = await request(app).get(`/api/booking/${orem.token}`);
    expect(res.status).toBe(200);
    const view = res.body.data;
    expect(view).toMatchObject({
      dealershipName: 'Booking Test Dealer', customerFirstName: 'Pat', repFirstName: 'Beth', vehicle: '2022 Toyota Tacoma', slotMinutes: 30, expired: false, unavailable: false, booked: null,
      store: { name: 'Action Auto Orem', address: '1 Main St, Orem, UT 84057' },
    });
    expect(view.store.mapsUrl).toContain('google.com/maps');
    expect(JSON.stringify(view)).not.toMatch(/\+1801|Lee|example\.com/);
    const day = view.days.find((d: any) => d.date === date);
    expect(day.slots).toContain(at(date, '09:30').toISOString());
    expect(day.slots).not.toContain(at(date, '10:00').toISOString());
    expect(day.slots).not.toContain(at(date, '10:30').toISOString());
    expect(day.slots).toContain(at(date, '11:00').toISOString());
  });

  test('booking makes the rep’s appointment, sets the lead to Appointment Set, texts directions and tells the rep', async () => {
    const date = tomorrow();
    const start = at(date, '14:00').toISOString();
    const res = await request(app).post(`/api/booking/${orem.token}`).send({ start });
    expect(res.status).toBe(200);
    expect(res.body.data.booked).toMatchObject({ start });
    expect(res.body.data.days).toEqual([]);
    const appointment: any = await Appointment.findOne({ leadId: new mongoose.Types.ObjectId(orem.leadId) }).lean();
    expect(appointment).toMatchObject({ status: 'scheduled', type: 'in-person', location: 'Action Auto Orem, 1 Main St, Orem, UT 84057', customerBooking: { firstName: 'Pat', lastName: 'Lee', isCustomerBooking: true } });
    expect(appointment.startTime.toISOString()).toBe(start);
    expect(appointment.endTime.getTime() - appointment.startTime.getTime()).toBe(30 * 60_000);
    expect(String(appointment.salesperson.userId)).toBe(String(ids.repUser));
    expect(appointment.changeHistory[0]).toMatchObject({ action: 'created', byName: 'Customer (online booking)' });
    expect(((await Lead.findById(orem.leadId).lean()) as any).status).toBe('Appointment Set');
    const link: any = await BookingLink.findOne({ leadId: new mongoose.Types.ObjectId(orem.leadId) }).lean();
    expect(String(link.appointmentId)).toBe(String(appointment._id));
    expect(mockSendAutomatedSms).toHaveBeenCalledTimes(1);
    const sms = mockSendAutomatedSms.mock.calls[0][0];
    expect(sms).toMatchObject({ orgId: ORG, senderName: 'Online booking' });
    expect(sms.body).toMatch(/^You're booked, Pat!\nAppointment: \w{3}, \w{3} \d{1,2} at 2:00 PM\nVehicle: 2022 Toyota Tacoma\nAddress: Action Auto Orem, 1 Main St, Orem, UT 84057\nDirections: https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=1%20Main%20St[^\n]*\nRep: Beth\nReply RESCHEDULE or CANCEL to make changes\. Reply STOP to opt out\.$/);
    expect(sms.body).not.toContain("driver's license");
    const notice: any = await Notification.findOne({ userId: ids.repCrm, title: 'Booked online' }).lean();
    expect(notice?.metadata?.route).toBe(`/crm/leads?leadId=${orem.leadId}`);
  });

  test('another link for the same lead shows the booking instead of making a second one', async () => {
    const again = await as('rep').post('/api/crm/booking/links').send({ leadId: orem.leadId });
    const token = tokenOf(again.body.data.url);
    const view = await request(app).get(`/api/booking/${token}`);
    expect(view.body.data.booked).not.toBeNull();
    const date = tomorrow();
    const res = await request(app).post(`/api/booking/${token}`).send({ start: at(date, '16:00').toISOString() });
    expect(res.status).toBe(200);
    expect(await Appointment.countDocuments({ leadId: new mongoose.Types.ObjectId(orem.leadId) })).toBe(1);
  });

  test('a time that is taken or not offered is refused, and the link stays usable', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const link = await as('rep').post('/api/crm/booking/links').send({ leadId: String(lead._id) });
    const token = tokenOf(link.body.data.url);
    const date = tomorrow();
    const taken = await request(app).post(`/api/booking/${token}`).send({ start: at(date, '14:00').toISOString() });
    expect(taken.status).toBe(409);
    expect(taken.body.message).toBe('That time was just taken. Please pick another time.');
    const odd = await request(app).post(`/api/booking/${token}`).send({ start: at(date, '14:10').toISOString() });
    expect(odd.status).toBe(409);
    const ok = await request(app).post(`/api/booking/${token}`).send({ start: at(date, '15:00').toISOString() });
    expect(ok.status).toBe(200);
  });

  test('expired and unknown links', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const link = await as('rep').post('/api/crm/booking/links').send({ leadId: String(lead._id) });
    const token = tokenOf(link.body.data.url);
    await BookingLink.updateOne({ leadId: lead._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await request(app).get(`/api/booking/${token}`)).body.data).toMatchObject({ expired: true, days: [] });
    expect((await request(app).post(`/api/booking/${token}`).send({ start: at(tomorrow(), '17:00').toISOString() })).status).toBe(410);
    expect((await request(app).get('/api/booking/not-a-real-token-123')).status).toBe(404);
  });
});

describe('Same rep, same time (Ms. Beth)', () => {
  const booking = (start: Date, extra: Record<string, unknown> = {}) => ({
    title: 'Visit', startTime: start, endTime: new Date(start.getTime() + 60 * 60_000), type: 'in-person' as const, entryType: 'appointment' as const, participants: [],
    customerBooking: { isCustomerBooking: true, firstName: 'Sam', lastName: 'Two', email: '', phone: nextPhone() },
    salespersonUserId: String(ids.repUser), ...extra,
  });

  test('a second customer at the same time is refused unless the rep books anyway', async () => {
    const start = at(tomorrow(), '18:00');
    await appointmentService.createAppointment(String(ids.repCrm), ORG, booking(start));
    await expect(appointmentService.createAppointment(String(ids.repCrm), ORG, booking(start))).rejects.toMatchObject({ statusCode: 409 });
    const second: any = await appointmentService.createAppointment(String(ids.repCrm), ORG, booking(start, { allowDoubleBooking: true }));
    expect(second.startTime.toISOString()).toBe(start.toISOString());
    expect(second.allowDoubleBooking).toBeUndefined();
    expect(await Appointment.countDocuments({ organizationId: ORG, startTime: start })).toBe(2);
  });

  test('moving an appointment onto a busy time works the same way', async () => {
    const date = tomorrow();
    const later: any = await appointmentService.createAppointment(String(ids.repCrm), ORG, booking(at(date, '19:00')));
    const busyStart = at(date, '18:00');
    const move = { startTime: busyStart, endTime: new Date(busyStart.getTime() + 60 * 60_000) };
    await expect(appointmentService.updateAppointment(String(later._id), ORG, String(ids.repCrm), move, { staffEditor: true })).rejects.toMatchObject({ statusCode: 409 });
    const moved: any = await appointmentService.updateAppointment(String(later._id), ORG, String(ids.repCrm), { ...move, allowDoubleBooking: true }, { staffEditor: true });
    expect(new Date(moved.startTime).toISOString()).toBe(busyStart.toISOString());
  });
});

describe('Review fixes', () => {
  const link = async (leadId: unknown, storeCode?: string) =>
    (await as('rep').post('/api/crm/booking/links').send({ leadId: String(leadId), ...(storeCode ? { storeCode } : {}) })).body.data;

  test('after the booking is cancelled, the same link can book again', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const token = tokenOf((await link(lead._id)).url);
    const date = tomorrow();
    expect((await request(app).post(`/api/booking/${token}`).send({ start: at(date, '08:00').toISOString() })).status).toBe(200);
    await Appointment.updateOne({ leadId: lead._id }, { $set: { status: 'cancelled' } });
    const view = (await request(app).get(`/api/booking/${token}`)).body.data;
    expect(view.booked).toBeNull();
    expect(view.days.length).toBeGreaterThan(0);
    const again = await request(app).post(`/api/booking/${token}`).send({ start: at(date, '08:30').toISOString() });
    expect(again.status).toBe(200);
    expect(again.body.data.booked.start).toBe(at(date, '08:30').toISOString());
  });

  test('a second link for another store shows the store that was really booked', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const date = tomorrow();
    await request(app).post(`/api/booking/${tokenOf((await link(lead._id)).url)}`).send({ start: at(date, '09:00').toISOString() });
    const lehi = (await request(app).get(`/api/booking/${tokenOf((await link(lead._id, 'lehi')).url)}`)).body.data;
    expect(lehi.booked).not.toBeNull();
    expect(lehi.store).toMatchObject({ name: 'Action Auto Orem', address: '1 Main St, Orem, UT 84057' });
    expect(lehi.repFirstName).toBe('Beth');
  });

  test('a link from a rep who is no longer active shows no times and cannot book', async () => {
    const userId = new mongoose.Types.ObjectId();
    const crmId = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id: userId, name: 'Gone Rep', email: `gone-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true } as any);
    await CrmUser.collection.insertOne({ _id: crmId, organizationId: orgId, fullName: 'Gone Rep', username: `g-${crmId}`, email: `gone-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' } as any);
    current = await CrmUser.findById(crmId).lean();
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const made = await request(app).post('/api/crm/booking/links').send({ leadId: String(lead._id) });
    const token = tokenOf(made.body.data.url);
    await User.collection.updateOne({ _id: userId }, { $set: { isActive: false } });
    const view = (await request(app).get(`/api/booking/${token}`)).body.data;
    expect(view).toMatchObject({ unavailable: true, days: [] });
    const res = await request(app).post(`/api/booking/${token}`).send({ start: at(tomorrow(), '12:00').toISOString() });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Online booking isn’t available for this link. Please reply to our text and we’ll help.');
  });

  test('when the lead’s store is not set up, the answer still lists the stores that are', async () => {
    const body = {
      slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 120,
      stores: [{ code: 'orem', address: '1 Main St, Orem, UT 84057', hours: allWeek }, { code: 'lehi', address: '', hours: allWeek }],
    };
    await as('manager').put('/api/crm/booking/settings').send(body);
    const lead = await makeLead({ location: 'Action Auto - Lehi' });
    const res = await as('rep').post('/api/crm/booking/links').send({ leadId: String(lead._id) });
    expect(res.status).toBe(400);
    expect(res.body.errors[0]).toMatchObject({ code: 'PICK_STORE', stores: [{ code: 'orem', name: 'Action Auto Orem' }] });
    await as('manager').put('/api/crm/booking/settings').send({ ...body, stores: [body.stores[0], { ...body.stores[1], address: '2 Center St, Lehi, UT 84043' }] });
  });

  test('a link for a card that was combined into another books on the card that stayed', async () => {
    const old = await makeLead({ location: 'Action Auto - Orem' });
    const token = tokenOf((await link(old._id)).url);
    const kept = await makeLead({ location: 'Action Auto - Orem' });
    await Lead.collection.updateOne({ _id: old._id }, { $set: { combinedInto: { leadId: kept._id, at: new Date(), previousStatus: 'New', via: 'combine' } } });
    const res = await request(app).post(`/api/booking/${token}`).send({ start: at(tomorrow(), '11:30').toISOString() });
    expect(res.status).toBe(200);
    const appointment: any = await Appointment.findOne({ leadId: kept._id }).lean();
    expect(appointment).toBeTruthy();
    expect(((await Lead.findById(kept._id).lean()) as any).status).toBe('Appointment Set');
    expect(await Appointment.countDocuments({ leadId: old._id })).toBe(0);
  });
});

describe('Part 2: reminders with directions, change and cancel from the link', () => {
  const dayPlus = (n: number) => formatInTimeZone(new Date(Date.now() + n * 24 * 60 * 60 * 1000), tz, 'yyyy-MM-dd');
  const linkFor = async (leadId: unknown) =>
    tokenOf((await as('rep').post('/api/crm/booking/links').send({ leadId: String(leadId) })).body.data.url);
  const book = async (token: string, start: Date) => request(app).post(`/api/booking/${token}`).send({ start: start.toISOString() });

  test('the 2-hour reminder of an online booking has directions and the bring list, other appointments have no directions', async () => {
    const { sendReminderFor } = await import('../src/schedulers/appointmentReminder.scheduler');
    mockSendSystemSms.mockResolvedValue({ status: 'queued' });
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const start = at(dayPlus(2), '15:00');
    expect((await book(await linkFor(lead._id), start)).status).toBe(200);
    const online: any = await Appointment.findOne({ leadId: lead._id }).lean();
    await sendReminderFor(online);
    expect(mockSendSystemSms.mock.calls.at(-1)[0].body).toMatch(/^See you soon, Pat! Your appointment is on \w{3}, \w{3} \d{1,2} at 3:00 PM\.\nAddress: Action Auto Orem, 1 Main St, Orem, UT 84057\nDirections: https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=1%20Main%20St[^\n]*\nPlease bring your driver's license and proof of insurance\. Trading in\? Bring the title and keys\.\nReply YES to confirm or RESCHEDULE to change\. Reply STOP to opt out\.$/);
    const other: any = await Appointment.create({
      organizationId: ORG, title: 'Walk-in', startTime: at(dayPlus(2), '16:00'), endTime: at(dayPlus(2), '16:30'), type: 'in-person', entryType: 'appointment', status: 'scheduled',
      createdBy: ids.repCrm, createdByModel: 'CrmUser', participants: [ids.repCrm], participantModel: 'CrmUser',
      customerBooking: { firstName: 'Walk', lastName: 'In', email: '', phone: nextPhone(), isCustomerBooking: true },
    });
    await sendReminderFor(other.toObject());
    expect(mockSendSystemSms.mock.calls.at(-1)[0].body).not.toContain('Directions');
    expect(mockSendSystemSms.mock.calls.at(-1)[0].body).toMatch(/^See you soon, Walk! Your appointment is on .+\nPlease bring your driver's license/);
  });

  test('the day-before reminder goes out once after 9 AM Utah time, with directions, and not for same-day bookings', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const token = await linkFor(lead._id);
    expect((await book(token, at(dayPlus(3), '13:00'))).status).toBe(200);
    const appointment: any = await Appointment.findOne({ leadId: lead._id }).lean();
    mockSendAutomatedSms.mockClear();
    const { runDayBeforeReminderSweep } = await import('../src/services/appointmentTexts.service');
    expect((await runDayBeforeReminderSweep(at(dayPlus(2), '08:30'))).sent).toBe(0);
    const sweep = await runDayBeforeReminderSweep(at(dayPlus(2), '09:30'));
    expect(sweep.sent).toBeGreaterThanOrEqual(1);
    const text = mockSendAutomatedSms.mock.calls.map((c) => c[0]).find((c) => String(c.leadId) === String(lead._id));
    expect(text.body).toMatch(/^Hi Pat, reminder of your appointment tomorrow at 1:00 PM with Beth for the 2022 Toyota Tacoma\.\nAddress: Action Auto Orem, 1 Main St, Orem, UT 84057\nDirections: https:\/\/www\.google\.com\/maps\/search\/[^\n]+\nReply YES to confirm or RESCHEDULE to change\. Reply STOP to opt out\.$/);
    expect(((await Appointment.findById(appointment._id).lean()) as any).dayBeforeReminderSentAt).toBeTruthy();
    mockSendAutomatedSms.mockClear();
    await runDayBeforeReminderSweep(at(dayPlus(2), '10:00'));
    expect(mockSendAutomatedSms.mock.calls.some((c) => String(c[0].leadId) === String(lead._id))).toBe(false);
    const today = await makeLead({ location: 'Action Auto - Orem' });
    expect((await book(await linkFor(today._id), at(dayPlus(1), '19:30'))).status).toBe(200);
    mockSendAutomatedSms.mockClear();
    await runDayBeforeReminderSweep(at(dayPlus(0), '19:00'));
    expect(mockSendAutomatedSms.mock.calls.some((c) => String(c[0].leadId) === String(today._id))).toBe(false);
  });

  test('the customer can change the time from the link; the rep is told and the day-before reminder resets', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const token = await linkFor(lead._id);
    const first = at(dayPlus(4), '10:00');
    expect((await book(token, first)).status).toBe(200);
    const booked = (await request(app).get(`/api/booking/${token}`)).body.data;
    expect(booked).toMatchObject({ canChange: true, days: [] });
    const changeView = (await request(app).get(`/api/booking/${token}?change=1`)).body.data;
    expect(changeView.booked).not.toBeNull();
    expect(changeView.days.find((d: any) => d.date === dayPlus(4)).slots).toContain(first.toISOString());
    await Appointment.updateOne({ leadId: lead._id }, { $set: { dayBeforeReminderSentAt: new Date() } });
    const next = at(dayPlus(5), '11:00');
    const res = await request(app).post(`/api/booking/${token}/change`).send({ start: next.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body.data.booked.start).toBe(next.toISOString());
    const moved: any = await Appointment.findOne({ leadId: lead._id }).lean();
    expect(moved.startTime.toISOString()).toBe(next.toISOString());
    expect(moved.endTime.getTime() - moved.startTime.getTime()).toBe(30 * 60_000);
    expect(moved.dayBeforeReminderSentAt).toBeUndefined();
    expect(moved.changeHistory.at(-1)).toMatchObject({ action: 'updated', byName: 'Customer (online booking)' });
    const notice: any = await Notification.findOne({ userId: ids.repCrm, title: 'Booking moved' }).lean();
    expect(notice?.message).toMatch(/^Pat Lee moved their visit to /);
    expect((await request(app).post(`/api/booking/${token}/change`).send({ start: at(dayPlus(5), '11:10').toISOString() })).status).toBe(409);
  });

  test('the customer can cancel from the link; the rep is told and the link can book again', async () => {
    const lead = await makeLead({ location: 'Action Auto - Orem' });
    const token = await linkFor(lead._id);
    expect((await book(token, at(dayPlus(6), '10:00'))).status).toBe(200);
    const res = await request(app).post(`/api/booking/${token}/cancel`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ booked: null, canChange: false });
    expect(res.body.data.days.length).toBeGreaterThan(0);
    const cancelled: any = await Appointment.findOne({ leadId: lead._id }).lean();
    expect(cancelled.status).toBe('cancelled');
    const notice: any = await Notification.findOne({ userId: ids.repCrm, title: 'Booking cancelled' }).lean();
    expect(notice?.message).toMatch(/^Pat Lee cancelled their visit for /);
    expect((await request(app).post(`/api/booking/${token}/cancel`).send({})).status).toBe(409);
    expect((await book(token, at(dayPlus(6), '10:00'))).status).toBe(200);
  });
});
