/**
 * One Room (2026-12-04): who can enter, each team's features, one chat per
 * customer, automatic prep, "Ready for appointment", and SuprahPay payments
 * (2026-12-08). Runs the real routes
 * and services. The database is a stand-in kept in memory that casts and
 * checks everything with the app's own schemas, unique indexes included.
 */
const mockSignIn = { crmUser: null as any, orgId: '' };
jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => { req.crmUser = mockSignIn.crmUser; req.orgId = mockSignIn.orgId; next(); },
}));
jest.mock('../../src/services/leadConversation.service', () => ({ buildLeadConversation: jest.fn(), listEarlierConversations: jest.fn() }));
jest.mock('../../src/services/leadIntake.service', () => ({ findOpenLeadForContact: jest.fn() }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyUsers: jest.fn(), notifyOrgAdmins: jest.fn(), safeCreateNotification: jest.fn() }));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToUser: jest.fn(), emitToCrmUser: jest.fn(), getSocketIO: jest.fn(() => null), disconnectUserSockets: jest.fn(), streamLogToAdmins: jest.fn() }));
jest.mock('../../src/services/storage.service', () => ({
  BucketType: { PRIVATE: 'private', PUBLIC: 'public' },
  storageService: { upload: jest.fn(), delete: jest.fn(() => Promise.resolve()), getSignedUrl: jest.fn((key: string) => Promise.resolve(`https://files.test/${key}`)) },
}));
jest.mock('../../src/services/activity.service', () => ({ __esModule: true, default: { createActivity: jest.fn(() => Promise.resolve()) } }));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import Appointment from '../../src/models/Appointment.model';
import CrmLocation from '../../src/models/CrmLocation.model';
import CrmUser from '../../src/models/CrmUser.model';
import Customer from '../../src/models/Customer.model';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { DealDeskSettings } from '../../src/models/DealDeskSupport.model';
import Lead from '../../src/models/lead.model';
import Notification from '../../src/models/Notification.model';
import { OneRoomMessage, OneRoomPrepTask, OneRoomThread } from '../../src/models/OneRoom.model';
import Organization from '../../src/models/Organization.model';
import Payment from '../../src/models/Payment.model';
import User from '../../src/models/User.model';
import Vehicle from '../../src/models/Vehicle.model';
import { VehicleTransfer, VehicleTransferSettings } from '../../src/models/VehicleTransfer.model';
import { updateMemberOneRoomAccess } from '../../src/controllers/organization.controller';
import { errorHandler } from '../../src/middleware/error.middleware';
import oneRoomRoutes from '../../src/routes/oneRoom.routes';
import { buildLeadConversation, listEarlierConversations } from '../../src/services/leadConversation.service';
import { findOpenLeadForContact } from '../../src/services/leadIntake.service';
import notificationService from '../../src/services/notification.service';
import { markReady, syncOneRoom } from '../../src/services/oneRoomSync.service';
import { storageService } from '../../src/services/storage.service';
import { ONE_ROOM_FEATURES, oneRoomPeople, oneRoomRollout } from '../../src/utils/oneRoomAccess';
import { notifyUsers } from '../../src/utils/safeNotification';
import { emitToUser } from '../../src/utils/socketEmitter';

/* ───────────────────────── the stand-in database ───────────────────────── */

const id = () => String(new mongoose.Types.ObjectId());
const text = (value: any) => (value instanceof Date ? value.toISOString() : value === undefined || value === null ? value : String(value));
const read = (doc: any, path: string): any =>
  path.split('.').reduce((value, key) => (Array.isArray(value) && !/^\d+$/.test(key) ? value.map((entry) => entry?.[key]) : value?.[key]), doc);
const order = (value: any) => (value instanceof Date ? value.getTime() : mongoose.isValidObjectId(value) ? String(value) : value);

function matches(doc: any, filter: any): boolean {
  return Object.entries(filter).every(([key, rule]: [string, any]) => {
    if (key === '$or') return rule.some((part: any) => matches(doc, part));
    if (key === '$and') return rule.every((part: any) => matches(doc, part));
    const value = read(doc, key);
    const values = Array.isArray(value) ? value : [value];
    const is = (wanted: any) => values.some((entry) => (wanted instanceof RegExp ? wanted.test(String(entry ?? '')) : (text(entry) ?? null) === (text(wanted) ?? null)));
    if (!rule || typeof rule !== 'object' || rule instanceof Date || rule instanceof RegExp || rule instanceof mongoose.Types.ObjectId) return is(rule);
    if (rule.$regex !== undefined) {
      const pattern = rule.$regex instanceof RegExp ? rule.$regex.source : String(rule.$regex);
      const flags = rule.$regex instanceof RegExp ? rule.$regex.flags : String(rule.$options || '');
      return is(new RegExp(pattern, flags));
    }
    return Object.entries(rule).every(([op, wanted]: [string, any]) => {
      if (op === '$in') return wanted.some(is);
      if (op === '$nin') return !wanted.some(is);
      if (op === '$ne') return !is(wanted);
      if (op === '$exists') return (value !== undefined) === wanted;
      const compare = { $gt: (a: any, b: any) => a > b, $gte: (a: any, b: any) => a >= b, $lt: (a: any, b: any) => a < b, $lte: (a: any, b: any) => a <= b }[op];
      if (!compare) throw new Error(`The stand-in database doesn't know ${op}`);
      return values.some((entry) => entry !== undefined && compare(order(entry), order(wanted)));
    });
  });
}

const tables: { model: any; rows: any[]; unique: string[][] }[] = [];

