jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import CrmUser from '../src/models/CrmUser.model';
import User from '../src/models/User.model';
import CrmLocation from '../src/models/CrmLocation.model';
import Appointment from '../src/models/Appointment.model';
import Lead from '../src/models/lead.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import crmCalendarRoutes from '../src/routes/crmCalendar.routes';
import { bookedToday, LOT_NOT_LISTED, NOT_ASSIGNED } from '../src/services/appointmentBookedToday.service';

const app = express();
app.use(express.json());
app.use('/api/crm/calendar', crmCalendarRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const otherOrg = new mongoose.Types.ObjectId();
const people = {
  admin: new mongoose.Types.ObjectId(),
  manager: new mongoose.Types.ObjectId(),
  rep: new mongoose.Types.ObjectId(),
  other: new mongoose.Types.ObjectId(),
};
const mainRep = new mongoose.Types.ObjectId();
const systemUser = new mongoose.Types.ObjectId();
const tokens: Record<string, string> = {};
const NOW = new Date('2026-12-09T18:17:00.000Z');
const DAY_START = new Date('2026-12-09T07:00:00.000Z');
const NEXT_DAY_START = new Date('2026-12-10T07:00:00.000Z');

async function makeLead(firstName: string, location?: string, org = orgId) {
  return Lead.create({
    organizationId: org,
    createdBy: people.admin,
    firstName,
    lastName: 'Booker',
    phone: `+1801557${String(Math.floor(1000 + Math.random() * 8999))}`,
    source: 'Cars.com',
    channel: 'sms',
    status: 'Appointment Set',
    isRead: true,
    ...(location ? { location } : {}),
  } as any);
}

async function makeAppointment(extra: Record<string, unknown>) {
  const _id = new mongoose.Types.ObjectId();
  const createdAt = (extra.createdAt as Date) || new Date('2026-12-09T16:00:00.000Z');
  await Appointment.collection.insertOne({
    _id,
    organizationId: ORG,
    title: 'Visit',
    type: 'test-drive',
    status: 'scheduled',
    entryType: 'appointment',
    startTime: new Date('2026-12-11T21:00:00.000Z'),
    endTime: new Date('2026-12-11T22:00:00.000Z'),
    createdBy: people.rep,
    createdByModel: 'CrmUser',
    participants: [people.rep],
    participantModel: 'CrmUser',
    changeHistory: [{ at: createdAt, byName: 'Remy Rep', action: 'created', changes: [] }],
    updatedAt: createdAt,
    ...extra,
    createdAt,
  } as any);
  return _id;
}

describe('Real-DB: appointments booked today (Phase 112, local MongoDB only)', () => {
  beforeAll(async () => {
    await Promise.all([Lead.createIndexes(), Appointment.init(), CrmLocation.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Booked Motors', slug: `booked-${orgId}`, status: 'active', metadata: {} } as any);
    const crm = (_id: mongoose.Types.ObjectId, fullName: string, role: string, org = orgId) => ({
      _id, organizationId: org, fullName, username: `booked-${_id}`, email: `booked-${_id}@example.com`, role, isActive: true, password: 'x',
    });
    await CrmUser.collection.insertMany([
      crm(people.admin, 'Ada Admin', 'admin'),
      crm(people.manager, 'Max Manager', 'manager'),
      crm(people.rep, 'Remy Rep', 'employee'),
      crm(people.other, 'Otto Other', 'manager', otherOrg),
    ] as any[]);
    await User.collection.insertOne({ _id: mainRep, organizationId: orgId, name: 'Sally Sales', email: `sally-${mainRep}@example.com`, role: 'employee', isActive: true } as any);
    await CrmLocation.collection.insertMany([
      { organizationId: ORG, code: 'lehi', name: 'Lehi', aliasKeys: ['lehi'], stockPrefixes: [], status: 'active', revision: 1 },
      { organizationId: ORG, code: 'orem', name: 'Orem', aliasKeys: ['orem'], stockPrefixes: [], status: 'active', revision: 1 },
    ] as any[]);
    for (const who of Object.keys(people) as Array<keyof typeof people>) tokens[who] = generateCrmToken(String(people[who]));
  });

  it('counts what was booked today in Denver, by lot and by person, and lists it', async () => {
    const lehi = await makeLead('Lena', 'Lehi');
    const orem = await makeLead('Omar', 'Orem');
    const nowhere = await makeLead('Nell');
    await makeAppointment({ leadId: lehi._id, createdAt: DAY_START });
    await makeAppointment({ leadId: orem._id, createdAt: new Date('2026-12-09T15:00:00.000Z'), salesperson: { userId: mainRep, crmUserId: null, name: 'Sally Sales' }, createdBy: mainRep, createdByModel: 'User', changeHistory: [{ at: NOW, byName: 'Customer (online booking)', action: 'created', changes: [] }] });
    await makeAppointment({ leadId: nowhere._id, createdAt: new Date('2026-12-09T17:00:00.000Z') });
    await makeAppointment({ createdBy: systemUser, createdByModel: 'User', location: 'Lehi, 123 Main St', customerBooking: { firstName: 'Wanda', lastName: 'Web', isCustomerBooking: true }, changeHistory: [{ at: NOW, byName: 'Website booking', action: 'created', changes: [] }], createdAt: new Date('2026-12-09T17:30:00.000Z') });
    await makeAppointment({ leadId: lehi._id, status: 'cancelled', createdAt: new Date('2026-12-09T18:00:00.000Z') });
    await makeAppointment({ leadId: lehi._id, createdAt: new Date(DAY_START.getTime() - 1) });
    await makeAppointment({ leadId: lehi._id, createdAt: NEXT_DAY_START });
    await makeAppointment({ leadId: lehi._id, entryType: 'task' });
    await makeAppointment({ leadId: lehi._id, entryType: 'reminder' });
    await makeAppointment({ leadId: lehi._id, entryType: 'event' });
    await makeAppointment({ organizationId: String(otherOrg), createdBy: people.other });

    const result = await bookedToday(ORG, NOW);
    expect(result.day).toBe('2026-12-09');
    expect(result.asOf).toBe(NOW.toISOString());
    expect(result.total).toBe(4);
    expect(result.cancelled).toBe(1);
    expect(result.list).toHaveLength(5);
    expect(result.more).toBe(0);
    const plain = (rows: Array<{ name: string; count: number }>) => rows.map(({ name, count }) => ({ name, count }));
    expect(plain(result.byLot)).toEqual([
      { name: 'Lehi', count: 2 },
      { name: 'Orem', count: 1 },
      { name: LOT_NOT_LISTED, count: 1 },
    ]);
    expect(new Set(result.byPerson.map((row) => row.key)).size).toBe(result.byPerson.length);
    expect(plain(result.byPerson)).toEqual([
      { name: 'Remy Rep', count: 2 },
      { name: 'Sally Sales', count: 1 },
      { name: NOT_ASSIGNED, count: 1 },
    ]);
    const byCustomer = new Map(result.list.map((row) => [row.customer, row]));
    expect(byCustomer.get('Omar Booker')).toMatchObject({ source: 'online', person: 'Sally Sales', lot: 'Orem', type: 'Test Drive', leadId: String(orem._id), cancelled: false });
    expect(byCustomer.get('Wanda Web')).toMatchObject({ source: 'website', person: NOT_ASSIGNED, lot: 'Lehi', leadId: null });
    expect(byCustomer.get('Nell Booker')).toMatchObject({ source: 'staff', person: 'Remy Rep', lot: LOT_NOT_LISTED });
    expect(result.list.filter((row) => row.cancelled)).toHaveLength(1);
    expect(result.list[0].bookedAt >= result.list[result.list.length - 1].bookedAt).toBe(true);
  });

  it('keeps two people with the same name apart and drops a "-" last name', async () => {
    const org2 = new mongoose.Types.ObjectId();
    const twinA = new mongoose.Types.ObjectId();
    const twinB = new mongoose.Types.ObjectId();
    await CrmUser.collection.insertMany([twinA, twinB].map((_id) => ({
      _id, organizationId: org2, fullName: 'Sam Same', username: `twin-${_id}`, email: `twin-${_id}@example.com`, role: 'employee', isActive: true, password: 'x',
    })) as any[]);
    await makeAppointment({ organizationId: String(org2), createdBy: twinA, createdAt: DAY_START, customerBooking: { firstName: 'Dash', lastName: '-' } });
    await makeAppointment({ organizationId: String(org2), createdBy: twinB, createdAt: new Date('2026-12-09T09:00:00.000Z') });
    const result = await bookedToday(String(org2), NOW);
    expect(result.total).toBe(2);
    expect(result.byPerson).toHaveLength(2);
    expect(new Set(result.byPerson.map((row) => row.key)).size).toBe(2);
    expect(result.byPerson.every((row) => row.name === 'Sam Same' && row.count === 1)).toBe(true);
    expect(result.list.map((row) => row.customer)).toContain('Dash');
  });

  it('returns an empty day without errors', async () => {
    const result = await bookedToday(String(new mongoose.Types.ObjectId()), NOW);
    expect(result).toMatchObject({ total: 0, cancelled: 0, byLot: [], byPerson: [], list: [], more: 0 });
  });

  it('is for managers and admins only', async () => {
    await makeAppointment({ createdAt: new Date() });
    const manager = await request(app).get('/api/crm/calendar/booked-today').set({ Authorization: `Bearer ${tokens.manager}` });
    expect(manager.status).toBe(200);
    expect(manager.body.data.total).toBeGreaterThanOrEqual(1);
    expect(manager.body.data.byPerson.find((row: any) => row.name === 'Remy Rep')).toBeTruthy();
    const admin = await request(app).get('/api/crm/calendar/booked-today').set({ Authorization: `Bearer ${tokens.admin}` });
    expect(admin.status).toBe(200);
    const rep = await request(app).get('/api/crm/calendar/booked-today').set({ Authorization: `Bearer ${tokens.rep}` });
    expect(rep.status).toBe(403);
    expect(rep.body.message).toBe('Only managers and admins can see appointments booked today.');
    const outsider = await request(app).get('/api/crm/calendar/booked-today').set({ Authorization: `Bearer ${tokens.other}` });
    expect(outsider.status).toBe(200);
    expect(outsider.body.data.list.every((row: any) => row.person !== 'Remy Rep')).toBe(true);
  });
});
