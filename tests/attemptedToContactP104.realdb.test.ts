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
  safeBroadcastNotification: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/activity.service', () => ({ __esModule: true, default: { createActivity: jest.fn().mockResolvedValue(undefined) } }));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import Lead from '../src/models/lead.model';
import { getAllLeads, updateLead } from '../src/controllers/lead.controller';
import crmController from '../src/controllers/crm.controller';
import { ATTEMPT_REASON, recordContactAttempt, replyStatusChange } from '../src/services/contactAttempt.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const rep = { _id: new mongoose.Types.ObjectId(), role: 'employee', fullName: 'Rita Rep', isActive: true };
const admin = { _id: new mongoose.Types.ObjectId(), role: 'admin', fullName: 'Ada Admin', isActive: true };
const day = (d: number, h = 18) => new Date(Date.UTC(2026, 10, d, h));

async function call(handler: any, req: Record<string, any>) {
  const res: any = { code: 200 };
  res.status = (code: number) => { res.code = code; return res; };
  let failure: any = null;
  await new Promise<void>((resolve) => {
    res.json = (body: any) => { res.body = body; resolve(); return res; };
    handler({ orgId: ORG, params: {}, query: {}, body: {}, headers: {}, ...req }, res, (err?: any) => { failure = err || null; resolve(); });
  });
  return { code: failure ? failure.statusCode || 500 : res.code, body: res.body };
}

async function addLead(firstName: string, status: string, followUp: Record<string, unknown> = {}) {
  const inserted = await Lead.collection.insertOne({ organizationId: orgId, firstName, lastName: 'Test', phone: '+13852019876', source: 'Manual Entry', channel: 'sms', status, isRead: true, isPending: true, createdAt: day(1), updatedAt: day(1), statusHistory: [], followUp: { lastCustomerActivityAt: day(1), ...followUp } } as any);
  return inserted.insertedId as mongoose.Types.ObjectId;
}

const reload = async (id: mongoose.Types.ObjectId) => (await Lead.findById(id).lean()) as any;
const reply = (id: mongoose.Types.ObjectId) => call(updateLead, { user: rep, params: { id: String(id) }, body: { status: 'Contacted', afterReply: true } });
const setSwitch = (on: boolean) => Organization.collection.updateOne({ _id: orgId }, { $set: { 'metadata.attemptedToContactEnabled': on } });

