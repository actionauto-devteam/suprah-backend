jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => ({ to: () => ({ emit: jest.fn() }) }),
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Notification from '../src/models/Notification.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadRoutes from '../src/routes/lead.route';
import { forgetRepSlots } from '../src/utils/leadRepSlot';
import { NOT_A_LEAD_STATUS } from '../src/constants/leadStatus';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const REFUSED = 'This lead already has a sales rep. You can take it over once the customer has waited 1 hour with no reply.';
const MINUTE = 60_000;
const SORTS = ['newest', 'oldest', 'waiting_longest', 'latest_activity', 'customer_activity', 'last_attempt'];

type Person = { user: mongoose.Types.ObjectId; crm: mongoose.Types.ObjectId; name: string; role: string; crmRole: string; department?: string };
const person = (name: string, options: Partial<Person> = {}): Person =>
  ({ user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name, role: 'employee', crmRole: 'employee', ...options });
const team = () => ({
  admin: person('Ada Admin', { role: 'admin', crmRole: 'admin' }),
  manager: person('Max Manager', { crmRole: 'manager' }),
  sam: person('Sam Sales', { department: 'SalesAndFinance' }),
  sue: person('Sue Sales'),
  olly: person('Olly Online', { department: 'OnlineTeam' }),
});
type Who = keyof ReturnType<typeof team>;

const listOrgId = new mongoose.Types.ObjectId();
const assignOrgId = new mongoose.Types.ObjectId();
const listTeam = team();
const assignTeam = team();
const tokens = new Map<string, string>();
let serial = 0;
const nextPhone = () => `+1801557${String(1000 + (++serial)).slice(-4)}`;

async function seedTeam(organizationId: mongoose.Types.ObjectId, group: Record<string, Person>, prefix: string) {
  const email = (key: string) => `${prefix}-${key}-${organizationId}@example.com`;
  await User.collection.insertMany(Object.entries(group).map(([key, entry]) => ({
    _id: entry.user, name: entry.name, email: email(key), password: 'x', role: entry.role, organizationId, isActive: true,
  })) as any[]);
  await CrmUser.collection.insertMany(Object.entries(group).map(([key, entry]) => ({
    _id: entry.crm, organizationId, fullName: entry.name, username: `${prefix}-${entry.crm}`, email: email(key), role: entry.crmRole, isActive: true, password: 'x',
    ...(entry.department ? { department: entry.department } : {}),
  })) as any[]);
  for (const [key, entry] of Object.entries(group)) tokens.set(`${prefix}:${key}`, generateCrmToken(String(entry.crm)));
}

const listAuth = (who: Who) => ({ Authorization: `Bearer ${tokens.get(`list:${who}`)}` });
const assignAuth = (who: Who) => ({ Authorization: `Bearer ${tokens.get(`assign:${who}`)}` });
const waitedSince = (minutes: number) => ({ followUp: { awaitingReplySince: new Date(Date.now() - minutes * MINUTE) } });

async function makeLead(organizationId: mongoose.Types.ObjectId, group: ReturnType<typeof team>, lastName: string, more: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId, createdBy: group.admin.user, firstName: 'Pat', lastName, phone: nextPhone(), email: `p129b${++serial}@example.com`,
    source: 'Website Inquiry', channel: 'web', status: 'Contacted', subject: 'Tacoma inquiry', comments: 'Is the Tacoma available?',
    assignedTo: group.sue.user, assignedAt: new Date(), ...more,
  } as any);
}

const LIST_NAMES = ['Mine', 'Free', 'SplitMine', 'OnlineMine', 'OnlineOnly', 'Waited', 'Fresh', 'Other'];
const SAM_SEES = ['Free', 'Mine', 'OnlineMine', 'OnlineOnly', 'SplitMine', 'Waited'];
const listLeads: Record<string, any> = {};
const locationOf = (name: string) => `P129b ${name}`;
const stockLetters: Record<string, string> = { Mine: 'A', Free: 'B', SplitMine: 'C', OnlineMine: 'D', OnlineOnly: 'E', Waited: 'F', Fresh: 'G', Other: 'H' };