function inMemory(model: any, unique: string[][] = []) {
  const table = { model, rows: [] as any[], unique };
  tables.push(table);
  const values = (doc: any, key: string) => ([] as any[]).concat(read(doc, key) ?? []).map(text);
  const save = (doc: any, others: any[]) => {
    for (const keys of unique) {
      if (keys.every((key) => values(doc, key).length) && others.some((other) => keys.every((key) => values(doc, key).some((value) => values(other, key).includes(value))))) {
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      }
    }
  };
  const find = (filter: any) => {
    const cast = new (mongoose.Query as any)(filter, {}, model).cast(model, { ...filter });
    return table.rows.filter((row) => matches(row, cast));
  };
  const query = (get: () => any) => {
    const steps: ((rows: any) => any)[] = [];
    const chain: any = {
      select: () => chain,
      lean: () => chain,
      sort: (by: any) => { const [[key, way]] = Object.entries(by) as [string, number][]; steps.push((rows) => [...rows].sort((a: any, b: any) => (order(read(a, key)) > order(read(b, key)) ? way : -way))); return chain; },
      skip: (count: number) => { steps.push((rows) => rows.slice(count)); return chain; },
      limit: (count: number) => { steps.push((rows) => rows.slice(0, count)); return chain; },
      then: (done: any, failed: any) => Promise.resolve().then(() => structured(steps.reduce((rows, step) => step(rows), get()))).then(done, failed),
      catch: (failed: any) => chain.then(undefined, failed),
    };
    return chain;
  };
  const first = (get: () => any[]) => {
    const chain = query(get);
    const then = chain.then;
    chain.then = (done: any, failed: any) => then((rows: any[]) => rows[0] ?? null).then(done, failed);
    return chain;
  };
  const change = (row: any, update: any) => {
    const next = structured(row);
    const put = (path: string, value: any) => {
      if (!model.schema.tree[path.split('.')[0]]) throw new Error(`${model.modelName} has no field ${path}`);
      const keys = path.split('.');
      const parent = keys.slice(0, -1).reduce((value2: any, key) => (value2[key] ??= {}), next);
      if (value === undefined) delete parent[keys[keys.length - 1]]; else parent[keys[keys.length - 1]] = value;
    };
    for (const [path, value] of Object.entries(update.$set || {})) put(path, value);
    for (const path of Object.keys(update.$unset || {})) put(path, undefined);
    for (const [path, value] of Object.entries(update.$max || {}) as [string, any][]) if (!(read(next, path) > value)) put(path, value);
    for (const [path, value] of Object.entries(update.$push || {})) put(path, [...(read(next, path) || []), value]);
    for (const [path, value] of Object.entries(update.$pull || {}) as [string, any][]) put(path, (read(next, path) || []).filter((entry: any) => !matches(entry, value)));
    for (const [path, value] of Object.entries(update.$addToSet || {}) as [string, any][]) {
      const list = [...(read(next, path) || [])];
      for (const entry of value.$each || [value]) if (!list.some((other) => text(other) === text(entry))) list.push(entry);
      put(path, list);
    }
    next.updatedAt = new Date();
    save(next, table.rows.filter((other) => other !== row));
    table.rows[table.rows.indexOf(row)] = next;
    return next;
  };
  Object.assign(model, {
    init: () => Promise.resolve(),
    find: (filter: any = {}) => query(() => find(filter)),
    findOne: (filter: any = {}) => first(() => find(filter)),
    findById: (value: any) => first(() => find({ _id: value })),
    countDocuments: (filter: any) => Promise.resolve().then(() => find(filter).length),
    exists: (filter: any) => Promise.resolve().then(() => find(filter)[0] ?? null),
    distinct: (key: string, filter: any) => Promise.resolve().then(() => [...new Set(find(filter).map((row) => text(row[key])))]),
    create: async (data: any) => {
      const doc = new model(data);
      const error = doc.validateSync();
      if (error) throw error;
      const row = { ...doc.toObject(), createdAt: new Date(), updatedAt: new Date() };
      save(row, table.rows);
      table.rows.push(row);
      return { ...structured(row), toObject: () => structured(row) };
    },
    updateOne: (filter: any, update: any) => Promise.resolve().then(() => { const row = find(filter)[0]; if (row) change(row, update); return { matchedCount: row ? 1 : 0 }; }),
    deleteOne: (filter: any) => Promise.resolve().then(() => { const row = find(filter)[0]; if (row) table.rows.splice(table.rows.indexOf(row), 1); return {}; }),
    findOneAndUpdate: (filter: any, update: any) => first(() => { const row = find(filter)[0]; return row ? [change(row, update)] : []; }),
  });
  return table;
}

/** A copy, so code can't change saved rows by accident. Ids and dates stay what they are. */
function structured(value: any): any {
  if (Array.isArray(value)) return value.map(structured);
  if (!value || typeof value !== 'object' || value instanceof Date || value instanceof mongoose.Types.ObjectId) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, structured(entry)]));
}

const db = {
  users: inMemory(User), crmUsers: inMemory(CrmUser), organizations: inMemory(Organization), customers: inMemory(Customer), leads: inMemory(Lead),
  appointments: inMemory(Appointment), vehicles: inMemory(Vehicle), transfers: inMemory(VehicleTransfer), deals: inMemory(DealDeskDeal),
  deskSettings: inMemory(DealDeskSettings), transferSettings: inMemory(VehicleTransferSettings),
  threads: inMemory(OneRoomThread, [['organizationId', 'keys']]),
  messages: inMemory(OneRoomMessage, [['eventKey']]),
  notifications: inMemory(Notification), locations: inMemory(CrmLocation),
  prep: inMemory(OneRoomPrepTask, [['organizationId', 'appointmentId', 'vehicleId']]),
  payments: inMemory(Payment),
};

/* ───────────────────────── people and records ───────────────────────── */

const ORG = id();
const OTHER_ORG = id();
const app = express().use(express.json()).use('/room', oneRoomRoutes).use(errorHandler as any);
const told = () => (notifyUsers as jest.Mock).mock.calls.map(([people, , type, title, message]) => ({ people, type, title, message }));

/** A staff member, signed in to the CRM the way the CRM does it. */
function staff(email: string, options: { role?: string; crmRole?: string; org?: string; access?: any[]; finance?: boolean } = {}) {
  const org = options.org || ORG;
  const user = {
    _id: id(), name: email.split('@')[0], email, role: options.role || 'employee', organizationId: org, isActive: true, oneRoomAccess: options.access || [],
    // SuprahPay's Finance access, given on the Members page.
    financeOrganizationIds: options.finance ? [org] : [],
  };
  db.users.rows.push(user);
  const crmUser = { _id: id(), email, fullName: user.name, role: options.crmRole || 'employee', organizationId: org, isActive: true };
  db.crmUsers.rows.push(crmUser);
  return { id: user._id, crmId: crmUser._id, crmUser, org };
}
type Staff = ReturnType<typeof staff>;
const as = (person: Staff) => { mockSignIn.crmUser = person.crmUser; mockSignIn.orgId = person.org; return request(app); };

const HOUR = 3_600_000;
const soon = (hours: number) => new Date(Date.now() + hours * HOUR);
function lead(fields: any = {}) {
  const row = { _id: id(), organizationId: ORG, firstName: 'Ana', lastName: 'Cruz', updatedAt: new Date(), ...fields };
  db.leads.rows.push(row);
  return row._id;
}
function car(fields: any = {}) {
  const row = { _id: id(), organizationId: ORG, year: 2021, make: 'Ford', modelName: 'F-150', vin: '1FTEW1EP5MFA12345', stockNumber: 'A123', ...fields };
  db.vehicles.rows.push(row);
  return row._id;
}
function visit(leadId: string | null, fields: any = {}) {
  const row = { _id: id(), organizationId: ORG, entryType: 'appointment', status: 'scheduled', startTime: soon(24), leadId, vehicleIds: [], participants: [], createdAt: new Date(), updatedAt: soon(0.01), ...fields };
  db.appointments.rows.push(row);
  return row;
}
const threadOf = async (person: Staff, leadId: string) => (await as(person).post('/room/threads').send({ leadId })).body.data.id as string;
const bodies = async (person: Staff, threadId: string) => (await as(person).get(`/room/threads/${threadId}/messages`)).body.data.messages.map((message: any) => message.body);

/** The five early access accounts. Set here, so a shorter list on a tester's own computer doesn't change the results. */
const PILOTS = ['jovialis@suprahai.com', 'charl@suprahai.com', 'rj@suprahai.com', 'jasmin@suprahai.com', 'jeanette@suprahai.com'];
/** Whether One Room is open to everyone, as it is released. */
const SHIPPED_OPEN = oneRoomRollout.open;
/** What an admin sets on the Members page to keep someone out of One Room. */
const allRemoved = (org = ORG) => ONE_ROOM_FEATURES.map((feature) => ({ organizationId: org, feature, allowed: false }));

