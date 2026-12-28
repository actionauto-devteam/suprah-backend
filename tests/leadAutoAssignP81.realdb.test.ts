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
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import ComposerSendClaim from '../src/models/ComposerSendClaim.model';
import SmsOptOut from '../src/models/SmsOptOut.model';
import UserActivity from '../src/models/UserActivity.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadRoutes from '../src/routes/lead.route';
import communicationRoutes from '../src/routes/communication.routes';
import { encrypt } from '../src/utils/crypto';
import { sendAutomatedSms } from '../src/services/communication.service';
import { claimUnassignedLeadForSender } from '../src/services/leadAutoAssign.service';
import { forgetRepSlots } from '../src/utils/leadRepSlot';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use('/api/crm/communications', communicationRoutes);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message, errors: error.errors }));

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ids = {
  owner: new mongoose.Types.ObjectId(),
  kamdenUser: new mongoose.Types.ObjectId(),
  kamdenCrm: new mongoose.Types.ObjectId(),
  otherRep: new mongoose.Types.ObjectId(),
  loneCrm: new mongoose.Types.ObjectId(),
  onlineUser: new mongoose.Types.ObjectId(),
  onlineCrm: new mongoose.Types.ObjectId(),
  online2User: new mongoose.Types.ObjectId(),
};
const tokens: Record<string, string> = {};
let serial = 0;
const nextPhone = () => `+1801555${String(8000 + (++serial)).slice(-4)}`;
const nextEmail = () => `autoassign${++serial}@example.com`;
const nextRequestId = () => `req-${Date.now()}-${++serial}-abcdef`;
const auth = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const sendText = (body: Record<string, unknown>, who = 'kamden') =>
  request(app).post('/api/crm/communications/messages').set(auth(who)).send(body);
const sendEmail = (leadId: unknown, fields: Record<string, string>, who = 'kamden') => {
  const req = request(app).post(`/api/leads/${leadId}/reply`).set(auth(who));
  for (const [key, value] of Object.entries(fields)) req.field(key, value);
  return req;
};

async function makeLead(contact: { phone?: string; email?: string }, extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: ids.owner, firstName: 'Pat', lastName: 'Lee', phone: contact.phone, email: contact.email,
    source: 'Website Inquiry', channel: 'web', status: 'New', subject: 'Tacoma inquiry', comments: 'Is the Tacoma available?', ...extra,
  });
}

const repsOf = async (leadId: unknown): Promise<any> =>
  Lead.findById(leadId).select('assignedTo assignmentHistory onlineRep onlineRepHistory soldCredit').lean();

const assigneeOf = async (leadId: unknown) => {
  const lead: any = await Lead.findById(leadId).select('assignedTo assignmentHistory assignmentUnseenBy').lean();
  return lead;
};

