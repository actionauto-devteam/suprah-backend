jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
}));
const mockRoomEvents: Array<{ room: unknown; event: string; data: any }> = [];
const mockSocketIO = { to: (room: unknown) => ({ emit: (event: string, data: any) => mockRoomEvents.push({ room, event, data }) }) };
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => mockSocketIO,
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
import { emitToUser } from '../src/utils/socketEmitter';
import { crmStaffRoom } from '../src/utils/crmStaffRoom';
import { forgetRepSlots } from '../src/utils/leadRepSlot';
import { leadSoldCreditShares } from '../src/utils/soldCredit';
import * as crmStaff from '../src/utils/crmStaff';
import * as soldCreditService from '../src/services/leadSoldCredit.service';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const orgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const listOrgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
type Person = { user: mongoose.Types.ObjectId; crm: mongoose.Types.ObjectId; name: string; role: string; crmRole: string; department?: string; userDepartment?: string };
const person = (name: string, options: Partial<Person> = {}): Person =>
  ({ user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name, role: 'employee', crmRole: 'employee', ...options });
const people = {
  owner: person('Olivia Owner', { role: 'admin', crmRole: 'admin' }),
  manager: person('Mia Manager', { crmRole: 'manager' }),
  sam: person('Sam Sales', { department: 'SalesAndFinance' }),
  sue: person('Sue Sales'),
  olly: person('Olly Online', { department: 'OnlineTeam' }),
  opal: person('Opal Online', { department: 'Online Team' }),
  stan: person('Stan Recon', { department: 'Recon', userDepartment: 'OnlineTeam' }),
  rita: person('Rita Recon', { department: 'Recon' }),
};
type Who = keyof typeof people;
const copyUser = new mongoose.Types.ObjectId();
const goneOnline = person('Gina Gone', { department: 'OnlineTeam' });
const strangerUser = new mongoose.Types.ObjectId();
const listPeople = {
  viewer: person('Vic Viewer', { role: 'admin', crmRole: 'admin' }),
  salesA: person('Al Sales'),
  salesB: person('Bo Sales'),
  onlineA: person('Ann Online', { department: 'OnlineTeam' }),
  onlineB: person('Bea Online', { department: 'OnlineTeam' }),
};
const tokens: Record<string, string> = {};
let serial = 0;
const nextPhone = () => `+1801558${String(1000 + (++serial)).slice(-4)}`;
const nextEmail = () => `p129online${++serial}@example.com`;
const auth = (who: Who) => ({ Authorization: `Bearer ${tokens[who]}` });
const userId = (who: Who) => String(people[who].user);
const setOnline = (lead: any, who: Who, body: Record<string, unknown>) =>
  request(app).patch(`/api/leads/${lead._id}/online-rep`).set(auth(who)).send(body);
const assign = (lead: any, who: Who, body: Record<string, unknown>) =>
  request(app).patch(`/api/leads/${lead._id}/assign`).set(auth(who)).send(body);
const setStatus = (lead: any, who: Who, status: string) =>
  request(app).patch(`/api/leads/${lead._id}`).set(auth(who)).send({ status });

async function makeLead(more: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: people.owner.user, firstName: 'Pat', lastName: `Online${++serial}`, phone: nextPhone(), email: nextEmail(),
    source: 'Website Inquiry', channel: 'web', status: 'Contacted', subject: 'Tacoma inquiry', comments: 'Is the Tacoma available?',
    assignedTo: people.sue.user, assignedAt: new Date(), ...more,
  } as any);
}

const stored = async (leadId: unknown): Promise<any> =>
  Lead.findById(leadId).select('assignedTo status splitRep onlineRep onlineRepHistory assignmentHistory soldCredit').lean();
const noticesFor = (lead: any) =>
  Notification.find({ type: 'lead_assigned', 'metadata.leadId': String(lead._id) }).select('userId title message metadata').lean();
const roomUpdatesFor = (lead: any) => mockRoomEvents
  .filter((entry) => entry.event === 'lead:update' && String(entry.data?._id) === String(lead._id));