describe('Real-DB P104: Attempted to Contact switch (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await Organization.collection.deleteMany({ _id: orgId });
    await Lead.collection.deleteMany({ organizationId: orgId });
    await Organization.collection.insertOne({ _id: orgId, name: 'Attempt Motors', slug: `attempt-${orgId}`, status: 'active', metadata: {} } as any);
  });

  afterAll(async () => {
    await Organization.collection.deleteMany({ _id: orgId });
    await Lead.collection.deleteMany({ organizationId: orgId });
  });

  it('is off by default and only an admin can turn it on', async () => {
    expect((await call(crmController.getOrgSettings, { crmUser: rep })).body.data.attemptedToContactEnabled).toBe(false);
    expect((await call(crmController.updateOrgSettings, { crmUser: rep, body: { attemptedToContactEnabled: true } })).code).toBe(403);
    const saved = await call(crmController.updateOrgSettings, { crmUser: admin, body: { attemptedToContactEnabled: true } });
    expect(saved.code).toBe(200);
    expect(saved.body.data.attemptedToContactEnabled).toBe(true);
    expect((await call(crmController.getOrgSettings, { crmUser: rep })).body.data.attemptedToContactEnabled).toBe(true);
    await call(crmController.updateOrgSettings, { crmUser: admin, body: { attemptedToContactEnabled: false } });
    expect((await call(crmController.getOrgSettings, { crmUser: rep })).body.data.attemptedToContactEnabled).toBe(false);
  });

  it('switch off: a reply still sets Contacted like today and records the attempt time', async () => {
    await setSwitch(false);
    const id = await addLead('Olive', 'New');
    expect((await reply(id)).code).toBe(200);
    const lead = await reload(id);
    expect(lead.status).toBe('Contacted');
    expect(lead.followUp.lastRepResponseAt).toBeTruthy();
    expect(lead.followUp.lastAttemptAt).toBeTruthy();
    expect(lead.isPending).toBe(false);
  });

  it('switch on: a reply to a New lead sets Attempted to Contact and keeps the answered times', async () => {
    await setSwitch(true);
    const id = await addLead('Nina', 'New', { awaitingReplySince: day(1) });
    const out = await reply(id);
    expect(out.code).toBe(200);
    const lead = await reload(id);
    expect(lead.status).toBe('Attempted to Contact');
    expect(lead.isPending).toBe(false);
    expect(lead.followUp.lastRepResponseAt).toBeTruthy();
    expect(lead.followUp.lastAttemptAt).toBeTruthy();
    expect(lead.followUp.lastAnsweredAt).toBeTruthy();
    expect(lead.statusHistory).toHaveLength(1);
    expect(lead.statusHistory[0]).toMatchObject({ from: 'New', to: 'Attempted to Contact', reason: ATTEMPT_REASON });
    expect(String(lead.statusHistory[0].changedBy)).toBe(String(rep._id));
  });

  it('switch on: other statuses are no longer forced to Contacted', async () => {
    await setSwitch(true);
    for (const status of ['Appointment Set', 'Contact in Future', 'Contacted']) {
      const id = await addLead(`Keep ${status}`, status);
      expect((await reply(id)).code).toBe(200);
      const lead = await reload(id);
      expect(lead.status).toBe(status);
      expect(lead.statusHistory).toHaveLength(0);
      expect(lead.followUp.lastRepResponseAt).toBeTruthy();
    }
  });

  it('switch on: each new reply on an Attempted lead moves the last attempt time forward', async () => {
    await setSwitch(true);
    const id = await addLead('Avery', 'Attempted to Contact', { lastAttemptAt: day(2), lastRepResponseAt: day(2) });
    await reply(id);
    const lead = await reload(id);
    expect(lead.status).toBe('Attempted to Contact');
    expect(new Date(lead.followUp.lastAttemptAt).getTime()).toBeGreaterThan(day(2).getTime());
  });

  it('switch on: the rep can still change the status by hand, and Sold leads are left alone', async () => {
    await setSwitch(true);
    const id = await addLead('Hank', 'Attempted to Contact');
    expect((await call(updateLead, { user: rep, params: { id: String(id) }, body: { status: 'Contacted' } })).code).toBe(200);
    expect((await reload(id)).status).toBe('Contacted');
    const sold = await addLead('Sol', 'Sold');
    await reply(sold);
    const soldLead = await reload(sold);
    expect(soldLead.status).toBe('Sold');
    expect(soldLead.followUp.lastAttemptAt).toBeUndefined();
  });

  it('a text records the attempt; with the switch on it moves New and Viewed leads only', async () => {
    await setSwitch(false);
    const off = await addLead('Text Off', 'New');
    await recordContactAttempt({ orgId: ORG, leadId: off, userId: rep._id, at: day(10) });
    expect((await reload(off)).status).toBe('New');
    expect(new Date((await reload(off)).followUp.lastAttemptAt).toISOString()).toBe(day(10).toISOString());
    await setSwitch(true);
    const viewed = await addLead('Text Viewed', 'Viewed');
    const contacted = await addLead('Text Contacted', 'Contacted');
    await recordContactAttempt({ orgId: ORG, leadId: viewed, userId: rep._id, at: day(11) });
    await recordContactAttempt({ orgId: ORG, leadId: contacted, userId: rep._id, at: day(11) });
    const v = await reload(viewed);
    expect(v.status).toBe('Attempted to Contact');
    expect(v.statusHistory[0]).toMatchObject({ from: 'Viewed', to: 'Attempted to Contact', reason: ATTEMPT_REASON });
    expect((await reload(contacted)).status).toBe('Contacted');
    await recordContactAttempt({ orgId: ORG, leadId: viewed, userId: rep._id, at: day(9) });
    expect(new Date((await reload(viewed)).followUp.lastAttemptAt).toISOString()).toBe(day(11).toISOString());
    await recordContactAttempt({ orgId: String(new mongoose.Types.ObjectId()), leadId: off, userId: rep._id, at: day(20) });
    expect(new Date((await reload(off)).followUp.lastAttemptAt).toISOString()).toBe(day(10).toISOString());
  });

  it('email replies use the same rule (switch off = Contacted, switch on = Attempted to Contact)', () => {
    const at = day(12);
    expect(replyStatusChange('New', rep._id, at, false)).toMatchObject({ status: 'Contacted', set: { status: 'Contacted' }, history: { from: 'New', to: 'Contacted' } });
    expect(replyStatusChange('Contacted', rep._id, at, false)).toMatchObject({ status: 'Contacted', history: null });
    expect(replyStatusChange('Sold', rep._id, at, false)).toEqual({ status: 'Sold', set: {}, history: null });
    expect(replyStatusChange('New', rep._id, at, true)).toMatchObject({ status: 'Attempted to Contact', history: { from: 'New', to: 'Attempted to Contact', reason: ATTEMPT_REASON } });
    expect(replyStatusChange('Appointment Set', rep._id, at, true)).toEqual({ status: 'Appointment Set', set: {}, history: null });
  });

  it('sorts by last attempt, oldest first, with never-tried leads at the end', async () => {
    await Lead.collection.deleteMany({ organizationId: orgId });
    await addLead('Sort Recent', 'Attempted to Contact', { lastAttemptAt: day(20) });
    await addLead('Sort Never', 'New');
    await addLead('Sort Oldest', 'Attempted to Contact', { lastAttemptAt: day(3) });
    await addLead('Sort Before', 'Contacted', { lastRepResponseAt: day(5) });
    const out = await call(getAllLeads, { query: { sortBy: 'last_attempt', limit: '50' } });
    expect(out.code).toBe(200);
    expect((out.body.data.leads as any[]).map((lead) => lead.firstName)).toEqual(['Sort Oldest', 'Sort Before', 'Sort Recent', 'Sort Never']);
    const page2 = await call(getAllLeads, { query: { sortBy: 'last_attempt', limit: '2', page: '2' } });
    expect((page2.body.data.leads as any[]).map((lead) => lead.firstName)).toEqual(['Sort Recent', 'Sort Never']);
  });
});