beforeEach(() => {
  jest.clearAllMocks();
  tables.forEach((table) => { table.rows.length = 0; });
  oneRoomRollout.open = SHIPPED_OPEN;
  oneRoomRollout.pilotEmails = [...PILOTS];
  (listEarlierConversations as jest.Mock).mockResolvedValue({ leads: [] });
  db.organizations.rows.push({ _id: ORG, name: 'Action Auto Utah' });
});

/* ───────────────────────── who can enter ───────────────────────── */

describe('if it is ever closed to early access again', () => {
  beforeEach(() => { oneRoomRollout.open = false; });

  it('lets in only the five named accounts, whatever other roles people have', async () => {
    for (const email of PILOTS) {
      expect((await as(staff(email)).get('/room/me')).body.data.features).toEqual(['crm', 'lot', 'dealDesk']);
    }
    const boss = staff('boss@dealer.com', { role: 'super_admin', crmRole: 'admin' });
    const given = staff('given@dealer.com', { access: [{ organizationId: ORG, feature: 'crm', allowed: true }] });
    for (const person of [boss, given]) {
      expect((await as(person).get('/room/me')).body.data.features).toEqual([]);
      for (const path of ['/room/people', '/room/threads', '/room/locations', '/room/attention', '/room/prep', `/room/threads/${id()}`]) {
        expect((await as(person).get(path)).status).toBe(403);
      }
      expect((await as(person).post(`/room/prep/${id()}/ready`)).status).toBe(403);
    }
  });

  it('keeps out a pilot account that was deactivated, in the CRM or on the website', async () => {
    const rj = staff('rj@suprahai.com');
    db.crmUsers.rows[0].isActive = false;
    expect((await as(rj).get('/room/threads')).status).toBe(403);
    db.crmUsers.rows[0].isActive = true;
    db.users.rows[0].isActive = false;
    expect((await as(rj).get('/room/threads')).status).toBe(403);
  });
});

describe('open to everyone (2026-12-08)', () => {
  it('every staff member has every feature, and alerts for a whole team follow their role', async () => {
    expect(SHIPPED_OPEN).toBe(true);
    const people = {
      salesperson: staff('sales@dealer.com'), crmManager: staff('manager@dealer.com', { crmRole: 'manager' }),
      tech: staff('tech@dealer.com'), reviewer: staff('reviewer@dealer.com'), finance: staff('finance@dealer.com'), both: staff('both@dealer.com'),
    };
    db.transferSettings.rows.push({ _id: id(), organizationId: ORG, techIds: [people.tech.crmId, people.both.crmId], managerIds: [] });
    db.deskSettings.rows.push({ _id: id(), organizationId: ORG, reviewerIds: [people.reviewer.crmId], financeManagerIds: [people.finance.crmId, people.both.crmId], managerIds: [] });
    for (const person of Object.values(people)) {
      expect((await as(person).get('/room/me')).body.data).toEqual(expect.objectContaining({ features: ['crm', 'lot', 'dealDesk'], open: true }));
    }
    const roleFeatures = async (person: Staff) => (await oneRoomPeople(ORG, person.id))[0].roleFeatures;
    expect(await roleFeatures(people.salesperson)).toEqual([]);
    expect(await roleFeatures(people.tech)).toEqual(['lot']);
    expect(await roleFeatures(people.reviewer)).toEqual(['dealDesk']);
    expect(await roleFeatures(people.finance)).toEqual(['dealDesk']);
    expect(await roleFeatures(people.both)).toEqual(['lot', 'dealDesk']);
    // CRM managers are also managers in Deal Desk and Vehicle Transfers today.
    expect(await roleFeatures(people.crmManager)).toEqual(['crm', 'lot', 'dealDesk']);
    // A feature an admin removed is gone for alerts too.
    db.users.rows.find((user) => user._id === people.both.id).oneRoomAccess = [{ organizationId: ORG, feature: 'lot', allowed: false }];
    expect(await roleFeatures(people.both)).toEqual(['dealDesk']);
  });

  it('an admin gives and removes one feature by hand, and it applies to the very next request', async () => {
    const admin = staff('admin@dealer.com', { role: 'admin', crmRole: 'admin' });
    const sales = staff('sales@dealer.com');
    const manager = staff('manager@dealer.com', { crmRole: 'manager' });
    const set = async (by: any, person: Staff, feature: string, access: string) => {
      const res: any = { status: (code: number) => { res.code = code; return res; }, json: jest.fn() };
      let failure: any;
      await updateMemberOneRoomAccess({ params: { id: ORG, userId: person.id }, body: { feature, access }, orgId: ORG, ...by } as any, res, (error: any) => { failure = error; });
      for (let wait = 0; wait < 50 && !failure && !res.code; wait += 1) await new Promise((done) => setTimeout(done, 1));
      return failure?.statusCode || res.code;
    };
    const asAdmin = { orgRole: 'admin', user: { _id: admin.id, role: 'admin' } };
    const features = async (person: Staff) => (await as(person).get('/room/me')).body.data.features;

    expect(await set(asAdmin, sales, 'crm', 'removed')).toBe(200);
    expect(await features(sales)).toEqual(['lot', 'dealDesk']);
    expect((await as(sales).get(`/room/threads/${id()}/customer-messages`)).status).toBe(403);
    expect(await set(asAdmin, sales, 'lot', 'removed')).toBe(200);
    expect(await set(asAdmin, sales, 'dealDesk', 'removed')).toBe(200);
    expect((await as(sales).get('/room/threads')).status).toBe(403);
    expect(await set(asAdmin, sales, 'crm', 'allowed')).toBe(200);
    expect(await features(sales)).toEqual(['crm']);
    expect((await as(sales).get('/room/threads')).status).toBe(200);
    // Back to the default, which is allowed.
    expect(await set(asAdmin, sales, 'lot', 'role')).toBe(200);
    expect(await features(sales)).toEqual(['crm', 'lot']);

    expect(await set(asAdmin, manager, 'dealDesk', 'removed')).toBe(200);
    expect(await features(manager)).toEqual(['crm', 'lot']);
    expect(await set(asAdmin, manager, 'dealDesk', 'role')).toBe(200);
    expect(await features(manager)).toEqual(['crm', 'lot', 'dealDesk']);

    // Only an admin of this dealership, for its own staff, and only real features.
    expect(await set({ orgRole: 'member', user: { _id: sales.id, role: 'employee' } }, sales, 'crm', 'allowed')).toBe(403);
    expect(await set({ orgRole: 'admin', orgId: OTHER_ORG, user: { _id: id(), role: 'admin' } }, sales, 'crm', 'allowed')).toBe(403);
    expect(await set(asAdmin, staff('else@other.com', { org: OTHER_ORG }), 'crm', 'allowed')).toBe(404);
    expect(await set(asAdmin, sales, 'payroll', 'allowed')).toBe(400);
  });

  it("access removed in one dealership doesn't count in another", async () => {
    const person = staff('sales@dealer.com', { access: allRemoved(OTHER_ORG) });
    expect((await as(person).get('/room/me')).body.data.features).toEqual(['crm', 'lot', 'dealDesk']);
  });
});

/* ───────────────────────── booking → prep → ready ───────────────────────── */

