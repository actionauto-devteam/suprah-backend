process.env.LEADS_DB_NAME = 'leadlistappt_leads_test';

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
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import { getAllLeads } from '../src/controllers/lead.controller';

const LEADS_DB = 'leadlistappt_leads_test';
const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const otherOrg = new mongoose.Types.ObjectId();
const adminId = new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;
const fromNow = (days: number) => new Date(Date.now() + days * DAY);
const at = (value: string) => new Date(value);

const dates = {
  umaPast: fromNow(-2),
  umaNext: fromNow(2),
  umaNextBooked: fromNow(-1),
  umaLater: fromNow(10),
  umaOtherOrg: fromNow(1),
  pamOld: fromNow(-10),
  pamRecent: fromNow(-3),
  pamRecentBooked: fromNow(-4),
  calCancelled: fromNow(1),
  calPast: fromNow(-1),
  calPastBooked: fromNow(-6),
  caraCancelled: fromNow(3),
  faySaved: fromNow(4),
  tiaTask: fromNow(1),
};

const WINTER_BOOKED = at('2026-08-01T18:00:00.000Z');
const SUMMER_START = at('2027-05-01T18:00:00.000Z');

function fakeRes() {
  const res: any = {};
  res.status = (code: number) => { res.code = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

async function listedRes(query: Record<string, string> = {}) {
  const res = fakeRes();
  await getAllLeads({ orgId: ORG, query: { limit: '100', ...query } } as any, res);
  return res;
}

async function listed(query: Record<string, string> = {}) {
  const res = await listedRes(query);
  expect(res.code ?? 200).toBe(200);
  return (res.body?.data?.leads || []) as any[];
}

const row = (leads: any[], firstName: string) => leads.find((lead) => lead.firstName === firstName);
const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
const windowNames = (leads: any[]) => leads.filter((lead) => lead.lastName === 'Window').map((lead) => lead.firstName).sort();

const ids: Record<string, mongoose.Types.ObjectId> = {};

async function addLead(firstName: string, lastName: string, extra: Record<string, unknown> = {}) {
  const _id = new mongoose.Types.ObjectId();
  ids[firstName] = _id;
  await Lead.collection.insertOne({
    _id,
    organizationId: orgId,
    createdBy: adminId,
    firstName,
    lastName,
    email: `${firstName.toLowerCase()}.${_id}@example.com`,
    source: 'Manual Entry',
    channel: 'sms',
    status: 'Appointment Set',
    isRead: true,
    createdAt: fromNow(-30),
    updatedAt: fromNow(-30),
    followUp: { lastCustomerActivityAt: fromNow(-30) },
    ...extra,
  } as any);
  return _id;
}

async function addAppointment(leadId: mongoose.Types.ObjectId, startTime: Date, createdAt: Date, extra: Record<string, unknown> = {}) {
  await Appointment.collection.insertOne({
    organizationId: ORG,
    title: 'Visit',
    type: 'test-drive',
    status: 'scheduled',
    entryType: 'appointment',
    startTime,
    endTime: new Date(startTime.getTime() + 60 * 60 * 1000),
    createdBy: adminId,
    createdByModel: 'User',
    participants: [adminId],
    participantModel: 'User',
    leadId,
    createdAt,
    updatedAt: createdAt,
    ...extra,
  } as any);
}

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
    Appointment.collection.deleteMany({ organizationId: { $in: [ORG, String(otherOrg)] } }),
  ]);
}

