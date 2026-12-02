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
import { recordRepReply } from '../src/services/leadAutoAssign.service';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use('/api/crm/communications', communicationRoutes);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const people = {
  owner: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Olivia Owner', role: 'admin', crmRole: 'admin' },
  keaton: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Keaton Rep', role: 'employee', crmRole: 'employee' },
  ivan: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Ivan Rep', role: 'employee', crmRole: 'employee' },
  third: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Tess Third', role: 'employee', crmRole: 'employee' },
  manager: { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Mia Manager', role: 'employee', crmRole: 'manager' },
};
type Who = keyof typeof people;
const orgManagerUser = new mongoose.Types.ObjectId();
const tokens: Record<string, string> = {};
let serial = 0;
const nextPhone = () => `+1801555${String(6000 + (++serial)).slice(-4)}`;
const nextEmail = () => `tworeps${++serial}@example.com`;
const nextRequestId = () => `req-${Date.now()}-${++serial}-p85abc`;
const auth = (who: Who) => ({ Authorization: `Bearer ${tokens[who]}` });
const sendText = (lead: any, who: Who) =>
  request(app).post('/api/crm/communications/messages').set(auth(who))
    .send({ toPhone: lead.phone, body: `Hi ${lead.firstName}`, leadId: String(lead._id), clientRequestId: nextRequestId() });
const sendEmail = (lead: any, who: Who) =>
  request(app).post(`/api/leads/${lead._id}/reply`).set(auth(who))
    .field('message', 'Here are the photos.').field('subject', 'Your Tacoma').field('clientRequestId', nextRequestId());

async function makeLead(extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: people.owner.user, firstName: 'Pat', lastName: `Lee${++serial}`, phone: nextPhone(), email: nextEmail(),
    source: 'Website Inquiry', channel: 'web', status: 'Contacted', subject: 'Tacoma inquiry', comments: 'Is the Tacoma available?',
    assignedTo: people.ivan.user, assignedAt: new Date(), ...extra,
  } as any);
}

const repsOf = async (leadId: unknown) => {
  const lead: any = await Lead.findById(leadId).select('assignedTo helperReps').lean();
  return { main: String(lead.assignedTo || ''), helpers: (lead.helperReps || []).map((rep: any) => String(rep.userId)) };
};
const repliedNotices = (leadId: unknown) =>
  Notification.find({ type: 'lead_rep_replied', 'metadata.leadId': String(leadId) }).select('userId title message occurrenceCount').lean();
const OLD_LEAD_TYPES = ['new_lead', 'lead_new_inquiry', 'lead_inquiry_review', 'lead_assigned', 'lead_status_changed'];