describe('from booking to ready', () => {
  let rj: Staff; let jasmin: Staff; let charl: Staff;
  beforeEach(async () => {
    [rj, jasmin, charl] = [staff('rj@suprahai.com'), staff('jasmin@suprahai.com'), staff('charl@suprahai.com')];
    await syncOneRoom(ORG); // someone opened One Room
  });

  it('a booked car gets one prep task, the lot techs are told, and one confirmation tells the CRM and Deal Desk people on the visit', async () => {
    // Everyone can confirm, but only lot techs, managers and admins are alerted.
    const manager = staff('manager@dealer.com', { crmRole: 'manager' });
    db.transferSettings.rows.push({ _id: id(), organizationId: ORG, techIds: [rj.crmId], managerIds: [] });
    const leadId = lead({ assignedTo: charl.id });
    const f150 = car();
    visit(leadId, { vehicleIds: [f150] });
    await Promise.all([syncOneRoom(ORG), syncOneRoom(ORG), syncOneRoom(ORG)]);
    await syncOneRoom(ORG);

    expect(db.prep.rows).toHaveLength(1);
    expect(db.transfers.rows).toHaveLength(0); // prep never orders a transfer
    expect(told()).toEqual([expect.objectContaining({ type: 'one_room_prep', people: [rj.id, manager.id], message: "Get the 2021 Ford F-150 ready for Ana Cruz's appointment." })]);
    const threadId = await threadOf(rj, leadId);
    expect(await bodies(rj, threadId)).toEqual(['Appointment booked', 'Prep needed']);

    // A finished transfer is only an arrival.
    db.transfers.rows.push({ _id: id(), organizationId: ORG, vehicleRef: 'A123', status: 'done', completedAt: new Date(), requestedAt: new Date(), locationName: 'Orem' });
    await syncOneRoom(ORG);
    await syncOneRoom(ORG);
    expect(await bodies(rj, threadId)).toEqual(['Appointment booked', 'Prep needed', 'Arrived at Orem']);
    expect(db.prep.rows[0].status).toBe('needed');

    db.deals.rows.push({ _id: id(), organizationId: ORG, dealNumber: 7, stage: 'submitted', stageEnteredAt: soon(-5), customer: { leadId }, reviewer: { id: jasmin.crmId }, createdAt: new Date() });
    (notifyUsers as jest.Mock).mockClear();
    const [task] = (await as(rj).get('/room/prep')).body.data;
    expect(task).toEqual(expect.objectContaining({ vehicle: '2021 Ford F-150', stock: 'A123', customer: 'Ana Cruz', status: 'needed' }));
    // Pressed twice at the same moment, then once more later.
    const [presser] = await oneRoomPeople(ORG, rj.id);
    const answers = await Promise.all([markReady(presser, ORG, task.id), markReady(presser, ORG, task.id)]);
    expect(answers.map((answer) => answer.status)).toEqual(['ready', 'ready']);
    expect((await as(rj).post(`/room/prep/${task.id}/ready`)).body.data.status).toBe('ready');
    expect(told()).toEqual([expect.objectContaining({ type: 'one_room_ready', people: [charl.id, jasmin.id], message: "The 2021 Ford F-150 is ready for Ana Cruz's appointment." })]);
    expect((await bodies(rj, threadId)).filter((body: string) => body.startsWith('Ready for appointment'))).toEqual(['Ready for appointment, confirmed by rj']);
  });

  it("when nobody on the visit can be told it's ready, the people whose role covers it are, not every staff member", async () => {
    const manager = staff('manager@dealer.com', { crmRole: 'manager' });
    const removed = staff('removed@dealer.com', { access: allRemoved() });
    visit(lead({ assignedTo: removed.id }), { vehicleIds: [car()] });
    await syncOneRoom(ORG);
    (notifyUsers as jest.Mock).mockClear();
    const [presser] = await oneRoomPeople(ORG, rj.id);
    await markReady(presser, ORG, String(db.prep.rows[0]._id));
    for (let wait = 0; wait < 50 && !told().length; wait += 1) await new Promise((done) => setTimeout(done, 1));
    expect(told()).toEqual([expect.objectContaining({ type: 'one_room_ready', people: [manager.id] })]);
  });

  it('only people with the Lot Techs feature can confirm', async () => {
    const leadId = lead();
    visit(leadId, { vehicleId: car() });
    await syncOneRoom(ORG);
    db.users.rows.find((user) => user._id === jasmin.id).oneRoomAccess = [{ organizationId: ORG, feature: 'lot', allowed: false }];
    expect((await as(jasmin).post(`/room/prep/${db.prep.rows[0]._id}/ready`)).status).toBe(403);
    expect(db.prep.rows[0].status).toBe('needed');
  });

  it('a car picked later gets its task then; changing the car or cancelling ends the old one', async () => {
    const leadId = lead();
    const [first, second] = [car(), car({ stockNumber: 'B456', vin: '2T1BURHE0JC099999' })];
    const booked = visit(leadId, { customerBooking: { isCustomerBooking: true } });
    await syncOneRoom(ORG);
    expect(db.prep.rows).toHaveLength(0);

    const pick = (vehicleId: string) => as(rj).put(`/room/appointments/${booked._id}/vehicle`).send({ vehicleId });
    expect((await pick(first)).status).toBe(200);
    expect(db.prep.rows.map((task) => task.status)).toEqual(['needed']);
    await as(rj).post(`/room/prep/${db.prep.rows[0]._id}/ready`);

    expect((await pick(second)).status).toBe(200);
    expect(db.prep.rows.map((task) => task.status)).toEqual(['cancelled', 'needed']);
    expect((await as(rj).post(`/room/prep/${db.prep.rows[0]._id}/ready`)).status).toBe(409);

    // Back to the first car: the same task again, and it needs a new confirmation.
    expect((await pick(first)).status).toBe(200);
    expect(db.prep.rows.map((task) => [task.status, task.readyAt])).toEqual([['needed', undefined], ['cancelled', undefined]]);

    db.appointments.rows[0].status = 'cancelled';
    expect((await as(rj).post(`/room/prep/${db.prep.rows[0]._id}/ready`)).status).toBe(409);
    await syncOneRoom(ORG);
    expect(db.prep.rows.every((task) => task.status === 'cancelled')).toBe(true);
  });

  it('choosing a car and confirming it reply without waiting for everyone to be told', async () => {
    const booked = visit(lead(), { customerBooking: { isCustomerBooking: true } });
    const f150 = car();
    (notifyUsers as jest.Mock).mockImplementation(() => new Promise(() => undefined)); // never finishes
    try {
      const chosen = await as(rj).put(`/room/appointments/${booked._id}/vehicle`).send({ vehicleId: f150 });
      expect(chosen.body.data).toEqual({ id: f150, name: '2021 Ford F-150', stock: 'A123' });
      const confirmed = await as(rj).post(`/room/prep/${db.prep.rows[0]._id}/ready`);
      expect(confirmed.body.data).toEqual(expect.objectContaining({ status: 'ready', readyBy: 'rj' }));
      expect(told().map((entry) => entry.type)).toEqual(['one_room_prep', 'one_room_ready']);
    } finally {
      (notifyUsers as jest.Mock).mockReset();
    }
  });

  it("choosing a car follows the CRM's rule for who can edit an appointment, and only takes this dealership's cars", async () => {
    const own = visit(lead(), { createdBy: rj.crmId });
    const theirs = car({ organizationId: OTHER_ORG });
    expect((await as(jasmin).put(`/room/appointments/${own._id}/vehicle`).send({ vehicleId: car() })).status).toBe(403);
    expect((await as(rj).put(`/room/appointments/${own._id}/vehicle`).send({ vehicleId: theirs })).status).toBe(400);
    expect((await as(rj).put(`/room/appointments/${own._id}/vehicle`).send({ vehicleId: car() })).status).toBe(200);
  });
});

