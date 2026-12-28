const mockMessagesSend = jest.fn();
const mockSendSms = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    gmail: jest.fn(() => ({ users: { threads: { get: jest.fn().mockResolvedValue({ data: { messages: [] } }) }, messages: { get: jest.fn(), list: jest.fn(), send: mockMessagesSend, modify: jest.fn() } } })),
    auth: { OAuth2: jest.fn().mockImplementation(() => ({ setCredentials: jest.fn(), on: jest.fn(), generateAuthUrl: jest.fn(), getToken: jest.fn() })) },
    calendar: jest.fn(() => ({})),
    oauth2: jest.fn(() => ({})),
    drive: jest.fn(() => ({})),
    people: jest.fn(() => ({})),
  },
}));
jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: (...args: unknown[]) => mockSendSms(...args),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import OrgLeadConfig from '../src/models/OrgLeadConfig.model';
import Lead from '../src/models/lead.model';
import Notification from '../src/models/Notification.model';
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import ComposerSendClaim from '../src/models/ComposerSendClaim.model';
import SmsOptOut from '../src/models/SmsOptOut.model';
import UserActivity from '../src/models/UserActivity.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadRoutes from '../src/routes/lead.route';
import communicationRoutes from '../src/routes/communication.routes';
import { encrypt } from '../src/utils/crypto';
import { notifyLeadPeople } from '../src/services/leadNoticeRouting.service';
import { leadSoldCreditShares, soldCreditShares } from '../src/utils/soldCredit';
import { clearSplitAfterOwnerChange, splitEntryForOwnerChange } from '../src/services/leadSplit.service';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use('/api/crm/communications', communicationRoutes);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const orgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const people = {
  owner: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Olivia Owner', role: 'admin', crmRole: 'admin' },
  keaton: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Keaton Rep', role: 'employee', crmRole: 'employee' },
  ivan: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Ivan Rep', role: 'employee', crmRole: 'employee' },
  third: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Tess Third', role: 'employee', crmRole: 'employee' },
  manager: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Mia Manager', role: 'employee', crmRole: 'manager' },
};
type Who = keyof typeof people;
const inactiveUser = new mongoose.Types.ObjectId();
const strangerUser = new mongoose.Types.ObjectId();
const tokens: Record<string, string> = {};
let serial = 0;
const nextPhone = () => `+1801556${String(6000 + (++serial)).slice(-4)}`;
const nextEmail = () => `splitdeal${++serial}@example.com`;
const nextRequestId = () => `req-${Date.now()}-${++serial}-p85split`;
const auth = (who: Who) => ({ Authorization: `Bearer ${tokens[who]}` });
const sendText = (lead: any, who: Who) =>
  request(app).post('/api/crm/communications/messages').set(auth(who))
    .send({ toPhone: lead.phone, body: `Hi ${lead.firstName}`, leadId: String(lead._id), clientRequestId: nextRequestId() });
const sendEmail = (lead: any, who: Who) =>
  request(app).post(`/api/leads/${lead._id}/reply`).set(auth(who))
    .field('message', 'Here are the photos.').field('subject', 'Your Tacoma').field('clientRequestId', nextRequestId());
const split = (lead: any, who: Who, userId: unknown) =>
  request(app).patch(`/api/leads/${lead._id}/split`).set(auth(who)).send({ userId });
const assign = (lead: any, who: Who, assignedTo: unknown) =>
  request(app).patch(`/api/leads/${lead._id}/assign`).set(auth(who)).send({ assignedTo });

async function makeLead(extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: people.owner.user, firstName: 'Pat', lastName: `Lee${++serial}`, phone: nextPhone(), email: nextEmail(),
    source: 'Website Inquiry', channel: 'web', status: 'Contacted', subject: 'Tacoma inquiry', comments: 'Is the Tacoma available?',
    assignedTo: people.ivan.user, assignedAt: new Date(), ...extra,
  } as any);
}

const saved = async (leadId: unknown): Promise<any> =>
  Lead.findById(leadId).select('assignedTo status helperReps splitRep splitHistory').lean();
const creditOf = async (leadId: unknown): Promise<any> =>
  ((await Lead.findById(leadId).select('soldCredit').lean()) as any)?.soldCredit;