describe('Real-DB: Phase 85 two reps on one lead (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Promise.all([Lead.createIndexes(), LeadIntakeControl.init(), ComposerSendClaim.init(), SmsOptOut.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Two Reps Motors', slug: `two-reps-${orgId}`, status: 'active', metadata: {} } as any);
    const email = (who: Who) => `p85-${who}-${orgId}@example.com`;
    await User.collection.insertMany((Object.keys(people) as Who[]).map((who) => ({
      _id: people[who].user, name: people[who].name, email: email(who), password: 'x', role: people[who].role, organizationId: orgId, isActive: true,
    })) as any[]);
    await CrmUser.collection.insertMany((Object.keys(people) as Who[]).map((who) => ({
      _id: people[who].crm, organizationId: orgId, fullName: people[who].name, username: `p85-${people[who].crm}`, email: email(who), role: people[who].crmRole, isActive: true, password: 'x',
    })) as any[]);
    await OrgLeadConfig.collection.insertOne({
      organizationId: orgId, connectedBy: people.owner.user, gmailAddress: 'sales@tworeps.example.com', accessToken: encrypt('local-test-access'), refreshToken: encrypt('local-test-refresh'),
      expiryDate: Date.now() + 3600000, gmailConnected: true, isActive: true, leadSourceEmail: 'leads@dealerscloud.com',
    } as any);
    for (const who of Object.keys(people) as Who[]) tokens[who] = generateCrmToken(String(people[who].crm));
    await User.collection.insertOne({ _id: orgManagerUser, name: 'Owen OrgManager', email: `p85-orgmanager-${orgId}@example.com`, password: 'x', role: 'employee', organizationRole: 'manager', organizationId: orgId, isActive: true } as any);
  });

  beforeEach(() => {
    mockSendSms.mockReset();
    mockSendSms.mockImplementation(async () => ({ id: `tx-${++serial}` }));
    mockMessagesSend.mockReset();
    mockMessagesSend.mockImplementation(async () => ({ data: { id: `gm-${++serial}`, threadId: `th-${serial}` } }));
  });

  it('a rep who texts another rep\'s lead becomes the second rep, and the main rep is told about the reply', async () => {
    const lead = await makeLead();
    const res = await sendText(lead, 'keaton').expect(201);
    expect(res.body.data.assignment).toMatchObject({ assignedTo: String(people.ivan.user), helperReps: [expect.objectContaining({ userId: String(people.keaton.user), name: 'Keaton Rep' })] });
    expect(await repsOf(lead._id)).toEqual({ main: String(people.ivan.user), helpers: [String(people.keaton.user)] });
    const activity: any = await UserActivity.findOne({ 'metadata.leadId': String(lead._id), 'metadata.helperRep': String(people.keaton.user) }).lean();
    expect(activity).toMatchObject({ title: 'Second rep added', metadata: { channel: 'sms', autoAdded: true } });
    const notices = await repliedNotices(lead._id);
    expect(notices.map((n: any) => String(n.userId))).toEqual([String(people.ivan.crm)]);
    expect(notices[0]).toMatchObject({ title: `Keaton Rep replied to Pat ${lead.lastName}`, message: `Keaton Rep sent a text to Pat ${lead.lastName}.` });
  });

  it('each rep\'s reply tells the other rep, and the second rep is only added once', async () => {
    const lead = await makeLead();
    await sendText(lead, 'keaton').expect(201);
    await sendText(lead, 'keaton').expect(201);
    expect((await repsOf(lead._id)).helpers).toEqual([String(people.keaton.user)]);
    await sendText(lead, 'ivan').expect(201);
    const notices = await repliedNotices(lead._id);
    const toIvan = notices.filter((n: any) => String(n.userId) === String(people.ivan.crm));
    expect(toIvan).toHaveLength(1);
    expect(toIvan[0].occurrenceCount).toBe(2);
    const toKeaton = notices.filter((n: any) => String(n.userId) === String(people.keaton.crm));
    expect(toKeaton).toHaveLength(1);
    expect(toKeaton[0]).toMatchObject({ title: `Ivan Rep replied to Pat ${lead.lastName}` });
  });

  it('a third rep is not added (two reps at most), and nobody is told about a reply from someone who is not on the lead', async () => {
    const lead = await makeLead();
    await sendText(lead, 'keaton').expect(201);
    const before = (await repliedNotices(lead._id)).length;
    const res = await sendText(lead, 'third').expect(201);
    expect(res.body.data.assignment).toBeNull();
    expect(await repsOf(lead._id)).toEqual({ main: String(people.ivan.user), helpers: [String(people.keaton.user)] });
    expect(await repliedNotices(lead._id)).toHaveLength(before);
  });

  it('a manager on the main site (no CRM account) is not added either', async () => {
    const lead = await makeLead();
    expect(await recordRepReply({ orgId: ORG, leadId: lead._id, sender: { userId: orgManagerUser }, channel: 'sms' })).toBeNull();
    expect((await repsOf(lead._id)).helpers).toEqual([]);
  });

  it('unassigning a lead clears the second rep, and a helper who claims an unassigned lead is only the main rep', async () => {
    const lead = await makeLead({ helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    await request(app).patch(`/api/leads/${lead._id}/assign`).set(auth('manager')).send({ assignedTo: null }).expect(200);
    expect(await repsOf(lead._id)).toEqual({ main: '', helpers: [] });
    const leftover = await makeLead({ assignedTo: null, helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    await sendText(leftover, 'keaton').expect(201);
    expect(await repsOf(leftover._id)).toEqual({ main: String(people.keaton.user), helpers: [] });
  });

  it('people who muted Leads notifications do not get the replied notice, and a lead with no name uses the phone number', async () => {
    await CrmUser.updateOne({ _id: people.third.crm }, { $set: { 'notificationPreferences.mutedTypes': OLD_LEAD_TYPES } });
    try {
      const muted = await makeLead({ assignedTo: people.third.user });
      await sendText(muted, 'keaton').expect(201);
      expect((await repsOf(muted._id)).helpers).toEqual([String(people.keaton.user)]);
      expect(await repliedNotices(muted._id)).toHaveLength(0);
    } finally {
      await CrmUser.updateOne({ _id: people.third.crm }, { $unset: { 'notificationPreferences.mutedTypes': '' } });
    }
    const nameless = await makeLead({ firstName: 'Unknown', lastName: '', helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    await sendText(nameless, 'ivan').expect(201);
    const [notice]: any[] = await repliedNotices(nameless._id);
    expect(notice.title.startsWith('Ivan Rep replied to ')).toBe(true);
    expect(notice.title).toMatch(/\d{3}/);
    expect(notice.title).not.toContain('A customer');
  });

  it('a manager or admin who replies is not added as the second rep', async () => {
    const lead = await makeLead();
    expect((await sendText(lead, 'manager').expect(201)).body.data.assignment).toBeNull();
    expect((await sendText(lead, 'owner').expect(201)).body.data.assignment).toBeNull();
    expect((await repsOf(lead._id)).helpers).toEqual([]);
    expect(await repliedNotices(lead._id)).toHaveLength(0);
  });

  it('an email reply also adds the second rep', async () => {
    const lead = await makeLead();
    await sendEmail(lead, 'keaton').expect(200);
    expect((await repsOf(lead._id)).helpers).toEqual([String(people.keaton.user)]);
    const notice: any = (await repliedNotices(lead._id))[0];
    expect(notice.message).toBe(`Keaton Rep sent an email to Pat ${lead.lastName}.`);
  });

  it('customer replies and other lead notices go to both reps', async () => {
    const lead = await makeLead({ helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    const audience = await notifyLeadPeople({ organizationId: ORG, leadId: lead._id, ownerIds: [lead.assignedTo], type: 'lead_message', title: 'Customer replied', message: 'Is it still there?', metadata: { leadId: String(lead._id) } });
    expect(audience).toBe('owner');
    const got = await Notification.find({ type: 'lead_message', 'metadata.leadId': String(lead._id) }).select('userId').lean();
    expect(got.map((n: any) => String(n.userId)).sort()).toEqual([String(people.ivan.crm), String(people.keaton.crm)].sort());
  });

  it('My Leads and its counts include leads where you are the second rep', async () => {
    const lead = await makeLead({ helperReps: [{ userId: people.third.user, name: 'Tess Third', addedAt: new Date() }] });
    const listed = await request(app).get(`/api/leads?limit=100&assignedTo=${people.third.user}`).set(auth('third')).expect(200);
    const row = listed.body.data.leads.find((l: any) => String(l._id) === String(lead._id));
    expect(row).toBeTruthy();
    expect(row.helperReps).toEqual([expect.objectContaining({ userId: String(people.third.user), name: 'Tess Third' })]);
    const counted = await request(app).get('/api/leads/assigned-new-count').set(auth('third')).expect(200);
    expect(counted.body.data.total).toBeGreaterThanOrEqual(1);
    const single = await request(app).get(`/api/leads/${lead._id}`).set(auth('third')).expect(200);
    expect(JSON.stringify(single.body)).toContain('Tess Third');
  });

  it('only a manager or admin can remove the second rep', async () => {
    const lead = await makeLead({ helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    const path = `/api/leads/${lead._id}/helper-reps/${people.keaton.user}`;
    const denied = await request(app).delete(path).set(auth('ivan'));
    expect(denied.status).toBe(403);
    expect(denied.body.message).toBe('Only a manager or an admin can remove the second rep.');
    const removed = await request(app).delete(path).set(auth('manager')).expect(200);
    expect(removed.body.data.helperReps).toEqual([]);
    expect((await repsOf(lead._id)).helpers).toEqual([]);
    expect((await request(app).delete(path).set(auth('owner'))).status).toBe(404);
  });

  it('assigning the lead to the second rep makes them the main rep and frees the second spot', async () => {
    const lead = await makeLead({ helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    await request(app).patch(`/api/leads/${lead._id}/assign`).set(auth('manager')).send({ assignedTo: String(people.keaton.user) }).expect(200);
    expect(await repsOf(lead._id)).toEqual({ main: String(people.keaton.user), helpers: [] });
    const other = await makeLead({ helperReps: [{ userId: people.keaton.user, name: 'Keaton Rep', addedAt: new Date() }] });
    await request(app).patch(`/api/leads/${other._id}/assign`).set(auth('manager')).send({ assignedTo: String(people.third.user) }).expect(200);
    expect(await repsOf(other._id)).toEqual({ main: String(people.third.user), helpers: [String(people.keaton.user)] });
  });
});