/* ───────────────────────── chats ───────────────────────── */

describe('one chat per customer', () => {
  let rj: Staff; let jasmin: Staff;
  beforeEach(() => { [rj, jasmin] = [staff('rj@suprahai.com'), staff('jasmin@suprahai.com')]; });

  it("a customer's second lead opens the same chat, and two chats become one when the CRM links them", async () => {
    const [first, second] = [lead(), lead({ firstName: 'Anna' })];
    const [chat, other] = [await threadOf(rj, first), await threadOf(rj, second)];
    expect(other).not.toBe(chat);
    await as(rj).post(`/room/threads/${other}/messages`).send({ body: 'Coming at 2' });
    (listEarlierConversations as jest.Mock).mockResolvedValue({ leads: [{ _id: first }] });
    expect(await threadOf(rj, second)).toBe(chat);
    expect(db.threads.rows.filter((thread) => !thread.keys.includes('team'))).toHaveLength(1);
    expect(await bodies(jasmin, chat)).toEqual(['Coming at 2']);
    // Old links and notifications still open it.
    expect((await as(rj).get(`/room/threads/${other}`)).body.data.id).toBe(chat);
  });

  it("a customer's record opens the same chat as their lead", async () => {
    const customer = { _id: id(), organizationId: ORG, firstName: 'Ana', lastName: 'Cruz' };
    const theirs = { _id: id(), organizationId: OTHER_ORG, firstName: 'Ben', lastName: 'Diaz' };
    db.customers.rows.push(customer, theirs);
    const chat = await threadOf(rj, lead({ customerId: customer._id, customerLink: { status: 'linked' } }));
    const open = (customerId: string) => as(rj).post('/room/threads').send({ customerId });
    expect((await open(customer._id)).body.data.id).toBe(chat);
    expect((await open(theirs._id)).status).toBe(404);
  });

  it('opening the same customer at the same moment makes one chat', async () => {
    const leadId = lead();
    const opened = await Promise.all([threadOf(rj, leadId), threadOf(rj, leadId), threadOf(rj, leadId)]);
    expect(new Set(opened).size).toBe(1);
  });

  it('a customer with many visits has all of them in the chat', async () => {
    const all = staff('jovialis@suprahai.com');
    const ana = lead();
    for (let day = 1; day <= 15; day++) visit(ana, { startTime: soon(day * 24) });
    const { body } = await as(all).get(`/room/threads/${await threadOf(all, ana)}`);
    expect(body.data.visits).toHaveLength(15);
  });

  it('mentions reach only people who can enter, and neither notifications nor live updates carry the message', async () => {
    const outsider = staff('sales@dealer.com', { access: allRemoved() });
    const chat = await threadOf(rj, lead());
    const sent = await as(rj).post(`/room/threads/${chat}/messages`).send({ body: 'Bring the second key', mentions: [jasmin.id, outsider.id, rj.id] });
    expect(sent.status).toBe(200);
    expect(told()).toEqual([{ people: [jasmin.id], type: 'one_room_mention', title: 'You were mentioned', message: 'rj mentioned you in One Room: Ana Cruz.' }]);
    const live = (emitToUser as jest.Mock).mock.calls;
    expect(live.map(([person]) => person).sort()).toEqual([rj.id, jasmin.id].sort());
    expect(JSON.stringify(live)).not.toContain('second key');
    // Internal: nothing was written to the CRM lead.
    expect(db.leads.rows[0].notes).toBeUndefined();
    expect((await as(rj).post(`/room/threads/${chat}/messages`).send({ body: '   ' })).status).toBe(400);
    expect((await as(rj).post(`/room/threads/${chat}/messages`).send({ body: 'x'.repeat(4001) })).status).toBe(400);
  });

  it('pictures, videos and files are checked, kept private, and open only for people in the room', async () => {
    const upload = storageService.upload as jest.Mock;
    upload.mockImplementation(async (file: any, folder: string) => `${folder}/${file.originalname}`);
    const chat = await threadOf(rj, lead());
    const path = `/room/threads/${chat}/messages`;
    const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32)]);
    const video = Buffer.from('....ftypisom....isom');

    const sent = await as(rj).post(path).field('body', '').field('mentions[]', jasmin.id).attach('files', photo, 'Front José.jpg').attach('files', video, 'walkaround.mp4');
    expect(sent.status).toBe(200);
    expect(upload).toHaveBeenCalledWith(expect.anything(), 'one-room-attachments', 'private', { allowLocalFallback: false });
    expect(told().map((entry) => entry.people)).toEqual([[jasmin.id]]);
    const [message] = (await as(jasmin).get(path)).body.data.messages;
    expect(message.attachments).toEqual([
      { url: 'https://files.test/one-room-attachments/Front José.jpg', available: true, originalName: 'Front José.jpg', mimeType: 'image/jpeg', size: photo.length },
      expect.objectContaining({ originalName: 'walkaround.mp4', mimeType: 'video/mp4' }),
    ]);
    expect(sent.body.data).toEqual(message);

    // Not what it says it is, too many, too big, or no access: nothing is stored.
    upload.mockClear();
    expect((await as(rj).post(path).attach('files', Buffer.from('<script>'), 'photo.jpg')).status).toBe(400);
    expect((await as(rj).post(path).attach('files', Buffer.from('MZ'), 'setup.exe')).status).toBe(400);
    expect((await as(rj).post(path).attach('files', Buffer.concat([photo, Buffer.alloc(25 * 1024 * 1024)]), 'big.jpg')).body.message).toBe('Each file must be 25 MB or smaller');
    const many = as(rj).post(path);
    for (let count = 0; count < 6; count += 1) many.attach('files', photo, `${count}.jpg`);
    expect((await many).status).toBe(400);
    expect((await as(staff('sales@dealer.com', { access: allRemoved() })).post(path).attach('files', photo, 'a.jpg')).status).toBe(403);
    expect((await as(staff('charl@suprahai.com', { org: OTHER_ORG })).post(path).attach('files', photo, 'a.jpg')).status).toBe(404);
    expect(upload).not.toHaveBeenCalled();

    // One file can't be stored: the other is removed and no message is posted.
    upload.mockResolvedValueOnce('one-room-attachments/kept.jpg').mockRejectedValueOnce(new Error('storage is down'));
    expect((await as(rj).post(path).attach('files', photo, 'a.jpg').attach('files', photo, 'b.jpg')).status).toBe(500);
    expect(storageService.delete).toHaveBeenCalledWith('one-room-attachments/kept.jpg', 'private');
    expect(db.messages.rows).toHaveLength(1);
  });

  it('a message sent again after a lost connection is posted once', async () => {
    const chat = await threadOf(rj, lead());
    const message = { body: 'Coming at 2', mentions: [jasmin.id], sendId: 'a1b2c3d4-e5f6' };
    const send = (person: Staff) => as(person).post(`/room/threads/${chat}/messages`).send(message);
    const [first, again] = [await send(rj), await send(rj)];
    expect(again.body.data).toEqual(first.body.data);
    expect(told()).toHaveLength(1);
    await send(jasmin);
    expect(await bodies(rj, chat)).toEqual(['Coming at 2', 'Coming at 2']);
  });

  it("One Room notifications are in a category the bell shows for website accounts", async () => {
    for (const type of ['one_room_mention', 'one_room_prep', 'one_room_ready']) {
      await notificationService.createNotification({ userId: jasmin.id, organizationId: ORG, type, title: 'Title', message: 'Message' });
    }
    expect(db.notifications.rows.map((notice) => notice.category)).toEqual(['team', 'appointments', 'appointments']);
  });

  it('deal updates, deals and customer texts are only for people with that permission', async () => {
    const manager = staff('manager@dealer.com', { crmRole: 'manager' });
    const tech = staff('tech@dealer.com', { access: allRemoved().filter((entry) => entry.feature !== 'lot') });
    const rep = staff('rep@dealer.com', { access: allRemoved().filter((entry) => entry.feature !== 'dealDesk') });
    const leadId = lead();
    await syncOneRoom(ORG);
    db.deals.rows.push({ _id: id(), organizationId: ORG, dealNumber: 7, stage: 'in_fi', stageEnteredAt: soon(0.01), customer: { leadId }, createdAt: new Date() });
    await syncOneRoom(ORG);
    const chat = await threadOf(manager, leadId);
    const deal = db.deals.rows[0]._id;
    await as(manager).post(`/room/threads/${chat}/messages`).send({ body: 'Numbers are in', about: { type: 'deal', id: deal } });

    expect(await bodies(manager, chat)).toEqual(['Deal moved to In F&I', 'Numbers are in']);
    expect((await as(manager).get(`/room/threads/${chat}`)).body.data.deals).toEqual([{ id: deal, number: 7, stage: 'In F&I' }]);
    // A lot tech, and a Deal Desk person who isn't on this deal, follow the chat without its deal.
    for (const person of [tech, rep]) {
      const { messages } = (await as(person).get(`/room/threads/${chat}/messages`)).body.data;
      expect(messages.map((message: any) => [message.body, message.about])).toEqual([['Numbers are in', null]]);
      expect((await as(person).get(`/room/threads/${chat}`)).body.data.deals).toEqual([]);
      expect((await as(person).get(`/room/threads/${chat}/customer-messages`)).status).toBe(403);
    }
    (buildLeadConversation as jest.Mock).mockResolvedValue({
      items: [{ id: 'n', kind: 'note', author: { name: 'rj' }, body: 'private note' }, { id: 's', kind: 'message', channel: 'sms', direction: 'inbound', author: { name: 'Ana' }, body: 'See you at 2', occurredAt: 'now' }],
      nextCursor: null, unavailableSources: [],
    });
    const texts = (await as(manager).get(`/room/threads/${chat}/customer-messages`)).body.data.messages;
    expect(texts.map((entry: any) => entry.body)).toEqual(['See you at 2']);
  });

  it("a chat locks when the customer's lead is closed in the CRM, and unlocks when one is open again", async () => {
    const upload = storageService.upload as jest.Mock;
    const ana = lead({ status: 'Working' });
    const chat = await threadOf(rj, ana);
    const send = () => as(rj).post(`/room/threads/${chat}/messages`).send({ body: 'Hello' });
    const closed = async () => [(await as(rj).get(`/room/threads/${chat}`)).body.data.closed, (await as(rj).get('/room/threads')).body.data.threads[0].closed];
    const status = (value: string) => { db.leads.rows.find((row) => row._id === ana).status = value; };

    // Deal Desk still needs the chat while the customer is in finance.
    for (const open of ['Working', 'In Finance']) {
      status(open);
      expect(await closed()).toEqual([null, false]);
      expect((await send()).status).toBe(200);
    }
    for (const ended of ['Closed', 'Sold', 'Bad Lead', 'Do Not Contact']) {
      status(ended);
      expect(await closed()).toEqual([ended, true]);
      expect((await send()).status).toBe(409);
    }
    expect((await as(rj).post(`/room/threads/${chat}/messages`).attach('files', Buffer.from([0xff, 0xd8, 0xff, 0]), 'a.jpg')).status).toBe(409);
    expect(upload).not.toHaveBeenCalled();
    expect(db.messages.rows).toHaveLength(2);

    // The same customer asks about another car.
    (listEarlierConversations as jest.Mock).mockResolvedValue({ leads: [{ _id: ana }] });
    expect(await threadOf(rj, lead({ status: 'New' }))).toBe(chat);
    expect(await closed()).toEqual([null, false]);
    expect((await send()).status).toBe(200);
    const { team } = (await as(rj).get('/room/threads')).body.data;
    expect((await as(rj).post(`/room/threads/${team.id}/messages`).send({ body: 'Hi all' })).status).toBe(200);
  });

  it('chats come 20 to a page, and can be filtered by open or closed lead and by location', async () => {
    for (const name of ['Orem', 'Lehi']) db.locations.rows.push({ _id: id(), organizationId: ORG, name, status: 'active', aliasKeys: [] });
    for (let count = 1; count <= 45; count += 1) {
      const leadId = lead({ firstName: `Buyer${count}`, status: count % 3 ? 'New' : 'Sold', location: count <= 5 ? 'OREM' : undefined });
      db.threads.rows.push({ _id: id(), organizationId: ORG, keys: [`lead:${leadId}`], name: `Buyer${count} Cruz`, oldIds: [], lastActivityAt: soon(-count), createdAt: new Date() });
    }
    const list = async (query = '') => {
      const { threads, page, pages, total, perPage } = (await as(rj).get(`/room/threads?${query}`)).body.data;
      return { names: threads.map((thread: any) => thread.name.split(' ')[0]), page, pages, total, perPage };
    };
    const buyers = (...numbers: number[]) => numbers.map((number) => `Buyer${number}`);
    const from = (first: number, last: number) => buyers(...Array.from({ length: last - first + 1 }, (_, index) => first + index));

    expect(await list()).toEqual({ names: from(1, 20), page: 1, pages: 3, total: 45, perPage: 20 });
    expect(await list('page=3')).toEqual(expect.objectContaining({ names: from(41, 45), page: 3 }));
    for (const past of ['page=99', 'page=3&status=anything']) expect(await list(past)).toEqual(expect.objectContaining({ page: 3 }));
    for (const wrong of ['page=0', 'page=-2', 'page=x', 'page[]=2&page[]=x']) expect(await list(wrong)).toEqual(expect.objectContaining({ page: 1, total: 45 }));
    expect(await list('status=open&page=2')).toEqual(expect.objectContaining({ names: from(31, 45).filter((_, index) => (index + 31) % 3), pages: 2, total: 30 }));
    expect(await list('status=closed')).toEqual(expect.objectContaining({ pages: 1, total: 15 }));
    expect(await list('location=Orem')).toEqual(expect.objectContaining({ names: from(1, 5), total: 5 }));
    expect(await list('location=Orem&status=closed')).toEqual(expect.objectContaining({ names: buyers(3), total: 1 }));
    expect(await list('location=Lehi')).toEqual({ names: [], page: 1, pages: 1, total: 0, perPage: 20 });
    expect(await list('search=buyer4&status=open')).toEqual(expect.objectContaining({ names: buyers(4, 40, 41, 43, 44) }));
    expect((await as(rj).get('/room/locations')).body.data).toEqual([{ name: 'Lehi', count: 0 }, { name: 'Orem', count: 5 }, { name: 'Unknown Location', count: 40 }]);
  });

  it('Needs attention has messages that mention you and the open customers you handle, and counts only new ones', async () => {
    const attention = async (person: Staff) => (await as(person).get('/room/attention')).body.data;
    const ana = await threadOf(rj, lead({ status: 'New', assignedTo: jasmin.crmId }));
    const ben = await threadOf(rj, lead({ firstName: 'Ben', status: 'New', helperReps: [{ userId: jasmin.id }] }));
    const cara = await threadOf(rj, lead({ firstName: 'Cara', status: 'Sold', assignedTo: jasmin.id }));
    const dan = await threadOf(rj, lead({ firstName: 'Dan', status: 'New', assignedTo: rj.id }));
    const say = async (chat: string, body: string, mentions: string[] = []) => (await as(rj).post(`/room/threads/${chat}/messages`).send({ body, mentions })).body.data.id;
    const first = await say(dan, 'Can you call Dan?', [jasmin.id]);
    await say(ana, 'Coming at 2');
    await say(dan, 'Note to self', [rj.id]);

    const before = await attention(jasmin);
    expect(before.mentions).toEqual([expect.objectContaining({ messageId: first, threadId: dan, name: 'Dan Cruz', by: 'rj', text: 'Can you call Dan?', isNew: true })]);
    expect(before.customers.map((entry: any) => entry.threadId).sort()).toEqual([ana, ben].sort());
    expect(before.customers.map((entry: any) => entry.threadId)).not.toContain(cara);
    expect((notifyUsers as jest.Mock).mock.calls[0][5]).toEqual({ route: `/crm/one-room?thread=${dan}&message=${first}` });

    // Reading a chat clears it from the count, not from the list.
    await new Promise((done) => setTimeout(done, 5));
    for (const chat of [ana, ben]) await as(jasmin).post(`/room/threads/${chat}/read`);
    expect(await attention(jasmin)).toEqual(expect.objectContaining({ count: 1, mentions: [expect.objectContaining({ isNew: true })] }));
    await as(jasmin).post(`/room/threads/${dan}/read`);
    expect(await attention(jasmin)).toEqual(expect.objectContaining({ count: 0, mentions: [expect.objectContaining({ isNew: false })] }));
    // Your own messages don't need your attention.
    expect((await attention(rj)).mentions).toEqual([]);
    expect(await attention(staff('charl@suprahai.com', { org: OTHER_ORG }))).toEqual({ mentions: [], customers: [], count: 0 });
  });

  it("another dealership's chats, prep, people and updates are never reachable", async () => {
    const outsider = staff('jovialis@suprahai.com', { org: OTHER_ORG });
    const leadId = lead();
    visit(leadId, { vehicleIds: [car()] });
    await syncOneRoom(ORG);
    const chat = await threadOf(rj, leadId);
    (emitToUser as jest.Mock).mockClear();
    await as(rj).post(`/room/threads/${chat}/messages`).send({ body: 'Hello', mentions: [outsider.id] });
    expect((emitToUser as jest.Mock).mock.calls.map(([person]) => person)).not.toContain(outsider.id);
    expect(told().flatMap((entry) => entry.people)).not.toContain(outsider.id);
    for (const path of [`/room/threads/${chat}`, `/room/threads/${chat}/messages`, `/room/threads/${chat}/customer-messages`]) {
      expect((await as(outsider).get(path)).status).toBe(404);
    }
    expect((await as(outsider).post(`/room/threads/${chat}/messages`).send({ body: 'Hi' })).status).toBe(404);
    expect((await as(outsider).post('/room/threads').send({ leadId })).status).toBe(404);
    expect((await as(outsider).post(`/room/prep/${db.prep.rows[0]._id}/ready`)).status).toBe(404);
    expect((await as(outsider).get('/room/prep')).body.data).toEqual([]);
    expect((await as(outsider).get('/room/people')).body.data.map((person: any) => person.id)).toEqual([outsider.id]);
    expect((await as(outsider).get('/room/threads?search=Ana')).body.data).toEqual(expect.objectContaining({ threads: [], customers: [] }));
  });
});