async function seedPeople(organizationId: mongoose.Types.ObjectId, group: Record<string, Person>, prefix: string) {
  const email = (key: string) => `${prefix}-${key.toLowerCase()}-${organizationId}@example.com`;
  await User.collection.insertMany(Object.entries(group).map(([key, entry]) => ({
    _id: entry.user, name: entry.name, email: email(key), password: 'x', role: entry.role, organizationId, isActive: true,
    ...(entry.userDepartment ? { personalInfo: { department: entry.userDepartment } } : {}),
  })) as any[]);
  await CrmUser.collection.insertMany(Object.entries(group).map(([key, entry]) => ({
    _id: entry.crm, organizationId, fullName: entry.name, username: `${prefix}-${entry.crm}`, email: email(key), role: entry.crmRole, isActive: true, password: 'x',
    ...(entry.department ? { department: entry.department } : {}),
  })) as any[]);
  for (const key of Object.keys(group)) tokens[key] = generateCrmToken(String(group[key].crm));
}

describe('Real-DB: Phase 129 sales rep and online rep (local MongoDB only)', () => {
  beforeAll(async () => {
    const mainDb = mongoose.connection.db?.databaseName || '';
    const leadsDb = Lead.db.db?.databaseName || '';
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mainDb) || !/_test$/.test(leadsDb)) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${mainDb} (leads: ${leadsDb})`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Lead.createIndexes();
    await Organization.collection.insertMany([
      { _id: orgId, name: 'Two Spot Motors', slug: `p129-online-${orgId}`, status: 'active', metadata: {} },
      { _id: otherOrgId, name: 'Other Motors', slug: `p129-online-other-${otherOrgId}`, status: 'active', metadata: {} },
      { _id: listOrgId, name: 'List Motors', slug: `p129-online-list-${listOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    await seedPeople(orgId, people, 'p129o');
    await seedPeople(listOrgId, listPeople, 'p129l');
    await User.collection.insertMany([
      { _id: copyUser, name: 'Cory Copy', email: `p129o-copy-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true, personalInfo: { department: 'OnlineTeam' } },
      { _id: goneOnline.user, name: goneOnline.name, email: `p129o-gone-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: false },
      { _id: strangerUser, name: 'Other Rep', email: `p129o-other-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: otherOrgId, isActive: true },
    ] as any[]);
    await CrmUser.collection.insertOne({
      _id: goneOnline.crm, organizationId: orgId, fullName: goneOnline.name, username: `p129o-${goneOnline.crm}`, email: `p129o-gone-${orgId}@example.com`,
      role: 'employee', isActive: false, password: 'x', department: 'OnlineTeam',
    } as any);
    forgetRepSlots();
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  describe('which spot a person belongs to', () => {
    it('reads the Online Team from the CRM department, falls back to the main account copy, and tells the viewer their spot', async () => {
      const online = await request(app).get('/api/leads/rep-slots').set(auth('olly')).expect(200);
      expect(online.body.data.mySlot).toBe('online');
      expect([...online.body.data.onlineRepIds].sort()).toEqual([userId('olly'), userId('opal'), String(copyUser)].sort());
      const sales = await request(app).get('/api/leads/rep-slots').set(auth('sam')).expect(200);
      expect(sales.body.data.mySlot).toBe('sales');
      const stale = await request(app).get('/api/leads/rep-slots').set(auth('stan')).expect(200);
      expect(stale.body.data.mySlot).toBe('sales');
      expect(stale.body.data.onlineRepIds).not.toContain(userId('stan'));
      expect(stale.body.data.onlineRepIds).not.toContain(String(goneOnline.user));
      const opal = await request(app).get('/api/leads/rep-slots').set(auth('opal')).expect(200);
      expect(opal.body.data.mySlot).toBe('online');
    });
  });

  describe('setting the online rep', () => {
    it('sets, changes and removes the online rep, keeps history, and tells only the new online rep', async () => {
      const lead = await makeLead();
      const set = await setOnline(lead, 'sam', { userId: userId('olly') }).expect(200);
      expect(set.body.message).toBe('Online rep saved');
      expect(set.body.data).toEqual({ _id: String(lead._id), status: 'Contacted', assignedTo: userId('sue'), splitRep: null, onlineRep: userId('olly') });
      let after = await stored(lead._id);
      expect(String(after.onlineRep)).toBe(userId('olly'));
      expect(String(after.assignedTo)).toBe(userId('sue'));
      expect(after.onlineRepHistory).toHaveLength(1);
      expect(after.onlineRepHistory[0]).toMatchObject({ from: null, to: people.olly.user, changedBy: people.sam.user, changedByName: 'Sam Sales', via: 'manual' });
      expect(after.assignmentHistory || []).toHaveLength(0);
      let notices: any[] = await noticesFor(lead);
      expect(notices.map((n) => String(n.userId))).toEqual([String(people.olly.crm)]);
      expect(notices[0]).toMatchObject({ title: `Online rep on Pat ${lead.lastName}`, message: 'Sam Sales made you the online rep on this lead.' });
      expect(notices[0].metadata.route).toBe(`/crm/leads?leadId=${lead._id}`);
      const updates = roomUpdatesFor(lead);
      expect(updates).toHaveLength(1);
      expect(updates[0].room).toBe(crmStaffRoom(ORG));
      expect(String(updates[0].data.onlineRep)).toBe(userId('olly'));
      expect(emitToUser).toHaveBeenCalledWith(userId('olly'), 'lead:assigned', expect.objectContaining({ leadId: String(lead._id), assignedBy: 'Sam Sales' }));

      const same = await setOnline(lead, 'sam', { userId: userId('olly') }).expect(200);
      expect(same.body.message).toBe('No change');

      const changed = await setOnline(lead, 'sue', { userId: userId('opal'), expectedUserId: userId('olly') }).expect(200);
      expect(changed.body.data.onlineRep).toBe(userId('opal'));
      after = await stored(lead._id);
      expect(after.onlineRepHistory.at(-1)).toMatchObject({ from: people.olly.user, to: people.opal.user, via: 'manual' });

      const removed = await setOnline(lead, 'sam', { userId: null, expectedUserId: userId('opal') }).expect(200);
      expect(removed.body.message).toBe('Online rep removed');
      expect(removed.body.data.onlineRep).toBeNull();
      const raw: any = await Lead.collection.findOne({ _id: lead._id });
      expect('onlineRep' in raw).toBe(false);
      expect(raw.onlineRepHistory.at(-1)).toMatchObject({ from: people.opal.user, to: null, via: 'manual' });
      const again = await setOnline(lead, 'sam', { userId: null }).expect(200);
      expect(again.body.message).toBe('No change');

      await setOnline(lead, 'olly', { userId: userId('olly') }).expect(200);
      notices = await noticesFor(lead);
      expect(notices.map((n) => String(n.userId)).sort()).toEqual([String(people.olly.crm), String(people.opal.crm)].sort());
    });

    it('turns away the sales rep, the split partner, people not on the team, bad input, combined cards and missing leads', async () => {
      const lead = await makeLead({ splitRep: { userId: people.sam.user, name: 'Sam Sales', markedAt: new Date() } });
      const owner = await setOnline(lead, 'manager', { userId: userId('sue') });
      expect(owner.status).toBe(400);
      expect(owner.body.message).toBe('That person is already a sales rep on this lead.');
      const partner = await setOnline(lead, 'manager', { userId: userId('sam') });
      expect(partner.status).toBe(400);
      expect(partner.body.message).toBe('That person is already a sales rep on this lead.');
      const gone = await setOnline(lead, 'manager', { userId: String(goneOnline.user) });
      expect(gone.status).toBe(400);
      expect(gone.body.message).toBe('That team member is inactive or not on this team');
      expect((await setOnline(lead, 'manager', { userId: String(strangerUser) })).status).toBe(400);
      expect((await setOnline(lead, 'manager', { userId: 'not-an-id' })).status).toBe(400);
      const numeric = await setOnline(lead, 'manager', { userId: 42 });
      expect(numeric.status).toBe(400);
      expect(numeric.body.message).toBe('Pick a team member from the list');
      expect((await stored(lead._id)).onlineRep ?? null).toBeNull();

      const combined = await makeLead({ combinedInto: { leadId: lead._id, at: new Date(), previousStatus: 'Contacted' } });
      const blocked = await setOnline(combined, 'manager', { userId: userId('olly') });
      expect(blocked.status).toBe(409);
      expect(blocked.body.message).toBe('This card was combined into another lead. Change the online rep on the main lead instead.');
      expect((await setOnline({ _id: new mongoose.Types.ObjectId() }, 'manager', { userId: userId('olly') })).status).toBe(404);
    });

    it('on a sold lead only a manager or an admin can change the online rep', async () => {
      for (const status of ['Sold', 'In Finance', 'Online Financing']) {
        const lead = await makeLead({ status });
        const denied = await setOnline(lead, 'olly', { userId: userId('olly') });
        expect(denied.status).toBe(403);
        expect(denied.body.message).toBe('This lead is sold, so only a manager or an admin can change its online rep.');
        await setOnline(lead, 'manager', { userId: userId('olly') }).expect(200);
        await setOnline(lead, 'owner', { userId: userId('opal') }).expect(200);
        expect(String((await stored(lead._id)).onlineRep)).toBe(userId('opal'));
      }
    });

    it('refuses the change when the lead changed since the page loaded or while saving', async () => {
      const lead = await makeLead({ onlineRep: people.olly.user });
      const stale = await setOnline(lead, 'sam', { userId: userId('opal'), expectedUserId: null });
      expect(stale.status).toBe(409);
      expect(stale.body.message).toBe('This lead just changed. Refresh and try again.');
      expect(String((await stored(lead._id)).onlineRep)).toBe(userId('olly'));

      for (const change of [{ onlineRep: people.opal.user }, { status: 'Appointment Set' }, { assignedTo: people.olly.user }]) {
        const racing = await makeLead();
        const realLookup = crmStaff.requireTeamMember;
        const spy = jest.spyOn(crmStaff, 'requireTeamMember').mockImplementationOnce(async (org: string, id: unknown) => {
          await Lead.updateOne({ _id: racing._id }, { $set: change });
          return realLookup(org, id);
        });
        try {
          const res = await setOnline(racing, 'sam', { userId: userId('olly') });
          expect(res.status).toBe(409);
          expect(res.body.message).toBe('This lead just changed. Refresh and try again.');
        } finally {
          spy.mockRestore();
        }
        const after = await stored(racing._id);
        expect(after.onlineRepHistory ?? []).toHaveLength(0);
        expect(roomUpdatesFor(racing)).toEqual([]);
      }
    });
  });

  describe('the sales rep', () => {
    it('refuses a pick made on an old copy of the lead, and still works without the check', async () => {
      const lead = await makeLead({ followUp: { awaitingReplySince: new Date(Date.now() - 2 * 60 * 60 * 1000) } });
      const stale = await assign(lead, 'sam', { assignedTo: userId('sam'), expectedAssignedTo: null });
      expect(stale.status).toBe(409);
      expect(stale.body.message).toBe('This lead just changed. Refresh and try again.');
      expect(String((await stored(lead._id)).assignedTo)).toBe(userId('sue'));
      const ok = await assign(lead, 'sam', { assignedTo: userId('sam'), expectedAssignedTo: userId('sue') }).expect(200);
      expect(String(ok.body.data.assignedTo)).toBe(userId('sam'));
      await assign(lead, 'sue', { assignedTo: userId('sue') }).expect(200);
      expect(String((await stored(lead._id)).assignedTo)).toBe(userId('sue'));
    });

    it('refuses the pick when someone else changed the sales rep while saving', async () => {
      const lead = await makeLead({ assignedTo: null, assignedAt: null });
      const spy = jest.spyOn(soldCreditService, 'ensureSoldCreditSaved').mockImplementationOnce(async () => {
        await Lead.updateOne({ _id: lead._id }, { $set: { assignedTo: people.sam.user } });
      });
      try {
        const res = await assign(lead, 'sue', { assignedTo: userId('sue') });
        expect(res.status).toBe(409);
        expect(res.body.message).toBe('This lead just changed. Refresh and try again.');
      } finally {
        spy.mockRestore();
      }
      const after = await stored(lead._id);
      expect(String(after.assignedTo)).toBe(userId('sam'));
      expect(after.assignmentHistory || []).toHaveLength(0);
      expect(await noticesFor(lead)).toEqual([]);
    });

    it('unassigning only removes the sales rep and leaves the online rep', async () => {
      const lead = await makeLead({ onlineRep: people.olly.user, followUp: { awaitingReplySince: new Date(Date.now() - 2 * 60 * 60 * 1000) } });
      const res = await assign(lead, 'sam', { assignedTo: null }).expect(200);
      expect(res.body.message).toBe('Lead unassigned');
      const after = await stored(lead._id);
      expect(after.assignedTo ?? null).toBeNull();
      expect(String(after.onlineRep)).toBe(userId('olly'));
      expect(after.assignmentHistory.at(-1)).toMatchObject({ from: people.sue.user });
      expect(after.assignmentHistory.at(-1).to).toBeUndefined();
      expect(await noticesFor(lead)).toEqual([]);
    });

    it('making the online rep the sales rep takes them out of the online rep spot', async () => {
      const lead = await makeLead({ assignedTo: null, assignedAt: null, onlineRep: people.olly.user });
      const res = await assign(lead, 'sam', { assignedTo: userId('olly'), expectedAssignedTo: null }).expect(200);
      expect(String(res.body.data.assignedTo)).toBe(userId('olly'));
      expect(res.body.data.onlineRep ?? null).toBeNull();
      const after = await stored(lead._id);
      expect(String(after.assignedTo)).toBe(userId('olly'));
      expect(after.onlineRep ?? null).toBeNull();
      expect(after.onlineRepHistory.at(-1)).toMatchObject({ from: people.olly.user, to: null, changedBy: people.sam.user, via: 'became_sales_rep' });
      expect(after.assignmentHistory.at(-1)).toMatchObject({ to: people.olly.user });
    });

    it('a manager handing a sold lead to Recon saves the sale credit first, so the seller keeps it', async () => {
      const lead = await makeLead({
        status: 'Sold',
        assignedTo: people.sam.user,
        splitRep: { userId: people.sue.user, name: 'Sue Sales', markedAt: new Date() },
        statusHistory: [{ from: 'Appointment Set', to: 'Sold', changedAt: new Date('2026-11-02T18:00:00Z') }],
      });
      const denied = await assign(lead, 'sue', { assignedTo: userId('rita') });
      expect(denied.status).toBe(403);
      expect((await stored(lead._id)).soldCredit).toBeUndefined();
      await assign(lead, 'manager', { assignedTo: userId('rita'), expectedAssignedTo: userId('sam') }).expect(200);
      const after = await stored(lead._id);
      expect(String(after.assignedTo)).toBe(userId('rita'));
      expect(String(after.soldCredit.sellerId)).toBe(userId('sam'));
      expect(String(after.soldCredit.partnerId)).toBe(userId('sue'));
      expect(leadSoldCreditShares(after)).toEqual([{ userId: userId('sam'), credit: 0.5 }, { userId: userId('sue'), credit: 0.5 }]);
      const savedAt = new Date(after.soldCredit.savedAt).getTime();
      await assign(lead, 'manager', { assignedTo: userId('stan') }).expect(200);
      const later = await stored(lead._id);
      expect(String(later.soldCredit.sellerId)).toBe(userId('sam'));
      expect(new Date(later.soldCredit.savedAt).getTime()).toBe(savedAt);
    });
  });

  describe('sale credit when a lead is sold', () => {
    it('saves the seller and split partner at the sale, keeps them through In Finance, and a new sale saves the new seller', async () => {
      const lead = await makeLead({ status: 'Appointment Set', assignedTo: people.sam.user, splitRep: { userId: people.sue.user, name: 'Sue Sales', markedAt: new Date() } });
      await setStatus(lead, 'sam', 'Sold').expect(200);
      let after = await stored(lead._id);
      expect(String(after.soldCredit.sellerId)).toBe(userId('sam'));
      expect(String(after.soldCredit.partnerId)).toBe(userId('sue'));
      const firstSavedAt = new Date(after.soldCredit.savedAt).getTime();

      await setStatus(lead, 'manager', 'In Finance').expect(200);
      after = await stored(lead._id);
      expect(new Date(after.soldCredit.savedAt).getTime()).toBe(firstSavedAt);

      await setStatus(lead, 'manager', 'Contacted').expect(200);
      await assign(lead, 'manager', { assignedTo: userId('sue') }).expect(200);
      after = await stored(lead._id);
      expect(String(after.soldCredit.sellerId)).toBe(userId('sam'));
      expect(after.splitRep ?? null).toBeNull();

      await setStatus(lead, 'sue', 'Sold').expect(200);
      after = await stored(lead._id);
      expect(String(after.soldCredit.sellerId)).toBe(userId('sue'));
      expect(after.soldCredit.partnerId ?? null).toBeNull();
      expect(new Date(after.soldCredit.savedAt).getTime()).toBeGreaterThanOrEqual(firstSavedAt);
    });

    it('a sale with no sales rep saves an empty seller, and the online rep never gets credit', async () => {
      const lead = await makeLead({ status: 'Contacted', assignedTo: null, assignedAt: null, onlineRep: people.olly.user });
      await setStatus(lead, 'manager', 'Sold').expect(200);
      const after = await stored(lead._id);
      expect(after.soldCredit).toMatchObject({ sellerId: null, partnerId: null });
      expect(leadSoldCreditShares(after)).toEqual([]);
    });
  });

  describe('lead list filters', () => {
    const ids: Record<string, string> = {};
    const listAuth = () => ({ Authorization: `Bearer ${tokens.viewer}` });
    const listed = async (query: Record<string, string>) => {
      const res = await request(app).get('/api/leads').set(listAuth()).query({ limit: '100', ...query });
      return res;
    };
    const names = async (query: Record<string, string>) => {
      const res = await listed(query);
      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(res.body.data.leads.length);
      return (res.body.data.leads as any[]).map((lead) => lead.firstName).sort();
    };

    beforeAll(async () => {
      const base = { organizationId: listOrgId, source: 'Manual Entry', channel: 'sms', status: 'Contacted', isRead: true };
      const docs = [
        { firstName: 'Both', assignedTo: listPeople.salesA.user, onlineRep: listPeople.onlineA.user },
        { firstName: 'SalesOnly', assignedTo: listPeople.salesA.user, additionalAssignees: [{ userId: listPeople.salesB.user, name: 'Bo Sales', addedAt: new Date() }] },
        { firstName: 'OnlineOnly', assignedTo: null, onlineRep: listPeople.onlineB.user },
        { firstName: 'Nobody', assignedTo: null },
        {
          firstName: 'Split', status: 'Sold', assignedTo: listPeople.salesB.user, onlineRep: listPeople.onlineA.user,
          splitRep: { userId: listPeople.salesA.user, name: 'Al Sales', markedAt: new Date() },
          soldCredit: { sellerId: listPeople.salesB.user, partnerId: listPeople.salesA.user, savedAt: new Date() },
        },
        { firstName: 'Combined', assignedTo: listPeople.salesA.user, onlineRep: listPeople.onlineA.user, combinedInto: { leadId: new mongoose.Types.ObjectId() } },
      ];
      const now = Date.now();
      const inserted = docs.map((doc, index) => ({
        _id: new mongoose.Types.ObjectId(), ...base, ...doc,
        createdAt: new Date(now - index * 60000), updatedAt: new Date(now - index * 60000),
      }));
      await Lead.collection.insertMany(inserted as any[]);
      for (const doc of inserted) ids[doc.firstName] = String(doc._id);
    });

    it('filters by sales rep and online rep, alone and together, with a matching total', async () => {
      const salesA = String(listPeople.salesA.user);
      const onlineA = String(listPeople.onlineA.user);
      expect(await names({})).toEqual(['Both', 'Nobody', 'OnlineOnly', 'SalesOnly', 'Split']);
      expect(await names({ salesRep: 'assigned' })).toEqual(['Both', 'SalesOnly', 'Split']);
      expect(await names({ salesRep: 'unassigned' })).toEqual(['Nobody', 'OnlineOnly']);
      expect(await names({ salesRep: salesA })).toEqual(['Both', 'SalesOnly', 'Split']);
      expect(await names({ salesRep: String(listPeople.salesB.user) })).toEqual(['Split']);
      expect(await names({ onlineRep: 'assigned' })).toEqual(['Both', 'OnlineOnly', 'Split']);
      expect(await names({ onlineRep: 'unassigned' })).toEqual(['Nobody', 'SalesOnly']);
      expect(await names({ onlineRep: onlineA })).toEqual(['Both', 'Split']);
      expect(await names({ salesRep: salesA, onlineRep: onlineA })).toEqual(['Both', 'Split']);
      expect(await names({ salesRep: 'unassigned', onlineRep: 'assigned' })).toEqual(['OnlineOnly']);
      expect(await names({ salesRep: 'assigned', onlineRep: 'unassigned' })).toEqual(['SalesOnly']);
      expect(await names({ salesRep: 'unassigned', onlineRep: 'unassigned' })).toEqual(['Nobody']);
      for (const sortBy of ['newest', 'oldest', 'waiting_longest', 'last_attempt', 'latest_activity', 'customer_activity']) {
        expect(await names({ salesRep: salesA, onlineRep: onlineA, sortBy })).toEqual(['Both', 'Split']);
        expect(await names({ salesRep: 'unassigned', onlineRep: 'assigned', sortBy })).toEqual(['OnlineOnly']);
      }
      const paged = await listed({ salesRep: 'assigned', limit: '2', page: '1' });
      expect(paged.body.data.total).toBe(3);
      expect(paged.body.data.leads).toHaveLength(2);
    });

    it('keeps the old person filter meaning any spot, and Unassigned meaning no sales rep', async () => {
      expect(await names({ assignedTo: String(listPeople.onlineA.user) })).toEqual(['Both', 'Split']);
      expect(await names({ assignedTo: String(listPeople.salesA.user) })).toEqual(['Both', 'SalesOnly', 'Split']);
      expect(await names({ assignedTo: 'unassigned' })).toEqual(['Nobody', 'OnlineOnly']);
      expect(await names({ assignedTo: 'unassigned', onlineRep: String(listPeople.onlineB.user) })).toEqual(['OnlineOnly']);
    });

    it('turns away a filter value that is not a person or a choice from the list', async () => {
      const bad: Array<Record<string, string>> = [{ salesRep: 'nobody' }, { onlineRep: 'someone' }, { salesRep: '123' }, { onlineRep: 'aaaaaaaaaaaa' }];
      for (const query of bad) {
        const res = await listed(query);
        expect(res.status).toBe(400);
        expect(res.body.message).toBe('Pick a team member from the list');
      }
    });

    it('list rows and the single lead carry the online rep and the saved credit, never the old extra people', async () => {
      const res = await listed({});
      const row = (name: string) => res.body.data.leads.find((lead: any) => lead.firstName === name);
      expect(row('Both').onlineRep).toBe(String(listPeople.onlineA.user));
      expect(row('SalesOnly').additionalAssignees).toBeUndefined();
      expect(row('SalesOnly').onlineRep).toBeUndefined();
      expect(row('Split').soldCredit).toMatchObject({ sellerId: String(listPeople.salesB.user), partnerId: String(listPeople.salesA.user) });
      const single = await request(app).get(`/api/leads/${ids.Split}`).set(listAuth()).expect(200);
      expect(single.body.data.onlineRep).toBe(String(listPeople.onlineA.user));
      expect(single.body.data.soldCredit).toMatchObject({ sellerId: String(listPeople.salesB.user) });
      const legacy = await request(app).get(`/api/leads/${ids.SalesOnly}`).set(listAuth()).expect(200);
      expect(legacy.body.data.additionalAssignees).toBeUndefined();
    });

    it('the online rep sees the lead in My Leads and its counts', async () => {
      const onlineAuth = { Authorization: `Bearer ${tokens.onlineB}` };
      const mine = await request(app).get('/api/leads').set(onlineAuth).query({ limit: '100', assignedTo: String(listPeople.onlineB.user), statusGroup: 'open' }).expect(200);
      expect(mine.body.data.leads.map((lead: any) => lead.firstName)).toEqual(['OnlineOnly']);
      const counts = await request(app).get('/api/leads/assigned-new-count').set(onlineAuth).expect(200);
      expect(counts.body.data).toEqual({ count: 0, total: 1, open: 1 });
      const status = await request(app).get('/api/leads/status-counts?mine=true').set(onlineAuth).expect(200);
      expect(status.body.data.counts).toEqual({ Contacted: 1 });
    });
  });
});