const splitNotices = (leadId: unknown) =>
  Notification.find({ type: 'lead_split_deal', 'metadata.leadId': String(leadId) }).select('userId title message').lean();
const noticeUsers = async (leadId: unknown) => (await splitNotices(leadId)).map((n: any) => String(n.userId)).sort();
const oldHelper = (who: Who) => ({ helperReps: [{ userId: people[who].user, name: people[who].name, addedAt: new Date() }] });

describe('Real-DB: Phase 85 Part 2 split deals (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Promise.all([Lead.createIndexes(), LeadIntakeControl.init(), ComposerSendClaim.init(), SmsOptOut.init()]);
    await Organization.collection.insertMany([
      { _id: orgId, name: 'Split Deal Motors', slug: `split-deal-${orgId}`, status: 'active', metadata: {} },
      { _id: otherOrgId, name: 'Other Motors', slug: `other-${otherOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    const email = (who: Who) => `p85s-${who}-${orgId}@example.com`;
    await User.collection.insertMany([
      ...(Object.keys(people) as Who[]).map((who) => ({
        _id: people[who].user, name: people[who].name, email: email(who), password: 'x', role: people[who].role, organizationId: orgId, isActive: true,
      })),
      { _id: inactiveUser, name: 'Gone Rep', email: `p85s-gone-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: false },
      { _id: strangerUser, name: 'Other Rep', email: `p85s-other-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: otherOrgId, isActive: true },
    ] as any[]);
    await CrmUser.collection.insertMany((Object.keys(people) as Who[]).map((who) => ({
      _id: people[who].crm, organizationId: orgId, fullName: people[who].name, username: `p85s-${people[who].crm}`, email: email(who), role: people[who].crmRole, isActive: true, password: 'x',
    })) as any[]);
    await OrgLeadConfig.collection.insertOne({
      organizationId: orgId, connectedBy: people.owner.user, gmailAddress: 'sales@splitdeal.example.com', accessToken: encrypt('local-test-access'), refreshToken: encrypt('local-test-refresh'),
      expiryDate: Date.now() + 3600000, gmailConnected: true, isActive: true, leadSourceEmail: 'leads@dealerscloud.com',
    } as any);
    for (const who of Object.keys(people) as Who[]) tokens[who] = generateCrmToken(String(people[who].crm));
  });

  beforeEach(() => {
    mockSendSms.mockReset();
    mockSendSms.mockImplementation(async () => ({ id: `tx-${++serial}` }));
    mockMessagesSend.mockReset();
    mockMessagesSend.mockImplementation(async () => ({ data: { id: `gm-${++serial}`, threadId: `th-${serial}` } }));
  });

  describe('one owner per lead: replies no longer add a second rep', () => {
    it('a text from another rep leaves the owner alone, adds nobody and tells nobody', async () => {
      const lead = await makeLead();
      const res = await sendText(lead, 'keaton').expect(201);
      expect(res.body.data.assignment).toBeNull();
      const after = await saved(lead._id);
      expect(String(after.assignedTo)).toBe(String(people.ivan.user));
      expect(after.splitRep ?? null).toBeNull();
      expect(after.helperReps ?? []).toEqual([]);
      expect(await Notification.countDocuments({ type: 'lead_rep_replied', 'metadata.leadId': String(lead._id) })).toBe(0);
      expect(await UserActivity.countDocuments({ 'metadata.leadId': String(lead._id), title: 'Second rep added' })).toBe(0);
    });

    it('an email from another rep does the same', async () => {
      const lead = await makeLead();
      await sendEmail(lead, 'keaton').expect(200);
      const after = await saved(lead._id);
      expect(String(after.assignedTo)).toBe(String(people.ivan.user));
      expect(after.splitRep ?? null).toBeNull();
      expect(after.helperReps ?? []).toEqual([]);
    });

    it('the first person to text an unassigned lead still becomes its owner', async () => {
      const lead = await makeLead({ assignedTo: null, assignedAt: null });
      const res = await sendText(lead, 'keaton').expect(201);
      expect(res.body.data.assignment).toMatchObject({ assignedTo: String(people.keaton.user) });
      expect(String((await saved(lead._id)).assignedTo)).toBe(String(people.keaton.user));
    });

    it('a second rep added automatically before this change is ignored everywhere', async () => {
      const lead = await makeLead({ ...oldHelper('third'), followUp: { awaitingReplySince: new Date() } });
      const listed = await request(app).get(`/api/leads?limit=100&assignedTo=${people.third.user}`).set(auth('third')).expect(200);
      expect(listed.body.data.leads.some((l: any) => String(l._id) === String(lead._id))).toBe(false);
      const counted = await request(app).get('/api/leads/assigned-new-count').set(auth('third')).expect(200);
      expect(counted.body.data.total).toBe(0);
      const needs = await request(app).get('/api/leads/needs-reply-count').set(auth('third')).expect(200);
      expect(needs.body.data.count).toBe(0);
      await notifyLeadPeople({ organizationId: ORG, leadId: lead._id, ownerIds: [lead.assignedTo], type: 'lead_message', title: 'Customer replied', message: 'Still there?', metadata: { leadId: String(lead._id) } });
      const got = await Notification.find({ type: 'lead_message', 'metadata.leadId': String(lead._id) }).select('userId').lean();
      expect(got.map((n: any) => String(n.userId))).toEqual([String(people.ivan.crm)]);
      await assign(lead, 'manager', String(people.keaton.user)).expect(200);
      await assign(lead, 'manager', null).expect(200);
      const after = await saved(lead._id);
      expect((after.helperReps || []).map((rep: any) => String(rep.userId))).toEqual([String(people.third.user)]);
      expect(after.splitRep ?? null).toBeNull();
    });
  });

  describe('marking a split deal', () => {
    it('the main rep can split the deal; the partner is told, the owner is not told about their own change', async () => {
      const lead = await makeLead();
      const res = await split(lead, 'ivan', String(people.keaton.user)).expect(200);
      expect(res.body.data.splitRep).toMatchObject({ userId: String(people.keaton.user), name: 'Keaton Rep' });
      const after = await saved(lead._id);
      expect(String(after.splitRep.userId)).toBe(String(people.keaton.user));
      expect(after.splitRep.markedBy).toMatchObject({ name: 'Ivan Rep' });
      expect(after.splitHistory).toHaveLength(1);
      expect(after.splitHistory[0]).toMatchObject({ from: null, to: people.keaton.user, toName: 'Keaton Rep', changedByName: 'Ivan Rep' });
      expect(await UserActivity.countDocuments({ 'metadata.leadId': String(lead._id), title: 'Split deal marked' })).toBe(1);
      const notices = await splitNotices(lead._id);
      expect(notices.map((n: any) => String(n.userId))).toEqual([String(people.keaton.crm)]);
      expect(notices[0]).toMatchObject({ title: 'Split deal with you', message: `Ivan Rep split Pat ${lead.lastName} with you. You and Ivan Rep each get half a sale.` });
    });

    it('a manager can split the deal, and both reps are told', async () => {
      const lead = await makeLead();
      await split(lead, 'manager', String(people.keaton.user)).expect(200);
      expect(await noticeUsers(lead._id)).toEqual([String(people.ivan.crm), String(people.keaton.crm)].sort());
      const ownerNotice: any = (await splitNotices(lead._id)).find((n: any) => String(n.userId) === String(people.ivan.crm));
      expect(ownerNotice).toMatchObject({ title: `Split deal on Pat ${lead.lastName}`, message: `Mia Manager split Pat ${lead.lastName} between you and Keaton Rep. You each get half a sale.` });
    });

    it('another rep cannot split someone else\'s deal', async () => {
      const lead = await makeLead();
      const denied = await split(lead, 'third', String(people.keaton.user));
      expect(denied.status).toBe(403);
      expect(denied.body.message).toBe("Only the lead's main rep, a manager or an admin can split this deal.");
      expect((await saved(lead._id)).splitRep ?? null).toBeNull();
    });

    it('on a sold lead only a manager or an admin can change the split', async () => {
      for (const status of ['Sold', 'In Finance', 'Online Financing']) {
        const lead = await makeLead({ status });
        const denied = await split(lead, 'ivan', String(people.keaton.user));
        expect(denied.status).toBe(403);
        expect(denied.body.message).toBe('This lead is sold, so only a manager or an admin can change the split.');
        await split(lead, 'manager', String(people.keaton.user)).expect(200);
        await split(lead, 'owner', null).expect(200);
      }
    });

    it('checks the lead and the partner before saving', async () => {
      const unowned = await makeLead({ assignedTo: null, assignedAt: null });
      expect((await split(unowned, 'manager', String(people.keaton.user))).body).toMatchObject({ message: 'Assign the lead to its main rep first, then split it.' });
      const lead = await makeLead();
      const self = await split(lead, 'manager', String(people.ivan.user));
      expect(self.status).toBe(400);
      expect(self.body.message).toBe('Pick a different rep. The main rep already gets the other half.');
      expect((await split(lead, 'manager', String(inactiveUser))).status).toBe(400);
      expect((await split(lead, 'manager', String(strangerUser))).status).toBe(400);
      expect((await split(lead, 'manager', 'not-an-id')).status).toBe(400);
      expect((await split(lead, 'manager', 42)).status).toBe(400);
      const combined = await makeLead({ combinedInto: { leadId: lead._id, at: new Date(), previousStatus: 'Contacted' } });
      const combinedRes = await split(combined, 'manager', String(people.keaton.user));
      expect(combinedRes.status).toBe(409);
      expect(combinedRes.body.message).toBe('This card was combined into another lead. Split the main lead instead.');
      const notLead = await makeLead({ status: 'Not a Lead' });
      expect((await split(notLead, 'manager', String(people.keaton.user))).status).toBe(400);
      expect((await saved(lead._id)).splitRep ?? null).toBeNull();
    });

    it('the online rep cannot be the split partner', async () => {
      const lead = await makeLead({ onlineRep: people.keaton.user });
      const res = await split(lead, 'manager', String(people.keaton.user));
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('That person is the online rep on this lead. Pick a different rep.');
      expect((await saved(lead._id)).splitRep ?? null).toBeNull();
      await split(lead, 'manager', String(people.third.user)).expect(200);
      expect(String((await saved(lead._id)).splitRep.userId)).toBe(String(people.third.user));
    });

    it('a split change on a sold lead saves the old credit first, then moves the half to the new partner', async () => {
      const soldAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const history = [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }];
      const legacy = await makeLead({ status: 'Sold', statusHistory: history, splitRep: { userId: people.keaton.user, name: people.keaton.name, markedAt: soldAt } });
      expect(await creditOf(legacy._id)).toBeUndefined();
      await split(legacy, 'manager', String(people.third.user)).expect(200);
      expect(await creditOf(legacy._id)).toMatchObject({ sellerId: people.ivan.user, partnerId: people.third.user });
      await split(legacy, 'manager', null).expect(200);
      expect(await creditOf(legacy._id)).toMatchObject({ sellerId: people.ivan.user, partnerId: null });

      const handedOff = await makeLead({ status: 'In Finance', statusHistory: history, soldCredit: { sellerId: people.owner.user, partnerId: null, savedAt: soldAt } });
      await split(handedOff, 'manager', String(people.keaton.user)).expect(200);
      const handedCredit = await creditOf(handedOff._id);
      expect(handedCredit).toMatchObject({ sellerId: people.owner.user, partnerId: people.keaton.user });
      expect(handedCredit.savedAt.getTime()).toBe(soldAt.getTime());

      const reopened = await makeLead({ status: 'Contacted', statusHistory: [...history, { from: 'Sold', to: 'Contacted', changedAt: new Date() }], splitRep: { userId: people.keaton.user, name: people.keaton.name, markedAt: soldAt } });
      await split(reopened, 'ivan', String(people.third.user)).expect(200);
      expect(await creditOf(reopened._id)).toMatchObject({ sellerId: people.ivan.user, partnerId: people.keaton.user });
      expect(String((await saved(reopened._id)).splitRep.userId)).toBe(String(people.third.user));

      const neverSold = await makeLead();
      await split(neverSold, 'ivan', String(people.keaton.user)).expect(200);
      expect(await creditOf(neverSold._id)).toBeUndefined();
    });

    it('a split on a sold lead with no saved seller gives the current sales rep the other half', async () => {
      const soldAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const lead = await makeLead({ status: 'Sold', statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }], soldCredit: { sellerId: null, partnerId: null, savedAt: soldAt } });
      await split(lead, 'manager', String(people.keaton.user)).expect(200);
      const credit = await creditOf(lead._id);
      expect(credit).toMatchObject({ sellerId: people.ivan.user, partnerId: people.keaton.user });
      expect(credit.savedAt.getTime()).toBe(soldAt.getTime());
      expect(leadSoldCreditShares({ status: 'Sold', soldCredit: credit })).toEqual([
        { userId: String(people.ivan.user), credit: 0.5 },
        { userId: String(people.keaton.user), credit: 0.5 },
      ]);
      await split(lead, 'manager', null).expect(200);
      expect(await creditOf(lead._id)).toMatchObject({ sellerId: people.ivan.user, partnerId: null });

      const keptSeller = await makeLead({ status: 'Sold', statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }], soldCredit: { sellerId: people.owner.user, partnerId: null, savedAt: soldAt } });
      await split(keptSeller, 'manager', String(people.keaton.user)).expect(200);
      expect(await creditOf(keptSeller._id)).toMatchObject({ sellerId: people.owner.user, partnerId: people.keaton.user });
    });

    it('on a sold lead handed to someone else, the seller cannot be the partner and the seller is the one told about the split', async () => {
      const soldAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const history = [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }];
      const lead = await makeLead({ status: 'Sold', statusHistory: history, soldCredit: { sellerId: people.owner.user, partnerId: null, savedAt: soldAt } });
      const denied = await split(lead, 'manager', String(people.owner.user));
      expect(denied.status).toBe(400);
      expect(denied.body.message).toBe('Pick a different rep. The person who sold this lead already gets the other half.');
      expect((await saved(lead._id)).splitRep ?? null).toBeNull();
      expect(await creditOf(lead._id)).toMatchObject({ sellerId: people.owner.user, partnerId: null });

      await split(lead, 'manager', String(people.keaton.user)).expect(200);
      expect(await creditOf(lead._id)).toMatchObject({ sellerId: people.owner.user, partnerId: people.keaton.user });
      expect(await noticeUsers(lead._id)).toEqual([String(people.owner.crm), String(people.keaton.crm)].sort());
      const notices = await splitNotices(lead._id);
      const partnerNotice: any = notices.find((n: any) => String(n.userId) === String(people.keaton.crm));
      expect(partnerNotice).toMatchObject({ title: 'Split deal with you', message: `Mia Manager split Pat ${lead.lastName} with you. You and Olivia Owner each get half a sale.` });
      const sellerNotice: any = notices.find((n: any) => String(n.userId) === String(people.owner.crm));
      expect(sellerNotice).toMatchObject({ title: `Split deal on Pat ${lead.lastName}`, message: `Mia Manager split Pat ${lead.lastName} between you and Keaton Rep. You each get half a sale.` });

      const reopened = await makeLead({ status: 'Contacted', statusHistory: [...history, { from: 'Sold', to: 'Contacted', changedAt: new Date() }], soldCredit: { sellerId: people.owner.user, partnerId: null, savedAt: soldAt } });
      await split(reopened, 'ivan', String(people.owner.user)).expect(200);
      expect(String((await saved(reopened._id)).splitRep.userId)).toBe(String(people.owner.user));
    });

    it('saving the same partner again changes nothing, and removing a split that is not there changes nothing', async () => {
      const lead = await makeLead();
      await split(lead, 'ivan', String(people.keaton.user)).expect(200);
      const again = await split(lead, 'ivan', String(people.keaton.user)).expect(200);
      expect(again.body.message).toBe('No change');
      expect((await saved(lead._id)).splitHistory).toHaveLength(1);
      const other = await makeLead();
      const nothing = await split(other, 'ivan', null).expect(200);
      expect(nothing.body.message).toBe('No change');
      expect((await saved(other._id)).splitHistory ?? []).toHaveLength(0);
    });

    it('changing and removing the partner keeps a history and tells the old partner', async () => {
      const lead = await makeLead();
      await split(lead, 'manager', String(people.keaton.user)).expect(200);
      await split(lead, 'manager', String(people.third.user)).expect(200);
      let after = await saved(lead._id);
      expect(String(after.splitRep.userId)).toBe(String(people.third.user));
      expect(after.splitHistory[1]).toMatchObject({ from: people.keaton.user, fromName: 'Keaton Rep', to: people.third.user, toName: 'Tess Third' });
      const keatonNotices = (await splitNotices(lead._id)).filter((n: any) => String(n.userId) === String(people.keaton.crm));
      expect(keatonNotices.map((n: any) => n.title)).toEqual(['Split deal with you', 'Split deal changed']);
      await split(lead, 'manager', null).expect(200);
      after = await saved(lead._id);
      expect(after.splitRep ?? null).toBeNull();
      expect(after.splitHistory[2]).toMatchObject({ from: people.third.user, to: null });
      const tessNotices = (await splitNotices(lead._id)).filter((n: any) => String(n.userId) === String(people.third.crm));
      expect(tessNotices.map((n: any) => n.title)).toEqual(['Split deal with you', 'Split deal removed']);
      expect(await UserActivity.countDocuments({ 'metadata.leadId': String(lead._id), title: { $in: ['Split deal marked', 'Split deal changed', 'Split deal removed'] } })).toBe(3);
    });
  });

  describe('owner changes', () => {
    it('assigning the lead to the partner or unassigning it clears the split; assigning to someone else keeps it', async () => {
      const toPartner = await makeLead();
      await split(toPartner, 'manager', String(people.keaton.user)).expect(200);
      const moved = await assign(toPartner, 'manager', String(people.keaton.user)).expect(200);
      expect(moved.body.data.splitRep ?? null).toBeNull();
      let after = await saved(toPartner._id);
      expect(String(after.assignedTo)).toBe(String(people.keaton.user));
      expect(after.splitRep ?? null).toBeNull();
      expect(after.splitHistory[after.splitHistory.length - 1]).toMatchObject({ from: people.keaton.user, to: null, reason: 'reassigned' });

      const toThird = await makeLead();
      await split(toThird, 'manager', String(people.keaton.user)).expect(200);
      await assign(toThird, 'manager', String(people.third.user)).expect(200);
      after = await saved(toThird._id);
      expect(String(after.splitRep.userId)).toBe(String(people.keaton.user));

      const unassigned = await makeLead();
      await split(unassigned, 'manager', String(people.keaton.user)).expect(200);
      await assign(unassigned, 'manager', null).expect(200);
      after = await saved(unassigned._id);
      expect(after.splitRep ?? null).toBeNull();
      expect(after.splitHistory[after.splitHistory.length - 1]).toMatchObject({ reason: 'unassigned' });
    });

    it('clears the split after an owner change only when it still names the new owner, or when nobody owns the lead', async () => {
      const lead = await makeLead({ splitRep: { userId: people.third.user, name: 'Tess Third', markedAt: new Date() } });
      await Lead.updateOne({ _id: lead._id }, { $set: { assignedTo: people.keaton.user } });
      expect(await clearSplitAfterOwnerChange(ORG, lead._id, String(people.keaton.user), { name: 'Mia Manager' })).toBeNull();
      expect(String((await saved(lead._id)).splitRep.userId)).toBe(String(people.third.user));
      await Lead.updateOne({ _id: lead._id }, { $set: { 'splitRep.userId': people.keaton.user, 'splitRep.name': 'Keaton Rep' } });
      expect(await clearSplitAfterOwnerChange(ORG, lead._id, String(people.keaton.user), { name: 'Mia Manager' })).toMatchObject({ from: people.keaton.user, reason: 'reassigned' });
      let after = await saved(lead._id);
      expect(after.splitRep ?? null).toBeNull();
      expect(after.splitHistory[after.splitHistory.length - 1]).toMatchObject({ from: people.keaton.user, fromName: 'Keaton Rep', to: null, reason: 'reassigned', changedByName: 'Mia Manager' });

      const owned = await makeLead({ splitRep: { userId: people.third.user, name: 'Tess Third', markedAt: new Date() } });
      expect(await clearSplitAfterOwnerChange(ORG, owned._id, null, {})).toBeNull();
      expect(String((await saved(owned._id)).splitRep.userId)).toBe(String(people.third.user));
      await Lead.updateOne({ _id: owned._id }, { $unset: { assignedTo: '' } });
      expect(await clearSplitAfterOwnerChange(ORG, owned._id, null, {})).toMatchObject({ from: people.third.user, reason: 'unassigned' });
      after = await saved(owned._id);
      expect(after.splitRep ?? null).toBeNull();
      expect(after.splitHistory).toHaveLength(1);
    });

    it('only a manager or an admin can change the rep on a sold lead', async () => {
      const lead = await makeLead({ status: 'In Finance' });
      const denied = await assign(lead, 'ivan', String(people.third.user));
      expect(denied.status).toBe(403);
      expect(denied.body.message).toBe('This lead is sold, so only a manager or an admin can change its rep.');
      expect(String((await saved(lead._id)).assignedTo)).toBe(String(people.ivan.user));
      await assign(lead, 'manager', String(people.third.user)).expect(200);
      const open = await makeLead();
      await assign(open, 'ivan', String(people.third.user)).expect(200);
    });
  });

  describe('the partner acts as a second owner', () => {
    it('the partner sees the lead in My Leads and its counts, and gets customer replies', async () => {
      const lead = await makeLead({ followUp: { awaitingReplySince: new Date() } });
      const before = await request(app).get('/api/leads/assigned-new-count').set(auth('third')).expect(200);
      await split(lead, 'ivan', String(people.third.user)).expect(200);
      const listed = await request(app).get(`/api/leads?limit=100&assignedTo=${people.third.user}`).set(auth('third')).expect(200);
      const row = listed.body.data.leads.find((l: any) => String(l._id) === String(lead._id));
      expect(row?.splitRep).toMatchObject({ userId: String(people.third.user), name: 'Tess Third' });
      const counted = await request(app).get('/api/leads/assigned-new-count').set(auth('third')).expect(200);
      expect(counted.body.data.total).toBe(before.body.data.total + 1);
      const needs = await request(app).get('/api/leads/needs-reply-count').set(auth('third')).expect(200);
      expect(needs.body.data.count).toBeGreaterThanOrEqual(1);
      const single = await request(app).get(`/api/leads/${lead._id}`).set(auth('third')).expect(200);
      expect(JSON.stringify(single.body)).toContain('Tess Third');
      await notifyLeadPeople({ organizationId: ORG, leadId: lead._id, ownerIds: [lead.assignedTo], type: 'lead_message', title: 'Customer replied', message: 'Is it still there?', metadata: { leadId: String(lead._id) } });
      const got = await Notification.find({ type: 'lead_message', 'metadata.leadId': String(lead._id) }).select('userId').lean();
      expect(got.map((n: any) => String(n.userId)).sort()).toEqual([String(people.ivan.crm), String(people.third.crm)].sort());
    });

    it('the lead activity shows the split changes', async () => {
      const lead = await makeLead();
      await split(lead, 'manager', String(people.keaton.user)).expect(200);
      await split(lead, 'manager', String(people.third.user)).expect(200);
      await assign(lead, 'manager', null).expect(200);
      const res = await request(app).get(`/api/crm/communications/leads/${lead._id}/timeline?limit=50`).set(auth('manager')).expect(200);
      const titles = (res.body.data.items || []).map((item: any) => item.title);
      expect(titles).toEqual(expect.arrayContaining(['Split deal with Keaton Rep', 'Split deal changed to Tess Third', 'Split deal removed']));
      const removed = (res.body.data.items || []).find((item: any) => item.title === 'Split deal removed');
      expect(removed.body).toBe('Before: Tess Third. Cleared when the lead was unassigned');
    });
  });

  describe('replying to a sold lead keeps it sold', () => {
    it('an email reply to an In Finance or Online Financing lead keeps the status', async () => {
      for (const status of ['In Finance', 'Online Financing']) {
        const lead = await makeLead({ status });
        await sendEmail(lead, 'ivan').expect(200);
        const after: any = await Lead.findById(lead._id).select('status statusHistory isRead').lean();
        expect(after.status).toBe(status);
        expect((after.statusHistory || []).some((entry: any) => entry.to === 'Contacted')).toBe(false);
        expect(after.isRead).toBe(true);
      }
    });

    it('a bulk email reply to an In Finance lead keeps the status, and an open lead still moves to Contacted', async () => {
      const sold = await makeLead({ status: 'In Finance' });
      const open = await makeLead({ status: 'New' });
      await request(app).post('/api/leads/bulk-reply').set(auth('ivan'))
        .send({ leadIds: [String(sold._id), String(open._id)], message: 'Thanks for your interest.' }).expect(200);
      expect((await saved(sold._id)).status).toBe('In Finance');
      expect((await saved(open._id)).status).toBe('Contacted');
    });

    it('texting or emailing an unowned sold lead does not make the sender its owner', async () => {
      const texted = await makeLead({ status: 'In Finance', assignedTo: null, assignedAt: null });
      await sendText(texted, 'keaton').expect(201);
      expect((await saved(texted._id)).assignedTo ?? null).toBeNull();
      const emailed = await makeLead({ status: 'Online Financing', assignedTo: null, assignedAt: null });
      await sendEmail(emailed, 'keaton').expect(200);
      const after = await saved(emailed._id);
      expect(after.assignedTo ?? null).toBeNull();
      expect(after.status).toBe('Online Financing');
    });

    it('the status change the website sends after a reply keeps a sold lead sold, and a manager can still move it by hand', async () => {
      const lead = await makeLead({ status: 'Sold' });
      const kept = await request(app).patch(`/api/leads/${lead._id}`).set(auth('ivan')).send({ status: 'Contacted', afterReply: true }).expect(200);
      expect(kept.body.status).toBe('Sold');
      const after: any = await Lead.findById(lead._id).select('status statusHistory').lean();
      expect(after.status).toBe('Sold');
      expect((after.statusHistory || []).some((entry: any) => entry.to === 'Contacted')).toBe(false);
      const open = await makeLead({ status: 'New' });
      await request(app).patch(`/api/leads/${open._id}`).set(auth('ivan')).send({ status: 'Contacted', afterReply: true }).expect(200);
      expect((await saved(open._id)).status).toBe('Contacted');
      await request(app).patch(`/api/leads/${lead._id}`).set(auth('manager')).send({ status: 'Contacted' }).expect(200);
      expect((await saved(lead._id)).status).toBe('Contacted');
    });

    it('an email reply to an open lead still moves it to Contacted', async () => {
      const lead = await makeLead({ status: 'New' });
      await sendEmail(lead, 'ivan').expect(200);
      expect((await saved(lead._id)).status).toBe('Contacted');
    });
  });

  describe('credit helpers', () => {
    it('gives 1 to the owner, or 0.5 each on a split', () => {
      const owner = new mongoose.Types.ObjectId();
      const partner = new mongoose.Types.ObjectId();
      expect(soldCreditShares(null)).toEqual([]);
      expect(soldCreditShares(owner)).toEqual([{ userId: String(owner), credit: 1 }]);
      expect(soldCreditShares(owner, { userId: owner })).toEqual([{ userId: String(owner), credit: 1 }]);
      expect(soldCreditShares(owner, { userId: 'bad' })).toEqual([{ userId: String(owner), credit: 1 }]);
      expect(soldCreditShares(owner, { userId: partner })).toEqual([{ userId: String(owner), credit: 0.5 }, { userId: String(partner), credit: 0.5 }]);
    });

    it('clears the split only when the new owner is the partner or nobody', () => {
      const partner = new mongoose.Types.ObjectId();
      const lead = { splitRep: { userId: partner, name: 'Keaton Rep' } };
      expect(splitEntryForOwnerChange({}, null, {})).toBeNull();
      expect(splitEntryForOwnerChange(lead, String(new mongoose.Types.ObjectId()), {})).toBeNull();
      expect(splitEntryForOwnerChange(lead, String(partner), { name: 'Automation' })).toMatchObject({ from: partner, fromName: 'Keaton Rep', to: null, reason: 'reassigned', changedByName: 'Automation' });
      expect(splitEntryForOwnerChange(lead, null, {})).toMatchObject({ reason: 'unassigned' });
    });
  });
});