/* ───────────────────────── SuprahPay payments (2026-12-08) ───────────────────────── */

describe('SuprahPay payments', () => {
  let rj: Staff; let jasmin: Staff; let charl: Staff;
  const pause = () => new Promise((done) => setTimeout(done, 3));
  function payment(fields: any = {}) {
    const row = {
      _id: id(), organizationId: ORG, customerId: 'ana@example.com', customerName: 'Ana Cruz', customerEmail: 'ana@example.com',
      amount: 500, subtotal: 500, taxRate: 0, taxAmount: 0, currency: 'usd', status: 'pending', purpose: 'car_deposit', invoiceNumber: 'INV-202612-0001',
      description: 'Deposit for the 2021 Ford F-150', lineItems: [{ label: 'Deposit for the 2021 Ford F-150', kind: 'product', quantity: 1, unitPrice: 500, lineTotal: 500 }],
      createdBy: id(), createdAt: new Date(), updatedAt: new Date(), ...fields,
    };
    db.payments.rows.push(row);
    return row;
  }
  /** Something happens to a payment, saved the way SuprahPay saves it. */
  const change = (row: any, fields: any) => Object.assign(row, fields, { updatedAt: new Date() });
  const notes = async (person: Staff, chat: string) =>
    (await as(person).get(`/room/threads/${chat}/messages`)).body.data.messages.map((message: any) => [message.body, message.about?.label ?? null]);
  const details = async (person: Staff, chat: string) => (await as(person).get(`/room/threads/${chat}`)).body.data;

  beforeEach(async () => {
    rj = staff('rj@suprahai.com', { finance: true });
    jasmin = staff('jasmin@suprahai.com');
    charl = staff('charl@suprahai.com', { finance: true });
    (findOpenLeadForContact as jest.Mock).mockImplementation(async () => null);
    await syncOneRoom(ORG); // someone opened One Room
    await pause();
  });

  it('a request sent from a lead shows in that chat for Finance access only, and paying it tells the Finance people handling the customer', async () => {
    const leadId = lead({ email: 'ana@example.com', assignedTo: charl.id });
    const deposit = payment({ leadId });
    await syncOneRoom(ORG);
    await syncOneRoom(ORG);
    const chat = await threadOf(rj, leadId);
    const label = '$500.00 · Deposit to hold a car · INV-202612-0001';
    expect(await notes(rj, chat)).toEqual([['Payment requested', label]]);
    expect(await notes(jasmin, chat)).toEqual([]);
    expect(told()).toEqual([]);

    expect((await as(rj).get('/room/me')).body.data.finance).toBe(true);
    expect((await as(jasmin).get('/room/me')).body.data.finance).toBe(false);
    expect((await details(rj, chat)).payments).toEqual([expect.objectContaining({ id: deposit._id, number: 'INV-202612-0001', label, purpose: 'Deposit to hold a car', amount: 500, status: 'pending' })]);
    expect((await details(rj, chat)).subjects).toContainEqual({ type: 'payment', id: deposit._id, label });
    expect((await details(jasmin, chat)).payments).toEqual([]);
    expect((await details(jasmin, chat)).subjects.filter((subject: any) => subject.type === 'payment')).toEqual([]);

    // The invoice, to look at only. No contact details are sent.
    const invoice = (await as(rj).get(`/room/threads/${chat}/payments/${deposit._id}`)).body.data;
    expect(invoice).toEqual(expect.objectContaining({
      description: 'Deposit for the 2021 Ford F-150', subtotal: 500, taxRate: 0, taxAmount: 0, refundedAmount: 0, dispute: null,
      lines: [{ label: 'Deposit for the 2021 Ford F-150', kind: 'product', quantity: 1, unitPrice: 500, lineTotal: 500 }],
    }));
    expect(JSON.stringify(invoice)).not.toMatch(/ana@example\.com|Ana Cruz/);
    expect((await as(jasmin).get(`/room/threads/${chat}/payments/${deposit._id}`)).status).toBe(403);

    // Payment notes don't mark the chat unread: not everyone can see them.
    expect((await as(jasmin).get('/room/threads')).body.data.threads).toEqual([expect.objectContaining({ id: chat, unread: false })]);

    change(deposit, { status: 'succeeded', paidAt: new Date() });
    await syncOneRoom(ORG);
    expect(told()).toEqual([{ type: 'one_room_payment', people: [charl.id], title: 'Payment received', message: 'Ana Cruz paid invoice INV-202612-0001.' }]);
    expect((notifyUsers as jest.Mock).mock.calls[0][5]).toEqual({ route: `/crm/one-room?thread=${chat}` });

    await pause();
    change(deposit, { refundedAmount: 100, refundedAt: new Date() });
    await syncOneRoom(ORG);
    await pause();
    change(deposit, { status: 'refunded', refundedAmount: 500, refundedAt: new Date() });
    await syncOneRoom(ORG);
    await syncOneRoom(ORG);
    expect((await notes(rj, chat)).map(([body]: string[]) => body)).toEqual(['Payment requested', 'Paid', 'Partly refunded, $100.00 so far', 'Refunded in full']);
    expect(told()).toHaveLength(1);
  });

  it("other payments find the customer's open lead by email or phone; dealership bills and other dealerships' payments never show", async () => {
    const leadId = lead({ email: 'ana@example.com', assignedTo: jasmin.id });
    (findOpenLeadForContact as jest.Mock).mockImplementation(async (_org: string, contact: any) =>
      (contact.email === 'ana@example.com' || contact.phone === '8015550100' ? { _id: leadId } : null));
    const paid = payment({ status: 'succeeded', paidAt: new Date(), purpose: 'down_payment', invoiceNumber: 'INV-202612-0002', amount: 1250.5 });
    await pause();
    const byPhone = payment({ customerEmail: 'ana.work@example.com', customerPhone: '8015550100', purpose: 'service', invoiceNumber: 'INV-202612-0003', amount: 80 });
    const bill = payment({ billedTo: 'dealership', invoiceNumber: 'INV-202612-0004' });
    const elsewhere = payment({ organizationId: OTHER_ORG, invoiceNumber: 'INV-202612-0005' });
    const stranger = payment({ customerEmail: 'someone@example.com', invoiceNumber: 'INV-202612-0006' });
    await syncOneRoom(ORG);
    await syncOneRoom(ORG);
    const chat = await threadOf(rj, leadId);
    expect(await notes(rj, chat)).toEqual([
      ['Payment requested', '$1,250.50 · Down payment · INV-202612-0002'],
      ['Paid', '$1,250.50 · Down payment · INV-202612-0002'],
      ['Payment requested', '$80.00 · Service and repairs · INV-202612-0003'],
    ]);
    // Nobody handling Ana has Finance access, so everyone in One Room who has it is told.
    expect(told()).toEqual([expect.objectContaining({ type: 'one_room_payment', people: [rj.id, charl.id], message: 'Ana Cruz paid invoice INV-202612-0002.' })]);
    expect((await details(rj, chat)).payments.map((entry: any) => entry.number).sort()).toEqual(['INV-202612-0002', 'INV-202612-0003']);
    for (const other of [bill, elsewhere, stranger]) expect((await as(rj).get(`/room/threads/${chat}/payments/${other._id}`)).status).toBe(404);
    expect((await as(rj).get(`/room/threads/${chat}/payments/not-an-id`)).status).toBe(404);
    // A customer without an open lead is looked for again in a few minutes, not at every check.
    expect((findOpenLeadForContact as jest.Mock).mock.calls.filter(([, contact]) => contact.email === 'someone@example.com')).toHaveLength(1);

    change(paid, { disputeStatus: 'open', disputedAt: new Date(), disputedAmount: 1250.5 });
    await syncOneRoom(ORG);
    await pause();
    change(paid, { disputeStatus: 'lost', disputeClosedAt: new Date() });
    await syncOneRoom(ORG);
    change(byPhone, { status: 'cancelled' });
    await syncOneRoom(ORG);
    expect((await notes(rj, chat)).slice(3).map(([body]: string[]) => body)).toEqual([
      "Disputed with the customer's bank", 'Dispute lost: the money went back to the customer', 'Payment cancelled',
    ]);
    expect((await as(rj).get(`/room/threads/${chat}/payments/${paid._id}`)).body.data.dispute).toEqual(expect.objectContaining({ status: 'lost', amount: 1250.5 }));
  });

  it('only Finance access can tag a message with a payment; others see the message without it, and losing access applies straight away', async () => {
    const leadId = lead({ email: 'ana@example.com' });
    const deposit = payment({ leadId });
    await syncOneRoom(ORG);
    const chat = await threadOf(rj, leadId);
    const about = { type: 'payment', id: deposit._id };
    expect((await as(jasmin).post(`/room/threads/${chat}/messages`).send({ body: 'Paid yet?', about })).status).toBe(400);
    expect((await as(rj).post(`/room/threads/${chat}/messages`).send({ body: 'Deposit is in', about })).status).toBe(200);
    const shown = async (person: Staff) =>
      (await as(person).get(`/room/threads/${chat}/messages`)).body.data.messages.map((message: any) => ({ body: message.body, about: message.about?.type ?? null }));
    expect(await shown(rj)).toEqual([{ body: 'Payment requested', about: 'payment' }, { body: 'Deposit is in', about: 'payment' }]);
    expect(await shown(jasmin)).toEqual([{ body: 'Deposit is in', about: null }]);

    db.users.rows.find((user) => user._id === rj.id).financeOrganizationIds = [];
    expect(await shown(rj)).toEqual([{ body: 'Deposit is in', about: null }]);
    expect((await as(rj).get(`/room/threads/${chat}/payments/${deposit._id}`)).status).toBe(403);
    // Admins always have Finance access.
    expect((await as(staff('jeanette@suprahai.com', { role: 'admin' })).get('/room/me')).body.data.finance).toBe(true);
  });
});