const listAs = (who: Who, query: Record<string, string | number> = {}) =>
  request(app).get('/api/leads').query({ limit: 50, ...query }).set(listAuth(who)).expect(200);
const namesIn = (res: any) => res.body.data.leads.map((lead: any) => lead.lastName.replace(/^P129b/, '')).sort();
const countsAs = async (who: Who, path: string, query: Record<string, string> = {}) =>
  (await request(app).get(`/api/leads/${path}`).query(query).set(listAuth(who)).expect(200)).body.data.counts as Record<string, number>;
const sum = (counts: Record<string, number>, skip: string[] = []) =>
  Object.entries(counts).filter(([key]) => !skip.includes(key)).reduce((total, [, value]) => total + value, 0);

describe('Real-DB: Phase 129 add-on, plain sales rep list and take-over guard (local MongoDB only)', () => {
  beforeAll(async () => {
    const mainDb = mongoose.connection.db?.databaseName || '';
    const leadsDb = Lead.db.db?.databaseName || '';
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mainDb) || !/_test$/.test(leadsDb)) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${mainDb} (leads: ${leadsDb})`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Lead.createIndexes();
    await Organization.collection.insertMany([
      { _id: listOrgId, name: 'List Motors', slug: `p129b-list-${listOrgId}`, status: 'active', metadata: {} },
      { _id: assignOrgId, name: 'Assign Motors', slug: `p129b-assign-${assignOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    await seedTeam(listOrgId, listTeam, 'list');
    await seedTeam(assignOrgId, assignTeam, 'assign');
    forgetRepSlots();

    const t = listTeam;
    const extra: Record<string, Record<string, unknown>> = {
      Mine: { assignedTo: t.sam.user },
      Free: { assignedTo: null, assignedAt: null },
      SplitMine: { splitRep: { userId: t.sam.user, name: t.sam.name, markedAt: new Date() } },
      OnlineMine: { onlineRep: t.sam.user },
      OnlineOnly: { assignedTo: null, assignedAt: null, onlineRep: t.olly.user },
      Waited: waitedSince(61),
      Fresh: { ...waitedSince(30), firstContactBy: 'team', firstContactVia: 'team_text' },
      Other: {},
    };
    for (const name of LIST_NAMES) {
      listLeads[name] = await makeLead(listOrgId, t, `P129b${name}`, {
        location: locationOf(name), vehicle: { year: '2022', make: 'Toyota', model: 'Tacoma', stock: `${stockLetters[name]}${serial}` }, ...extra[name],
      });
    }
    const combinedInto = { leadId: listLeads.Other._id, at: new Date(), previousStatus: 'Contacted' };
    await makeLead(listOrgId, t, 'P129bCombined', { location: locationOf('Combined'), vehicle: { stock: 'Z1' }, combinedInto });
    await makeLead(listOrgId, t, 'P129bNotALead', { location: locationOf('NotALead'), vehicle: { stock: 'Y1' }, status: NOT_A_LEAD_STATUS });
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  describe('the Lead Inbox list', () => {
    it('shows a plain sales rep only free leads, their leads and leads waiting 1 hour, in every sort', async () => {
      for (const sortBy of SORTS) {
        const res = await listAs('sam', { listScope: 'inbox', sortBy });
        expect(namesIn(res)).toEqual(SAM_SEES);
        expect(res.body.data.total).toBe(SAM_SEES.length);
        expect(res.body.data.pages).toBe(1);
      }
    });

    it('pages the limited list with the limited total', async () => {
      const first = await listAs('sam', { listScope: 'inbox', limit: 2, page: 1 });
      expect(first.body.data.total).toBe(6);
      expect(first.body.data.pages).toBe(3);
      expect(first.body.data.leads).toHaveLength(2);
      const pages = [first];
      for (const page of [2, 3]) pages.push(await listAs('sam', { listScope: 'inbox', limit: 2, page }));
      expect(pages.flatMap(namesIn).sort()).toEqual(SAM_SEES);
    });

    it('shows everything without the scope, so other screens are unchanged', async () => {
      const res = await listAs('sam');
      expect(namesIn(res)).toEqual([...LIST_NAMES].sort());
      expect(res.body.data.total).toBe(8);
    });

    it('turns the limit off while searching, but not for a blank search', async () => {
      expect(namesIn(await listAs('sam', { listScope: 'inbox', search: 'P129bOther' }))).toEqual(['Other']);
      const digits = String(listLeads.Fresh.phone).replace(/\D/g, '').slice(1);
      expect(namesIn(await listAs('sam', { listScope: 'inbox', search: digits }))).toEqual(['Fresh']);
      const blank = await listAs('sam', { listScope: 'inbox', search: '    ' });
      expect(namesIn(blank)).toEqual(SAM_SEES);
    });

    it('keeps the full list for an admin, a manager and the Online Team', async () => {
      for (const who of ['admin', 'manager', 'olly'] as Who[]) {
        const res = await listAs(who, { listScope: 'inbox' });
        expect(namesIn(res)).toEqual([...LIST_NAMES].sort());
        expect(res.body.data.total).toBe(8);
      }
    });
  });

  describe('the counts', () => {
    it('match the limited list for a plain sales rep', async () => {
      const scope = { listScope: 'inbox' };
      const status = await countsAs('sam', 'status-counts', scope);
      expect(status).toEqual({ Contacted: 6 });
      const locations = await countsAs('sam', 'location-counts', scope);
      expect(Object.keys(locations).sort()).toEqual(SAM_SEES.map(locationOf).sort());
      expect(sum(locations)).toBe(6);
      const types = await countsAs('sam', 'lead-type-counts', scope);
      expect(types.inbound + types.outbound).toBe(6);
      expect(types.outbound).toBe(0);
      const stock = await countsAs('sam', 'stock-counts', scope);
      expect(Object.keys(stock).sort()).toEqual(SAM_SEES.map((name) => stockLetters[name]).sort());
    });

    it('match the full set without the scope and for a manager', async () => {
      for (const [who, query] of [['sam', {}], ['manager', { listScope: 'inbox' }], ['olly', { listScope: 'inbox' }]] as Array<[Who, Record<string, string>]>) {
        const status = await countsAs(who, 'status-counts', query);
        expect(status).toEqual({ Contacted: 8, [NOT_A_LEAD_STATUS]: 1 });
        const locations = await countsAs(who, 'location-counts', query);
        expect(Object.keys(locations).sort()).toEqual(LIST_NAMES.map(locationOf).sort());
        const types = await countsAs(who, 'lead-type-counts', query);
        expect(types.inbound).toBe(7);
        expect(types.outbound).toBe(1);
        const stock = await countsAs(who, 'stock-counts', query);
        expect(Object.keys(stock).sort()).toEqual(LIST_NAMES.map((name) => stockLetters[name]).sort());
      }
    });

    it('leaves My Leads counts as they were', async () => {
      expect(await countsAs('sam', 'status-counts', { mine: 'true' })).toEqual({ Contacted: 3 });
      expect(await countsAs('sam', 'status-counts', { mine: 'true', listScope: 'inbox' })).toEqual({ Contacted: 3 });
    });
  });

  describe('the rep spots answer', () => {
    it('tells the website who has the limited list', async () => {
      const expected: Record<Who, boolean> = { sam: true, sue: true, admin: false, manager: false, olly: false };
      for (const who of Object.keys(expected) as Who[]) {
        const res = await request(app).get('/api/leads/rep-slots').set(listAuth(who)).expect(200);
        expect(res.body.data.limitedInbox).toBe(expected[who]);
        expect(res.body.data.mySlot).toBe(who === 'olly' ? 'online' : 'sales');
      }
    });
  });

  describe('replacing the sales rep', () => {
    const t = assignTeam;
    const uid = (who: Who) => String(t[who].user);
    const assign = (lead: any, who: Who, body: Record<string, unknown>) =>
      request(app).patch(`/api/leads/${lead._id}/assign`).set(assignAuth(who)).send(body);
    const lead = (more: Record<string, unknown> = {}) => makeLead(assignOrgId, t, `Assign${++serial}`, more);
    const stored = async (id: unknown): Promise<any> => Lead.findById(id).select('assignedTo assignmentHistory onlineRep splitRep').lean();
    const notices = (card: any) => Notification.find({ type: 'lead_assigned', 'metadata.leadId': String(card._id) }).lean();

    it('refuses a plain sales rep taking or removing a teammate lead, and changes nothing', async () => {
      const other = await lead();
      const take = await assign(other, 'sam', { assignedTo: uid('sam'), expectedAssignedTo: uid('sue') });
      expect(take.status).toBe(403);
      expect(take.body.message).toBe(REFUSED);
      const remove = await assign(other, 'sam', { assignedTo: null });
      expect(remove.status).toBe(403);
      expect(remove.body.message).toBe(REFUSED);
      const toOther = await assign(other, 'sam', { assignedTo: uid('olly') });
      expect(toOther.status).toBe(403);
      const after = await stored(other._id);
      expect(String(after.assignedTo)).toBe(uid('sue'));
      expect(after.assignmentHistory || []).toHaveLength(0);
      expect(await notices(other)).toEqual([]);
    });

    it('refuses before 1 hour of waiting and allows after it', async () => {
      const fresh = await lead(waitedSince(30));
      expect((await assign(fresh, 'sam', { assignedTo: uid('sam') })).status).toBe(403);
      const waited = await lead(waitedSince(61));
      const ok = await assign(waited, 'sam', { assignedTo: uid('sam'), expectedAssignedTo: uid('sue') }).expect(200);
      expect(String(ok.body.data.assignedTo)).toBe(uid('sam'));
      expect(String((await stored(waited._id)).assignedTo)).toBe(uid('sam'));
    });

    it('lets a manager and the Online Team replace the sales rep anytime', async () => {
      const other = await lead();
      await assign(other, 'manager', { assignedTo: uid('sam') }).expect(200);
      expect(String((await stored(other._id)).assignedTo)).toBe(uid('sam'));
      const fresh = await lead(waitedSince(30));
      await assign(fresh, 'olly', { assignedTo: uid('olly') }).expect(200);
      expect(String((await stored(fresh._id)).assignedTo)).toBe(uid('olly'));
      const byAdmin = await lead();
      await assign(byAdmin, 'admin', { assignedTo: null }).expect(200);
      expect((await stored(byAdmin._id)).assignedTo ?? null).toBeNull();
    });

    it('allows an empty spot, the same person, and handing off my own lead', async () => {
      const free = await lead({ assignedTo: null, assignedAt: null });
      await assign(free, 'sam', { assignedTo: uid('sam'), expectedAssignedTo: null }).expect(200);
      await assign(free, 'sam', { assignedTo: uid('sam') }).expect(200);
      await assign(free, 'sam', { assignedTo: uid('sue') }).expect(200);
      expect(String((await stored(free._id)).assignedTo)).toBe(uid('sue'));
      const same = await lead();
      await assign(same, 'sam', { assignedTo: uid('sue') }).expect(200);
      const mine = await lead({ assignedTo: t.sam.user });
      await assign(mine, 'sam', { assignedTo: null }).expect(200);
      expect((await stored(mine._id)).assignedTo ?? null).toBeNull();
    });

    it('still answers an old copy with 409 first, and a sold lead with the sold message', async () => {
      const other = await lead();
      const stale = await assign(other, 'sam', { assignedTo: uid('sam'), expectedAssignedTo: null });
      expect(stale.status).toBe(409);
      expect(stale.body.message).toBe('This lead just changed. Refresh and try again.');
      const sold = await lead({ status: 'Sold' });
      const refused = await assign(sold, 'sam', { assignedTo: uid('sam') });
      expect(refused.status).toBe(403);
      expect(refused.body.message).toBe('This lead is sold, so only a manager or an admin can change its rep.');
    });

    it('keeps a closed teammate lead hidden and protected even when the customer waited', async () => {
      const closed = await lead({ ...waitedSince(120), status: 'Bought Elsewhere' });
      const open = await lead(waitedSince(120));
      const scopedIds = async (who: Who, status: string) => (await request(app).get('/api/leads')
        .query({ limit: 50, listScope: 'inbox', status }).set(assignAuth(who)).expect(200)).body.data.leads.map((card: any) => String(card._id));
      expect(await scopedIds('sam', 'Bought Elsewhere')).not.toContain(String(closed._id));
      expect(await scopedIds('sam', 'Contacted')).toContain(String(open._id));
      expect(await scopedIds('manager', 'Bought Elsewhere')).toContain(String(closed._id));
      const counts = (await request(app).get('/api/leads/status-counts').query({ listScope: 'inbox' }).set(assignAuth('sam')).expect(200)).body.data.counts;
      expect(counts['Bought Elsewhere']).toBeUndefined();
      const refused = await assign(closed, 'sam', { assignedTo: uid('sam'), expectedAssignedTo: uid('sue') });
      expect(refused.status).toBe(403);
      expect(refused.body.message).toBe(REFUSED);
      expect(String((await stored(closed._id)).assignedTo)).toBe(uid('sue'));
    });

    it('stops the take-over if the holder answers while it is being saved', async () => {
      const waited = await lead(waitedSince(120));
      const realFindOne = User.findOne.bind(User);
      let answered = false;
      const spy = jest.spyOn(User, 'findOne').mockImplementation(((filter: any, ...rest: any[]) => {
        if (answered || String(filter?._id || '') !== uid('sam')) return realFindOne(filter, ...rest);
        answered = true;
        return Lead.updateOne({ _id: waited._id }, { $unset: { 'followUp.awaitingReplySince': '' } })
          .then(() => realFindOne(filter, ...rest));
      }) as any);
      try {
        const res = await assign(waited, 'sam', { assignedTo: uid('sam'), expectedAssignedTo: uid('sue') });
        expect(answered).toBe(true);
        expect(res.status).toBe(409);
        expect(res.body.message).toBe('This lead just changed. Refresh and try again.');
      } finally {
        spy.mockRestore();
      }
      const after = await stored(waited._id);
      expect(String(after.assignedTo)).toBe(uid('sue'));
      expect(after.assignmentHistory || []).toHaveLength(0);
    });

    it('leaves the online rep and the split deal rules as they were', async () => {
      const other = await lead();
      await request(app).patch(`/api/leads/${other._id}/online-rep`).set(assignAuth('sam')).send({ userId: uid('sam') }).expect(200);
      expect(String((await stored(other._id)).onlineRep)).toBe(uid('sam'));
      const shared = await lead();
      const split = await request(app).patch(`/api/leads/${shared._id}/split`).set(assignAuth('sam')).send({ userId: uid('sam') });
      expect(split.status).toBe(403);
      expect(split.body.message).toBe("Only the lead's main rep, a manager or an admin can split this deal.");
      await request(app).patch(`/api/leads/${shared._id}/split`).set(assignAuth('sue')).send({ userId: uid('sam') }).expect(200);
      expect(String((await stored(shared._id)).splitRep?.userId)).toBe(uid('sam'));
    });
  });
});