describe('Real-DB: appointment time and booked date on the leads list (Phase 124, local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connection.asPromise();
    if (
      mongoose.connection.host !== '127.0.0.1' ||
      mongoose.connection.port !== 27018 ||
      !/_test$/.test(mongoose.connection.name) ||
      Lead.db.name !== LEADS_DB
    ) {
      throw new Error('Local test DB only');
    }
    await Appointment.init();
    await cleanup();
    await Organization.collection.insertOne({ _id: orgId, name: 'Appt Motors', slug: `appt-${orgId}`, status: 'active', metadata: { aiAgentModes: { sms: 'off', email: 'off', webchat: 'off' } } } as any);

    const uma = await addLead('Uma', 'Row');
    await addAppointment(uma, dates.umaPast, fromNow(-5));
    await addAppointment(uma, dates.umaNext, dates.umaNextBooked, { status: 'confirmed' });
    await addAppointment(uma, dates.umaLater, fromNow(-0.5));
    await addAppointment(uma, dates.umaOtherOrg, fromNow(-0.2), { organizationId: String(otherOrg) });

    const pam = await addLead('Pam', 'Row');
    await addAppointment(pam, dates.pamOld, fromNow(-12));
    await addAppointment(pam, dates.pamRecent, dates.pamRecentBooked, { status: 'completed' });

    const cal = await addLead('Cal', 'Row');
    await addAppointment(cal, dates.calCancelled, fromNow(-0.5), { status: 'cancelled' });
    await addAppointment(cal, dates.calPast, dates.calPastBooked);

    const cara = await addLead('Cara', 'Row', { appointment: { date: dates.caraCancelled, time: '2:00 PM' } });
    await addAppointment(cara, dates.caraCancelled, fromNow(-2), { status: 'cancelled' });

    await addLead('Fay', 'Row', { appointment: { date: dates.faySaved, time: '11:00 AM', notes: '' } });
    await addLead('Nia', 'Row');
    await addLead('Ned', 'Row', { status: 'New' });

    const tia = await addLead('Tia', 'Row');
    await addAppointment(tia, dates.tiaTask, fromNow(-1), { entryType: 'task' });

    const winter: Array<[string, string, Record<string, unknown>?]> = [
      ['Ava', '2027-03-10T06:59:59.999Z'],
      ['Ben', '2027-03-10T07:00:00.000Z'],
      ['Cy', '2027-03-11T06:59:59.999Z'],
      ['Dee', '2027-03-11T07:00:00.000Z'],
      ['Eve', '2027-03-10T18:00:00.000Z', { status: 'cancelled' }],
      ['Gus', '2027-03-10T18:00:00.000Z', { entryType: 'event' }],
    ];
    for (const [name, start, extra] of winter) {
      await addAppointment(await addLead(name, 'Window'), at(start), WINTER_BOOKED, extra);
    }

    const summer: Array<[string, string, Record<string, unknown>?]> = [
      ['Hal', '2026-07-04T05:59:59.999Z'],
      ['Ivy', '2026-07-04T06:00:00.000Z'],
      ['Jo', '2026-07-05T05:59:59.999Z'],
      ['Kim', '2026-07-05T06:00:00.000Z'],
      ['Lou', '2026-07-04T18:00:00.000Z', { status: 'cancelled' }],
      ['Max', '2026-07-04T18:00:00.000Z', { organizationId: String(otherOrg) }],
    ];
    for (const [name, created, extra] of summer) {
      await addAppointment(await addLead(name, 'Window'), SUMMER_START, at(created), extra);
    }

    await addAppointment(await addLead('Zed', 'Window'), at('2027-03-10T18:00:00.000Z'), at('2026-07-04T18:00:00.000Z'));
  });

  afterAll(async () => {
    await cleanup();
    if (Lead.db.name === LEADS_DB) await Lead.db.dropDatabase();
  });

  it('1. leads and appointments sit in different databases here, like on the live site', () => {
    expect(Lead.db.name).toBe(LEADS_DB);
    expect(Appointment.db.name).not.toBe(LEADS_DB);
  });

  it('2. a row shows the next upcoming appointment and when it was booked, not a past or later one', async () => {
    const uma = row(await listed(), 'Uma');
    expect(iso(uma.appointmentAt)).toBe(dates.umaNext.toISOString());
    expect(iso(uma.appointmentBookedAt)).toBe(dates.umaNextBooked.toISOString());
    expect(uma.appointmentStatus).toBe('confirmed');
  });

  it('3. with nothing upcoming, a row shows the most recent past appointment', async () => {
    const pam = row(await listed(), 'Pam');
    expect(iso(pam.appointmentAt)).toBe(dates.pamRecent.toISOString());
    expect(iso(pam.appointmentBookedAt)).toBe(dates.pamRecentBooked.toISOString());
    expect(pam.appointmentStatus).toBe('completed');
  });

  it('4. cancelled appointments, tasks and other dealerships are left out', async () => {
    const leads = await listed();
    const cal = row(leads, 'Cal');
    expect(iso(cal.appointmentAt)).toBe(dates.calPast.toISOString());
    expect(iso(cal.appointmentBookedAt)).toBe(dates.calPastBooked.toISOString());
    expect(row(leads, 'Cara')).toMatchObject({ appointmentAt: null, appointmentBookedAt: null, appointmentStatus: null });
    expect(row(leads, 'Tia')).toMatchObject({ appointmentAt: null, appointmentBookedAt: null, appointmentStatus: null });
    expect(iso(row(leads, 'Uma').appointmentAt)).not.toBe(dates.umaOtherOrg.toISOString());
  });

  it('5. with no appointment record, the row uses the date saved on the lead and has no booked date', async () => {
    const fay = row(await listed(), 'Fay');
    expect(iso(fay.appointmentAt)).toBe(dates.faySaved.toISOString());
    expect(fay.appointmentBookedAt).toBeNull();
    expect(fay.appointmentStatus).toBeNull();
  });

  it('6. a lead with nothing booked still gets the fields, set to empty', async () => {
    const leads = await listed();
    for (const name of ['Nia', 'Ned']) {
      const lead = row(leads, name);
      expect(lead).toHaveProperty('appointmentAt', null);
      expect(lead).toHaveProperty('appointmentBookedAt', null);
      expect(lead).toHaveProperty('appointmentStatus', null);
    }
  });

  it('7. the Appointment date filter uses Denver days (winter, UTC-7)', async () => {
    expect(windowNames(await listed({ appointmentFrom: '2027-03-10', appointmentTo: '2027-03-10' }))).toEqual(['Ben', 'Cy', 'Zed']);
    expect(windowNames(await listed({ appointmentTo: '2027-03-09' }))).toEqual(['Ava']);
    expect(windowNames(await listed({ appointmentFrom: '2027-03-11' }))).toEqual(['Dee', 'Hal', 'Ivy', 'Jo', 'Kim']);
  });

  it('8. the Booked on filter uses Denver days (summer, UTC-6)', async () => {
    expect(windowNames(await listed({ bookedFrom: '2026-07-04', bookedTo: '2026-07-04' }))).toEqual(['Ivy', 'Jo', 'Zed']);
    expect(windowNames(await listed({ bookedTo: '2026-07-03' }))).toEqual(['Hal']);
    expect(windowNames(await listed({ bookedFrom: '2026-07-05' }))).toEqual(['Ava', 'Ben', 'Cy', 'Dee', 'Kim']);
  });

  it('9. both filters together keep only leads that match both, and the rows still have their times', async () => {
    const leads = await listed({ appointmentFrom: '2027-03-10', appointmentTo: '2027-03-10', bookedFrom: '2026-07-04', bookedTo: '2026-07-04' });
    expect(windowNames(leads)).toEqual(['Zed']);
    expect(leads.every((lead) => lead.lastName === 'Window')).toBe(true);
    const zed = row(leads, 'Zed');
    expect(iso(zed.appointmentAt)).toBe('2027-03-10T18:00:00.000Z');
    expect(iso(zed.appointmentBookedAt)).toBe('2026-07-04T18:00:00.000Z');
  });

  it('10. bad or backwards dates are refused', async () => {
    expect((await listedRes({ appointmentFrom: '03/10/2027' })).code).toBe(400);
    expect((await listedRes({ bookedTo: '2026-02-30' })).code).toBe(400);
    expect((await listedRes({ appointmentFrom: '2027-03-11', appointmentTo: '2027-03-10' })).code).toBe(400);
    expect((await listedRes({ bookedFrom: '2026-07-05', bookedTo: '2026-07-04' })).code).toBe(400);
  });

  it('11. appointments have the two new dealership indexes', async () => {
    const keys = (await Appointment.collection.indexes()).map((index) => JSON.stringify(index.key));
    expect(keys).toContain(JSON.stringify({ organizationId: 1, startTime: 1 }));
    expect(keys).toContain(JSON.stringify({ organizationId: 1, createdAt: -1 }));
  });
});