describe('Real-DB: Phase 81 auto-assign the person who sends the first text or email (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Promise.all([Lead.createIndexes(), LeadIntakeControl.init(), ComposerSendClaim.init(), SmsOptOut.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Auto Assign Dealer', slug: `auto-assign-${orgId}`, status: 'active', metadata: {} } as any);
    await User.collection.insertMany([
      { _id: ids.owner, name: 'Olivia Owner', email: `aa-owner-${orgId}@example.com`, password: 'x', role: 'admin', organizationId: orgId, isActive: true },
      { _id: ids.kamdenUser, name: 'Kamden Rep', email: `aa-kamden-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true },
      { _id: ids.otherRep, name: 'Other Rep', email: `aa-other-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true },
      { _id: ids.onlineUser, name: 'Nora Online', email: `aa-online-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true, personalInfo: { department: 'SalesAndFinance' } },
      { _id: ids.online2User, name: 'Omar Online', email: `aa-online2-${orgId}@example.com`, password: 'x', role: 'employee', organizationId: orgId, isActive: true, personalInfo: { department: 'Online Team' } },
    ] as any[]);
    await CrmUser.collection.insertMany([
      { _id: ids.kamdenCrm, organizationId: orgId, fullName: 'Kamden Rep', username: `aa-${ids.kamdenCrm}`, email: `aa-kamden-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
      { _id: ids.loneCrm, organizationId: orgId, fullName: 'No Main Account', username: `aa-${ids.loneCrm}`, email: `aa-lone-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
      { _id: ids.onlineCrm, organizationId: orgId, fullName: 'Nora Online', username: `aa-${ids.onlineCrm}`, email: `aa-online-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x', department: 'OnlineTeam' },
    ] as any[]);
    await OrgLeadConfig.collection.insertOne({
      organizationId: orgId, connectedBy: ids.owner, gmailAddress: 'sales@autoassign.example.com', accessToken: encrypt('local-test-access'), refreshToken: encrypt('local-test-refresh'),
      expiryDate: Date.now() + 3600000, gmailConnected: true, isActive: true, leadSourceEmail: 'leads@dealerscloud.com',
    } as any);
    tokens.kamden = generateCrmToken(String(ids.kamdenCrm));
    tokens.lone = generateCrmToken(String(ids.loneCrm));
    tokens.online = generateCrmToken(String(ids.onlineCrm));
    forgetRepSlots(ORG);
  });

  beforeEach(() => {
    mockSendSms.mockReset();
    mockSendSms.mockImplementation(async () => ({ id: `tx-${++serial}` }));
    mockMessagesSend.mockReset();
    mockMessagesSend.mockImplementation(async () => ({ data: { id: `gm-${++serial}`, threadId: `th-${serial}` } }));
  });

  it('assigns an unassigned lead to the person who texts the customer, without an unseen badge or notice to themselves', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    const res = await sendText({ toPhone: phone, body: 'Hi Pat, this is Kamden.', leadId: String(lead._id), clientRequestId: nextRequestId() }).expect(201);
    expect(res.body.data.assignment).toMatchObject({ leadId: String(lead._id), assignedTo: String(ids.kamdenUser) });
    const saved = await assigneeOf(lead._id);
    expect(String(saved.assignedTo)).toBe(String(ids.kamdenUser));
    expect(saved.assignmentUnseenBy).toBeNull();
    expect(saved.assignmentHistory).toHaveLength(1);
    expect(String(saved.assignmentHistory[0].to)).toBe(String(ids.kamdenUser));
    const activity: any = await UserActivity.findOne({ 'metadata.leadId': String(lead._id), 'metadata.autoAssigned': true }).lean();
    expect(activity).toMatchObject({ title: 'Lead assigned', metadata: { channel: 'sms', assignedTo: String(ids.kamdenUser) } });
  });

  it('assigns an unassigned lead to the person who emails the customer', async () => {
    const lead = await makeLead({ email: nextEmail() });
    const res = await sendEmail(lead._id, { message: 'Here are the photos.', subject: 'Your Tacoma', clientRequestId: nextRequestId() }).expect(200);
    expect(String(res.body.data.assignedTo)).toBe(String(ids.kamdenUser));
    const saved = await assigneeOf(lead._id);
    expect(String(saved.assignedTo)).toBe(String(ids.kamdenUser));
    const activity: any = await UserActivity.findOne({ 'metadata.leadId': String(lead._id), 'metadata.autoAssigned': true }).lean();
    expect(activity.metadata.channel).toBe('email');
  });

  it('never takes a lead that already has someone assigned, and does not add the sender as a second rep', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone }, { assignedTo: ids.otherRep });
    const res = await sendText({ toPhone: phone, body: 'Covering for my teammate.', leadId: String(lead._id), clientRequestId: nextRequestId() }).expect(201);
    expect(res.body.data.assignment).toBeNull();
    expect(String((await assigneeOf(lead._id)).assignedTo)).toBe(String(ids.otherRep));
    const reps: any = await Lead.findById(lead._id).select('helperReps splitRep').lean();
    expect(reps.helperReps ?? []).toEqual([]);
    expect(reps.splitRep ?? null).toBeNull();
  });

  it('does not assign from a bulk text', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    await sendText({ toPhone: phone, body: 'Weekend sale!', leadId: String(lead._id), clientRequestId: nextRequestId(), bulk: true }).expect(201);
    expect((await assigneeOf(lead._id)).assignedTo).toBeNull();
  });

  it('does not assign when the text was not sent from a lead (no lead picked)', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    await sendText({ toPhone: phone, body: 'Quick question' }).expect(201);
    expect((await assigneeOf(lead._id)).assignedTo).toBeNull();
  });

  it('does not assign cards in Others or closed cards', async () => {
    const phone = nextPhone();
    const others = await makeLead({ phone }, { status: 'Not a Lead' });
    await sendText({ toPhone: phone, body: 'Hello', leadId: String(others._id), clientRequestId: nextRequestId() }).expect(201);
    expect((await assigneeOf(others._id)).assignedTo).toBeNull();
    const closedPhone = nextPhone();
    const closed = await makeLead({ phone: closedPhone }, { status: 'Closed' });
    await sendText({ toPhone: closedPhone, body: 'Hello again', leadId: String(closed._id), clientRequestId: nextRequestId() }).expect(201);
    expect((await assigneeOf(closed._id)).assignedTo).toBeNull();
  });

  it('does not assign closed cards or cards in Others when emailing them', async () => {
    const others = await makeLead({ email: nextEmail() }, { status: 'Not a Lead' });
    await sendEmail(others._id, { message: 'Hello', subject: 'Hi', clientRequestId: nextRequestId() });
    expect((await assigneeOf(others._id)).assignedTo).toBeNull();
    const closed = await makeLead({ email: nextEmail() }, { status: 'Closed' });
    await sendEmail(closed._id, { message: 'Hello again', subject: 'Hi', clientRequestId: nextRequestId() });
    expect((await assigneeOf(closed._id)).assignedTo).toBeNull();
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
  });

  it('does not assign a lead when the text went to a different phone number', async () => {
    const lead = await makeLead({ phone: nextPhone() });
    const res = await sendText({ toPhone: nextPhone(), body: 'Hi', leadId: String(lead._id) }).expect(201);
    expect(res.body.data.assignment).toBeNull();
    expect((await assigneeOf(lead._id)).assignedTo).toBeNull();
  });

  it('does not assign when the text fails to send', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    mockSendSms.mockRejectedValueOnce(Object.assign(new Error('Carrier rejected'), { statusCode: 400 }));
    const res = await sendText({ toPhone: phone, body: 'Hi', leadId: String(lead._id) });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect((await assigneeOf(lead._id)).assignedTo).toBeNull();
  });

  it('skips people who have no main Suprah account, but still sends', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    const res = await sendText({ toPhone: phone, body: 'Hi', leadId: String(lead._id), clientRequestId: nextRequestId() }, 'lone').expect(201);
    expect(res.body.data.assignment).toBeNull();
    expect((await assigneeOf(lead._id)).assignedTo).toBeNull();
  });

  it('never assigns from Anna or system texts', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    await sendAutomatedSms({ orgId: ORG, toPhone: phone, body: 'Sorry we missed your call!', leadId: lead._id } as any);
    expect(mockSendSms).toHaveBeenCalledTimes(1);
    expect((await assigneeOf(lead._id)).assignedTo).toBeNull();
  });

  it('lets only one person win when two send at the same time', async () => {
    const lead = await makeLead({ phone: nextPhone() });
    const [first, second] = await Promise.all([
      claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.kamdenUser }, channel: 'sms' }),
      claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.otherRep }, channel: 'sms' }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const saved = await assigneeOf(lead._id);
    expect(saved.assignmentHistory).toHaveLength(1);
  });

  it('puts an Online Team member who texts first in the online rep spot only', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone });
    const res = await sendText({ toPhone: phone, body: 'Hi Pat, this is Nora.', leadId: String(lead._id), clientRequestId: nextRequestId() }, 'online').expect(201);
    expect(res.body.data.assignment).toEqual({ leadId: String(lead._id), assignedTo: null, assignedAt: null, onlineRep: String(ids.onlineUser) });
    const saved = await repsOf(lead._id);
    expect(saved.assignedTo).toBeNull();
    expect(saved.assignmentHistory).toHaveLength(0);
    expect(String(saved.onlineRep)).toBe(String(ids.onlineUser));
    expect(saved.onlineRepHistory).toHaveLength(1);
    expect(saved.onlineRepHistory[0].via).toBe('first_text');
    expect(String(saved.onlineRepHistory[0].to)).toBe(String(ids.onlineUser));
    expect(String(saved.onlineRepHistory[0].changedBy)).toBe(String(ids.onlineUser));
    expect(saved.onlineRepHistory[0].from ?? null).toBeNull();
    const activity: any = await UserActivity.findOne({ 'metadata.leadId': String(lead._id), 'metadata.autoAssigned': true }).lean();
    expect(activity).toMatchObject({ title: 'Online rep added', metadata: { channel: 'sms', onlineRep: String(ids.onlineUser) } });
    expect(activity.description).toBe('Pat Lee: Nora Online added as online rep after they sent the first text');
  });

  it('puts an Online Team member who emails first in the online rep spot only', async () => {
    const lead = await makeLead({ email: nextEmail() });
    const res = await sendEmail(lead._id, { message: 'Here are the photos.', subject: 'Your Tacoma', clientRequestId: nextRequestId() }, 'online').expect(200);
    expect(res.body.data.assignedTo ?? null).toBeNull();
    expect(String(res.body.data.onlineRep)).toBe(String(ids.onlineUser));
    const saved = await repsOf(lead._id);
    expect(saved.assignedTo).toBeNull();
    expect(String(saved.onlineRep)).toBe(String(ids.onlineUser));
  });

  it('uses the department on the main account when the person has no CRM login', async () => {
    const lead = await makeLead({ phone: nextPhone() });
    const claimed = await claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.online2User }, channel: 'sms', emit: false });
    expect(String(claimed?.onlineRep)).toBe(String(ids.online2User));
    expect(claimed?.assignedTo ?? null).toBeNull();
  });

  it('lets a sales rep fill the empty sales rep spot on a lead that already has an online rep', async () => {
    const phone = nextPhone();
    const lead = await makeLead({ phone }, { onlineRep: ids.onlineUser });
    const res = await sendText({ toPhone: phone, body: 'Hi Pat, I can help with the test drive.', leadId: String(lead._id), clientRequestId: nextRequestId() }).expect(201);
    expect(res.body.data.assignment).toMatchObject({ leadId: String(lead._id), assignedTo: String(ids.kamdenUser), onlineRep: String(ids.onlineUser) });
    const saved = await repsOf(lead._id);
    expect(String(saved.assignedTo)).toBe(String(ids.kamdenUser));
    expect(String(saved.onlineRep)).toBe(String(ids.onlineUser));
    expect(saved.assignmentHistory).toHaveLength(1);
  });

  it('lets an Online Team member fill the empty online rep spot on a lead that has a sales rep, and never replaces anyone', async () => {
    const phone = nextPhone();
    const withSales = await makeLead({ phone }, { assignedTo: ids.otherRep });
    await sendText({ toPhone: phone, body: 'Hi Pat, Nora here.', leadId: String(withSales._id), clientRequestId: nextRequestId() }, 'online').expect(201);
    const filled = await repsOf(withSales._id);
    expect(String(filled.assignedTo)).toBe(String(ids.otherRep));
    expect(String(filled.onlineRep)).toBe(String(ids.onlineUser));
    expect(filled.assignmentHistory ?? []).toHaveLength(0);

    const takenPhone = nextPhone();
    const taken = await makeLead({ phone: takenPhone }, { onlineRep: ids.online2User });
    const res = await sendText({ toPhone: takenPhone, body: 'Hi Pat, Nora here.', leadId: String(taken._id), clientRequestId: nextRequestId() }, 'online').expect(201);
    expect(res.body.data.assignment).toBeNull();
    const kept = await repsOf(taken._id);
    expect(String(kept.onlineRep)).toBe(String(ids.online2User));
    expect(kept.assignedTo).toBeNull();
    expect(kept.onlineRepHistory ?? []).toHaveLength(0);

    const bothPhone = nextPhone();
    const both = await makeLead({ phone: bothPhone }, { assignedTo: ids.otherRep, onlineRep: ids.online2User });
    await sendText({ toPhone: bothPhone, body: 'Covering today.', leadId: String(both._id), clientRequestId: nextRequestId() }).expect(201);
    const untouched = await repsOf(both._id);
    expect(String(untouched.assignedTo)).toBe(String(ids.otherRep));
    expect(String(untouched.onlineRep)).toBe(String(ids.online2User));
  });

  it('never puts the same person in both spots', async () => {
    const legacy = await makeLead({ phone: nextPhone() }, { assignedTo: ids.onlineUser });
    expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: legacy._id, sender: { userId: ids.onlineUser }, channel: 'sms', emit: false })).toBeNull();
    expect((await repsOf(legacy._id)).onlineRep ?? null).toBeNull();
    const split = await makeLead({ phone: nextPhone() }, { assignedTo: ids.otherRep, splitRep: { userId: ids.onlineUser, name: 'Nora Online', markedAt: new Date() } });
    expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: split._id, sender: { userId: ids.onlineUser }, channel: 'sms', emit: false })).toBeNull();
    expect((await repsOf(split._id)).onlineRep ?? null).toBeNull();
    const pickedByHand = await makeLead({ phone: nextPhone() }, { onlineRep: ids.kamdenUser });
    expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: pickedByHand._id, sender: { userId: ids.kamdenUser }, channel: 'sms', emit: false })).toBeNull();
    expect((await repsOf(pickedByHand._id)).assignedTo).toBeNull();
  });

  it('lets only one online rep win when two Online Team members send at the same time', async () => {
    const lead = await makeLead({ phone: nextPhone() });
    const [first, second] = await Promise.all([
      claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.onlineUser }, channel: 'sms', emit: false }),
      claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.online2User }, channel: 'sms', emit: false }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const saved = await repsOf(lead._id);
    expect(saved.onlineRepHistory).toHaveLength(1);
    expect(String(saved.onlineRep)).toBe(String(saved.onlineRepHistory[0].to));
    expect(saved.assignedTo).toBeNull();
  });

  it('never claims sold, closed, combined or Not a Lead cards for either spot', async () => {
    for (const status of ['Sold', 'In Finance', 'Online Financing', 'Closed', 'Not a Lead']) {
      const lead = await makeLead({ phone: nextPhone() }, { status });
      expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.onlineUser }, channel: 'sms', emit: false })).toBeNull();
      expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: lead._id, sender: { userId: ids.kamdenUser }, channel: 'sms', emit: false })).toBeNull();
      const saved = await repsOf(lead._id);
      expect(saved.assignedTo).toBeNull();
      expect(saved.onlineRep ?? null).toBeNull();
    }
    const combined = await makeLead({ phone: nextPhone() }, { combinedInto: { leadId: new mongoose.Types.ObjectId(), at: new Date(), previousStatus: 'New', via: 'combine' } });
    expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: combined._id, sender: { userId: ids.onlineUser }, channel: 'sms', emit: false })).toBeNull();
    expect((await repsOf(combined._id)).onlineRep ?? null).toBeNull();
  });

  it('saves an empty sale credit when a sales rep claims a re-opened lead that was sold before', async () => {
    const soldAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const reopenedAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const history = [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }, { from: 'Sold', to: 'Contacted', changedAt: reopenedAt }];
    const reopened = await makeLead({ phone: nextPhone() }, { status: 'Contacted', statusHistory: history });
    const claimed = await claimUnassignedLeadForSender({ orgId: ORG, leadId: reopened._id, sender: { userId: ids.kamdenUser }, channel: 'sms', emit: false });
    expect(String(claimed?.assignedTo)).toBe(String(ids.kamdenUser));
    const saved = await repsOf(reopened._id);
    expect(saved.soldCredit).toMatchObject({ sellerId: null, partnerId: null });
    expect(saved.soldCredit.savedAt).toBeInstanceOf(Date);

    const keptSeller = new mongoose.Types.ObjectId();
    const withCredit = await makeLead({ phone: nextPhone() }, { status: 'Contacted', statusHistory: history, soldCredit: { sellerId: keptSeller, partnerId: null, savedAt: soldAt } });
    await claimUnassignedLeadForSender({ orgId: ORG, leadId: withCredit._id, sender: { userId: ids.kamdenUser }, channel: 'sms', emit: false });
    expect(String((await repsOf(withCredit._id)).soldCredit.sellerId)).toBe(String(keptSeller));

    const neverSold = await makeLead({ phone: nextPhone() });
    await claimUnassignedLeadForSender({ orgId: ORG, leadId: neverSold._id, sender: { userId: ids.kamdenUser }, channel: 'sms', emit: false });
    expect((await repsOf(neverSold._id)).soldCredit).toBeUndefined();

    const onlineClaim = await makeLead({ phone: nextPhone() }, { status: 'Contacted', statusHistory: history });
    await claimUnassignedLeadForSender({ orgId: ORG, leadId: onlineClaim._id, sender: { userId: ids.onlineUser }, channel: 'sms', emit: false });
    expect((await repsOf(onlineClaim._id)).soldCredit).toBeUndefined();
  });
});
