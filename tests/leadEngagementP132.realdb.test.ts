const mockSms = jest.fn();
const mockCreate = jest.fn();
const mockSendMail = jest.fn();
const mockMessagesSend = jest.fn();

jest.mock('openai', () => jest.fn().mockImplementation(() => ({ chat: { completions: { create: mockCreate } } })));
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
jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: () => ({ sendMail: mockSendMail }) },
  createTransport: () => ({ sendMail: mockSendMail }),
}));
jest.mock('../src/services/telnyx.service', () => {
  const actual = jest.requireActual('../src/services/telnyx.service');
  const quiet = () => jest.fn().mockResolvedValue(undefined);
  return {
    ...actual,
    COMPANY_NUMBER: '+18015550960',
    sendSms: (...args: unknown[]) => mockSms(...args),
    findAccountPhoneNumber: quiet(),
    findVoiceApplication: quiet(),
    transferToAgent: quiet(),
    answerCall: quiet(),
    gatherIvr: quiet(),
    speakIvr: quiet(),
    playHoldMusic: quiet(),
    stopPlayback: quiet(),
    speak: quiet(),
    hangupCall: quiet(),
    recordingCommand: quiet(),
    recordingDisclosure: quiet(),
    deleteRecordingTranscription: quiet(),
    findRecordings: quiet(),
    deleteProviderRecording: quiet(),
    playMissedAndHangup: quiet(),
    createTelephonyCredential: quiet(),
    deleteTelephonyCredential: quiet(),
    createRtcLoginToken: quiet(),
  };
});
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
jest.mock('../src/services/cache.service', () => {
  const stub = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(undefined),
    delMany: jest.fn().mockResolvedValue(undefined),
    invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue(false),
    disconnect: jest.fn().mockResolvedValue(undefined),
  };
  return { __esModule: true, cacheService: stub, default: stub };
});

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Customer from '../src/models/Customer.model';
import LeadInquiry from '../src/models/LeadInquiry.model';
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import IntakeClaim from '../src/models/IntakeClaim.model';
import OrgLeadConfig from '../src/models/OrgLeadConfig.model';
import { CallLog, CommunicationMessage } from '../src/models/communication.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadRoutes from '../src/routes/lead.route';
import webchatRoutes from '../src/routes/webchat.route';
import crmWebchatRoutes from '../src/routes/crmWebchat.routes';
import {
  getOrCreateConversation,
  handleCallHangup,
  handleCallInitiated,
  handleInboundSms,
  handleSmsStatus,
  logClientCall,
  sendSmsFromUser,
} from '../src/services/communication.service';
import { closeOutboundCall } from '../src/services/callLifecycle.service';
import { combineLeadsManually } from '../src/services/leadDuplicateCombine.service';
import { encrypt } from '../src/utils/crypto';
import { appendInquiryToLead } from '../src/services/leadIntake.service';
import { clearLeadIntakeModeCache } from '../src/services/leadIntakeControl.service';
import { listCustomerRecords } from '../src/services/customerRecords.service';
import { notifyCustomerEmailReply } from '../src/services/orgGmail.service';
import { touchLeadEngagement } from '../src/utils/leadActivity';
import { CUSTOMER_IDENTITY_INDEXES } from '../src/constants/customerIdentityIndexes';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use('/api/webchat', webchatRoutes);
app.use('/api/crm/webchat', crmWebchatRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const COMPANY = '+18015550960';
const offOrgId = new mongoose.Types.ObjectId();
const onOrgId = new mongoose.Types.ObjectId();
const listOrgId = new mongoose.Types.ObjectId();
const OFF = String(offOrgId);
const ON = String(onOrgId);
const LIST = String(listOrgId);
const SLUG = `p132-engage-${offOrgId}`;
const owner = { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Olive Owner' };
const rep = { user: new mongoose.Types.ObjectId(), crm: new mongoose.Types.ObjectId(), name: 'Reese Rep' };
const onOwner = new mongoose.Types.ObjectId();
const savedOrg = process.env.COMM_ORG_ID;
const savedAi = process.env.AI_AGENT_ENABLED;
let token = '';
let serial = 0;

const nextPhone = () => `+1801556${String(2000 + (++serial)).slice(-4)}`;
const at = (iso: string) => new Date(iso);
const staff = () => ({ userId: String(owner.user), name: owner.name });
const auth = () => ({ Authorization: `Bearer ${token}` });
const engagedAt = async (leadId: unknown): Promise<Date | null> => {
  const lead: any = await Lead.findById(leadId).select('followUp updatedAt').lean();
  return lead?.followUp?.lastEngagementAt ? new Date(lead.followUp.lastEngagementAt) : null;
};

async function makeLead(organizationId: mongoose.Types.ObjectId, more: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId,
    createdBy: organizationId === onOrgId ? onOwner : owner.user,
    firstName: 'Pat',
    lastName: `Engage${++serial}`,
    phone: nextPhone(),
    source: 'Website Inquiry',
    channel: 'web',
    status: 'New',
    ...more,
  } as any);
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  let value = await read();
  while (!done(value) && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

function expectWithin(value: Date | null, from: Date, to: Date) {
  expect(value).toBeInstanceOf(Date);
  expect(value!.getTime()).toBeGreaterThanOrEqual(from.getTime());
  expect(value!.getTime()).toBeLessThanOrEqual(to.getTime());
}

describe('Real-DB: Phase 132 Last Engagement on leads (local MongoDB only)', () => {
  beforeAll(async () => {
    const mainDb = mongoose.connection.db?.databaseName || '';
    const leadsDb = Lead.db.db?.databaseName || '';
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mainDb) || !/_test$/.test(leadsDb)) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${mainDb} (leads: ${leadsDb})`);
    }
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('External network is blocked in this test'));
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    process.env.COMM_ORG_ID = OFF;
    process.env.AI_AGENT_ENABLED = 'true';
    await Promise.all([
      Lead.createIndexes(),
      Customer.init(),
      LeadInquiry.init(),
      LeadIntakeControl.init(),
      LeadIntakeAudit.init(),
      IntakeClaim.init(),
      CallLog.init(),
    ]);
    for (const index of CUSTOMER_IDENTITY_INDEXES) {
      if (index.collection === 'leads') continue;
      await mongoose.connection.db!.collection(index.collection).createIndex(index.key, {
        name: index.name,
        ...(index.unique ? { unique: true } : {}),
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}),
      });
    }
    const aiOff = { aiAgentName: 'Anna', aiAgentModes: { sms: 'off', email: 'off', webchat: 'off' } };
    await Organization.collection.insertMany([
      { _id: offOrgId, name: 'Engage Motors', slug: SLUG, status: 'active', metadata: aiOff },
      { _id: onOrgId, name: 'Intake Motors', slug: `p132-intake-${onOrgId}`, status: 'active', metadata: aiOff },
      { _id: listOrgId, name: 'List Motors', slug: `p132-list-${listOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    await User.collection.insertMany([
      { _id: owner.user, name: owner.name, email: `p132-owner-${offOrgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: offOrgId, isActive: true },
      { _id: rep.user, name: rep.name, email: `p132-rep-${offOrgId}@example.com`, password: 'x', role: 'employee', organizationId: offOrgId, isActive: true },
      { _id: onOwner, name: 'Ivy Intake', email: `p132-intake-${onOrgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: onOrgId, isActive: true },
    ] as any[]);
    await CrmUser.collection.insertMany([
      { _id: owner.crm, organizationId: offOrgId, fullName: owner.name, username: `p132-owner-${owner.crm}`, email: `p132-owner-${offOrgId}@example.com`, role: 'admin', isActive: true, password: 'x' },
      { _id: rep.crm, organizationId: offOrgId, fullName: rep.name, username: `p132-rep-${rep.crm}`, email: `p132-rep-${offOrgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
    ] as any[]);
    await OrgLeadConfig.collection.insertOne({
      organizationId: offOrgId, connectedBy: owner.user, gmailAddress: `sales-${offOrgId}@example.com`, accessToken: encrypt('local-test-access'), refreshToken: encrypt('local-test-refresh'),
      expiryDate: Date.now() + 3600000, gmailConnected: true, isActive: true, leadSourceEmail: 'leads@dealerscloud.com',
    } as any);
    await LeadIntakeControl.collection.insertOne({ organizationId: onOrgId, mode: 'active', reason: 'test', version: 1, createdAt: new Date(), updatedAt: new Date() } as any);
    clearLeadIntakeModeCache(ON);
    clearLeadIntakeModeCache(OFF);
    token = generateCrmToken(String(owner.crm));
  });

  beforeEach(() => {
    mockSms.mockReset().mockImplementation(async () => ({ id: `out-${new mongoose.Types.ObjectId()}` }));
    mockMessagesSend.mockReset().mockImplementation(async () => ({ data: { id: `gm-${++serial}`, threadId: `th-${serial}` } }));
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (savedOrg === undefined) delete process.env.COMM_ORG_ID;
    else process.env.COMM_ORG_ID = savedOrg;
    if (savedAi === undefined) delete process.env.AI_AGENT_ENABLED;
    else process.env.AI_AGENT_ENABLED = savedAi;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const leadsDb = Lead.db.db;
    if (mongoose.connection.host === '127.0.0.1' && /_test$/.test(mongoose.connection.name)) {
      if (leadsDb && /_test$/.test(leadsDb.databaseName) && leadsDb.databaseName !== mongoose.connection.name) await leadsDb.dropDatabase();
      await mongoose.connection.db!.dropDatabase();
    }
  });

  it('starts empty, keeps the newest time, ignores bad ids and never moves updatedAt', async () => {
    const lead = await makeLead(offOrgId);
    expect(((await Lead.findById(lead._id).lean()) as any).followUp.lastEngagementAt).toBeNull();
    const frozen = at('2026-12-01T15:00:00.000Z');
    await Lead.collection.updateOne({ _id: lead._id }, { $set: { updatedAt: frozen } });

    await touchLeadEngagement(lead._id, at('2026-12-10T18:00:00.000Z'));
    expect(await engagedAt(lead._id)).toEqual(at('2026-12-10T18:00:00.000Z'));
    await touchLeadEngagement(String(lead._id), at('2026-12-09T18:00:00.000Z'));
    expect(await engagedAt(lead._id)).toEqual(at('2026-12-10T18:00:00.000Z'));
    await touchLeadEngagement({ _id: lead._id }, '2026-12-11T18:00:00.000Z');
    expect(await engagedAt(lead._id)).toEqual(at('2026-12-11T18:00:00.000Z'));

    await expect(touchLeadEngagement('not-a-lead-id')).resolves.toBeUndefined();
    await expect(touchLeadEngagement(null)).resolves.toBeUndefined();
    await expect(touchLeadEngagement(undefined)).resolves.toBeUndefined();
    await expect(touchLeadEngagement({})).resolves.toBeUndefined();
    await expect(touchLeadEngagement(new mongoose.Types.ObjectId())).resolves.toBeUndefined();

    const after: any = await Lead.findById(lead._id).lean();
    expect(new Date(after.followUp.lastEngagementAt)).toEqual(at('2026-12-11T18:00:00.000Z'));
    expect(new Date(after.updatedAt)).toEqual(frozen);
  });

  it('a text from the customer stamps the lead when lead intake is off', async () => {
    const lead = await makeLead(offOrgId);
    const before = new Date();
    await handleInboundSms({ from: lead.phone, to: COMPANY, text: 'Is the Tacoma still there?', id: `sms-${new mongoose.Types.ObjectId()}` }, OFF);
    const stamped = await engagedAt(lead._id);
    expectWithin(stamped, before, new Date());
    const message: any = await CommunicationMessage.findOne({ from: lead.phone, direction: 'inbound' }).lean();
    expect(String(message.leadId)).toBe(String(lead._id));
  });

  it('a text from the customer stamps the open lead when lead intake is on', async () => {
    const lead = await makeLead(onOrgId, { channel: 'sms', status: 'Contacted' });
    const before = new Date();
    await handleInboundSms({ from: lead.phone, to: COMPANY, text: 'Can I come by today?', id: `sms-${new mongoose.Types.ObjectId()}` }, ON);
    const stamped = await waitFor(() => engagedAt(lead._id), (value) => value !== null);
    expectWithin(stamped, before, new Date());
    const message: any = await CommunicationMessage.findOne({ from: lead.phone, direction: 'inbound' }).lean();
    expect(String(message.leadId)).toBe(String(lead._id));
  });

  it('a text from the customer stamps the lead already linked to the conversation when the phone lookup skips it', async () => {
    const lead = await makeLead(offOrgId);
    await Lead.collection.updateOne({ _id: lead._id }, { $set: { 'customerLink.status': 'conflict' } });
    await getOrCreateConversation({ orgId: OFF, phone: lead.phone!, leadId: lead._id });
    await handleInboundSms({ from: lead.phone, to: COMPANY, text: 'Did the Tacoma sell?', id: `sms-${new mongoose.Types.ObjectId()}` }, OFF);
    const message: any = await CommunicationMessage.findOne({ from: lead.phone, direction: 'inbound' }).lean();
    expect(String(message.leadId)).toBe(String(lead._id));
    expect(await engagedAt(lead._id)).toEqual(new Date(message.createdAt));
  });

  it('a text we sent stamps the send time, and a text that failed stamps nothing', async () => {
    const sentLead = await makeLead(offOrgId);
    const sent = await sendSmsFromUser({ orgId: OFF, user: staff(), toPhone: sentLead.phone!, body: 'Hi Pat, it is still here.', leadId: sentLead._id, destinationPolicy: 'manual' });
    expect(sent.message.status).toBe('sent');
    expect(await engagedAt(sentLead._id)).toEqual(new Date(sent.message.sentAt!));

    const failedLead = await makeLead(offOrgId);
    mockSms.mockReset().mockRejectedValue(new Error('carrier rejected the number'));
    await expect(sendSmsFromUser({ orgId: OFF, user: staff(), toPhone: failedLead.phone!, body: 'Hi Pat', leadId: failedLead._id, destinationPolicy: 'manual' }))
      .rejects.toMatchObject({ statusCode: 502 });
    const failed: any = await CommunicationMessage.findOne({ leadId: failedLead._id, direction: 'outbound' }).lean();
    expect(failed.status).toBe('failed');
    expect(await engagedAt(failedLead._id)).toBeNull();
  });

  it('a text with an unsure send result is stamped only when the phone company confirms it', async () => {
    const confirmedLead = await makeLead(offOrgId);
    const failedLead = await makeLead(offOrgId);
    const sentAt = at('2026-12-15T17:30:00.000Z');
    const unsure = (lead: any, providerMessageId: string) => CommunicationMessage.create({
      orgId: OFF,
      conversationId: new mongoose.Types.ObjectId(),
      leadId: lead._id,
      direction: 'outbound',
      body: 'Following up on the Tacoma',
      from: COMPANY,
      to: lead.phone,
      status: 'pending_reconciliation',
      providerMessageId,
      sentAt,
      sentBy: { userId: 'ai-agent', name: 'Anna' },
    });
    await unsure(confirmedLead, `p132-unsure-ok-${serial}`);
    await unsure(failedLead, `p132-unsure-bad-${serial}`);
    expect(await engagedAt(confirmedLead._id)).toBeNull();

    await handleSmsStatus({ id: `p132-unsure-bad-${serial}`, to: [{ status: 'delivery_failed' }] });
    expect(await engagedAt(failedLead._id)).toBeNull();

    await handleSmsStatus({ id: `p132-unsure-ok-${serial}`, to: [{ status: 'delivered' }] });
    expect(await engagedAt(confirmedLead._id)).toEqual(sentAt);
  });

  it('a call we place stamps the lead only once it was answered or rang out, never when it did not go out', async () => {
    const place = async (lead: any) => {
      const clientCallId = `p132-out-${++serial}`;
      const call: any = await logClientCall({ orgId: OFF, user: staff(), clientCallId, event: 'start', toPhone: lead.phone, leadId: lead._id });
      expect(String(call.leadId)).toBe(String(lead._id));
      return { call, clientCallId };
    };
    const report = (clientCallId: string, event: 'answered' | 'end' | 'failed', more: Record<string, unknown> = {}) =>
      logClientCall({ orgId: OFF, user: staff(), clientCallId, event, ...more });
    const outcomeOf = async (call: any) => ((await CallLog.findById(call._id).lean()) as any)?.outcome;

    const ringing = await makeLead(offOrgId);
    await place(ringing);
    expect(await engagedAt(ringing._id)).toBeNull();

    const talked = await makeLead(offOrgId);
    const talk = await place(talked);
    await report(talk.clientCallId, 'end', { talkMs: 45000 });
    expect(await outcomeOf(talk.call)).toBe('answered');
    expect(await engagedAt(talked._id)).toEqual(new Date(talk.call.startedAt));

    const pickedUp = await makeLead(offOrgId);
    const answered = await place(pickedUp);
    await report(answered.clientCallId, 'answered');
    expect(await engagedAt(pickedUp._id)).toBeNull();
    await report(answered.clientCallId, 'end');
    expect(await outcomeOf(answered.call)).toBe('answered');
    expect(await engagedAt(pickedUp._id)).toEqual(new Date(answered.call.startedAt));

    const notStarted = await makeLead(offOrgId);
    const failed = await place(notStarted);
    await report(failed.clientCallId, 'failed', { hangupCause: 'call-not-started' });
    expect(((await CallLog.findById(failed.call._id).lean()) as any).status).toBe('failed');
    expect(await engagedAt(notStarted._id)).toBeNull();

    const canceled = await makeLead(offOrgId);
    const beforeDial = await place(canceled);
    await report(beforeDial.clientCallId, 'end', { hangupCause: 'ended-before-dial', localHangup: true });
    expect(await outcomeOf(beforeDial.call)).toBe('rep-ended');
    expect(await engagedAt(canceled._id)).toBeNull();

    const unanswered = await makeLead(offOrgId);
    const rang = await place(unanswered);
    await report(rang.clientCallId, 'end', { hangupCause: 'normal_clearing' });
    expect(await outcomeOf(rang.call)).toBe('not-connected');
    expect(await engagedAt(unanswered._id)).toBeNull();
    await closeOutboundCall(rang.call._id, { source: 'webhook', cause: 'timeout' });
    expect(await outcomeOf(rang.call)).toBe('no-answer');
    expect(await engagedAt(unanswered._id)).toEqual(new Date(rang.call.startedAt));
  });

  it('a customer call nobody answers stamps the lead', async () => {
    const inLead = await makeLead(offOrgId);
    const callControlId = `p132-cc-${new mongoose.Types.ObjectId()}`;
    const callSessionId = `p132-cs-${new mongoose.Types.ObjectId()}`;
    const before = new Date();
    await handleCallInitiated({ direction: 'incoming', call_control_id: callControlId, call_session_id: callSessionId, from: inLead.phone, to: COMPANY });
    const ringing: any = await waitFor(() => CallLog.findOne({ providerCallControlId: callControlId }).lean(), (doc: any) => Boolean(doc));
    expect(String(ringing.leadId)).toBe(String(inLead._id));
    const stamped = await waitFor(() => engagedAt(inLead._id), (value) => value !== null);
    expectWithin(stamped, before, new Date());

    await handleCallHangup({ call_control_id: callControlId, call_session_id: callSessionId, hangup_cause: 'originator_cancel' });
    const closed: any = await waitFor(() => CallLog.findOne({ providerCallControlId: callControlId }).lean(), (doc: any) => doc?.status !== 'ringing');
    expect(closed.status).not.toBe('ringing');
  });

  it('website chat: the automatic reply, a visitor message and a staff reply all stamp the lead', async () => {
    const start = await request(app).post('/api/webchat/public/sessions').send({ orgKey: SLUG, name: 'Wendy Visitor', phone: nextPhone(), message: 'Do you have the Tacoma?' });
    expect(start.status).toBe(201);
    const sessionId = String(start.body.data.sessionId);
    const chatToken = String(start.body.data.token);
    const lead: any = await Lead.findOne({ organizationId: offOrgId, firstName: 'Wendy' }).lean();
    expect(lead).toBeTruthy();
    const acked = await waitFor(() => engagedAt(lead._id), (value) => value !== null);
    expect(acked).toBeInstanceOf(Date);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const visitorAt = new Date();
    const visitor = await request(app).post(`/api/webchat/public/sessions/${sessionId}/messages`).send({ token: chatToken, message: 'Is it still for sale?' });
    expect(visitor.status).toBe(201);
    const afterVisitor = await engagedAt(lead._id);
    expect(afterVisitor).toBeInstanceOf(Date);
    expect(afterVisitor!.getTime()).toBeGreaterThanOrEqual(visitorAt.getTime());

    const replyAt = new Date();
    const reply = await request(app).post(`/api/crm/webchat/leads/${lead._id}/messages`).set(auth()).send({ body: 'Yes, it is here today.' });
    expect(reply.status).toBe(201);
    const afterReply = await engagedAt(lead._id);
    expect(afterReply!.getTime()).toBeGreaterThanOrEqual(replyAt.getTime());
  });

  it('a customer email reply stamps the lead; automated mail and intake-handled mail do not', async () => {
    const thread = `p132-thread-${serial}`;
    const lead = await makeLead(offOrgId, { email: `p132-mail-${offOrgId}@example.com`, channel: 'email', threadId: thread });
    const fromCustomer = (internalDate: number, extra: Array<{ name: string; value: string }> = []) => ({
      id: `gm-${new mongoose.Types.ObjectId()}`,
      threadId: thread,
      internalDate: String(internalDate),
      snippet: 'Thanks, see you soon',
      payload: { headers: [{ name: 'From', value: `Pat Engage <p132-mail-${offOrgId}@example.com>` }, ...extra] },
    });

    const autoAt = at('2026-12-14T16:00:00.000Z').getTime();
    expect(await notifyCustomerEmailReply(OFF, fromCustomer(autoAt, [{ name: 'Auto-Submitted', value: 'auto-replied' }]))).toBe(true);
    expect(await notifyCustomerEmailReply(OFF, fromCustomer(autoAt + 1000), null, true)).toBe(true);
    expect(await engagedAt(lead._id)).toBeNull();

    const replyAt = at('2026-12-14T17:00:00.000Z').getTime();
    expect(await notifyCustomerEmailReply(OFF, fromCustomer(replyAt))).toBe(true);
    expect(await engagedAt(lead._id)).toEqual(new Date(replyAt));
  });

  it('a new inquiry added to an open lead stamps it; a staff-started inquiry does not', async () => {
    const lead = await makeLead(onOrgId);
    const receivedAt = at('2026-12-16T20:00:00.000Z');
    const inquiry = (kind: string, when: Date) => ({ _id: new mongoose.Types.ObjectId(), organizationId: ON, kind, receivedAt: when, comments: 'Is it still available?' } as any);

    const appended: any = await appendInquiryToLead(ON, String(lead._id), inquiry('website_inquiry', receivedAt), { fillAddress: false });
    expect(appended.inquiryCount).toBe(2);
    expect(await engagedAt(lead._id)).toEqual(receivedAt);
    await appendInquiryToLead(ON, String(lead._id), inquiry('provider_inquiry', at('2026-12-16T08:00:00.000Z')), { fillAddress: false });
    expect(await engagedAt(lead._id)).toEqual(receivedAt);

    const manualLead = await makeLead(onOrgId);
    await appendInquiryToLead(ON, String(manualLead._id), inquiry('manual', receivedAt), { fillAddress: false });
    const manual: any = await Lead.findById(manualLead._id).lean();
    expect(new Date(manual.followUp.lastCustomerActivityAt)).toEqual(receivedAt);
    expect(manual.followUp.lastEngagementAt).toBeNull();
  });

  it('notes, status changes and assignment never stamp Last Engagement', async () => {
    const lead = await makeLead(offOrgId);
    const note = await request(app).post(`/api/leads/${lead._id}/notes`).set(auth()).send({ note: 'Called the bank about the loan.' });
    expect(note.status).toBeLessThan(300);
    const status = await request(app).patch(`/api/leads/${lead._id}`).set(auth()).send({ status: 'Contacted' });
    expect(status.status).toBe(200);
    const assigned = await request(app).patch(`/api/leads/${lead._id}/assign`).set(auth()).send({ assignedTo: String(rep.user) });
    expect(assigned.status).toBe(200);

    const saved: any = await Lead.findById(lead._id).lean();
    expect(saved.status).toBe('Contacted');
    expect(String(saved.assignedTo)).toBe(String(rep.user));
    expect(saved.notes.length).toBe(1);
    expect(saved.followUp.lastActivityAt).toBeTruthy();
    expect(saved.followUp.lastEngagementAt).toBeNull();
  });

  it('an email we send to the customer stamps the lead', async () => {
    const lead = await makeLead(offOrgId, { email: `p132-reply-${++serial}@example.com` });
    const before = new Date();
    const res = await request(app).post(`/api/leads/${lead._id}/reply`).set(auth())
      .field('message', 'Hi Pat, the Tacoma is still here.')
      .field('subject', 'Your Tacoma');
    expect(res.status).toBe(200);
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expectWithin(await engagedAt(lead._id), before, new Date());
  });

  it('closing a lead, combining leads and splitting a deal never stamp Last Engagement', async () => {
    const closing = await makeLead(offOrgId, { email: `p132-close-${++serial}@example.com` });
    const closed = await request(app).patch(`/api/leads/${closing._id}`).set(auth()).send({ status: 'Closed', reason: 'Bought somewhere else' });
    expect(closed.status).toBe(200);
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    const closedLead: any = await Lead.findById(closing._id).lean();
    expect(closedLead.status).toBe('Closed');
    expect(closedLead.followUp.lastEngagementAt).toBeNull();

    const phone = nextPhone();
    const keep = await makeLead(offOrgId, { phone });
    const merge = await makeLead(offOrgId, { phone });
    const combined = await combineLeadsManually({
      organizationId: OFF,
      keepLeadId: String(keep._id),
      mergeLeadId: String(merge._id),
      actor: { userId: String(owner.user), name: owner.name },
    });
    expect(combined.combinedLeadIds).toEqual([String(merge._id)]);
    expect(await engagedAt(keep._id)).toBeNull();
    expect(await engagedAt(merge._id)).toBeNull();

    const shared = await makeLead(offOrgId, { assignedTo: rep.user });
    const split = await request(app).patch(`/api/leads/${shared._id}/split`).set(auth()).send({ userId: String(owner.user) });
    expect(split.status).toBe(200);
    const splitLead: any = await Lead.findById(shared._id).lean();
    expect(String(splitLead.splitRep?.userId)).toBe(String(owner.user));
    expect(splitLead.followUp.lastEngagementAt).toBeNull();
  });

  it('Leads view rows carry the online rep, and its sales rep and online rep filters work together', async () => {
    const salesPerson = new mongoose.Types.ObjectId();
    const onlinePerson = new mongoose.Types.ObjectId();
    const both = await makeLead(offOrgId, { assignedTo: salesPerson, onlineRep: onlinePerson });
    const salesOnly = await makeLead(offOrgId, { assignedTo: salesPerson });
    const onlineOnly = await makeLead(offOrgId, { onlineRep: onlinePerson });
    const view = async (query: Record<string, string>) => {
      const res = await request(app).get('/api/leads').set(auth())
        .query({ limit: '25', page: '1', sortBy: 'latest_activity', statusGroup: 'open', ...query });
      expect(res.status).toBe(200);
      expect(res.body.data.total).toBe(res.body.data.leads.length);
      return res.body.data.leads as any[];
    };
    const idsOf = (rows: any[]) => rows.map((row) => String(row._id)).sort();
    const expected = (...leads: any[]) => leads.map((lead) => String(lead._id)).sort();

    const bothRows = await view({ salesRep: String(salesPerson), onlineRep: String(onlinePerson) });
    expect(idsOf(bothRows)).toEqual(expected(both));
    expect(bothRows[0].onlineRep).toBe(String(onlinePerson));
    expect(String(bothRows[0].assignedTo)).toBe(String(salesPerson));
    expect(idsOf(await view({ salesRep: String(salesPerson) }))).toEqual(expected(both, salesOnly));
    expect(idsOf(await view({ onlineRep: String(onlinePerson) }))).toEqual(expected(both, onlineOnly));
    expect(idsOf(await view({ salesRep: 'unassigned', onlineRep: String(onlinePerson) }))).toEqual(expected(onlineOnly));
    expect(idsOf(await view({ salesRep: String(salesPerson), onlineRep: 'unassigned' }))).toEqual(expected(salesOnly));
    expect(idsOf(await view({ salesRep: String(salesPerson), onlineRep: 'assigned', sortBy: 'newest' }))).toEqual(expected(both));
  });

  it('customer list rows show the newest Last Engagement, falling back to the last customer activity', async () => {
    const customer = (firstName: string, createdAt: Date) => ({
      _id: new mongoose.Types.ObjectId(),
      organizationId: LIST,
      createdBy: owner.user,
      firstName,
      lastName: 'List',
      source: 'manual',
      isActive: true,
      createdAt,
      updatedAt: createdAt,
    });
    const both = customer('Both', at('2026-12-01T10:00:00.000Z'));
    const engagedOnly = customer('Engaged', at('2026-12-02T10:00:00.000Z'));
    const nothing = customer('Nothing', at('2026-12-03T10:00:00.000Z'));
    await Customer.collection.insertMany([both, engagedOnly, nothing] as any[]);
    const lead = (customerId: unknown, followUp: Record<string, unknown> | undefined, link = 'linked') => ({
      organizationId: listOrgId,
      createdBy: owner.user,
      firstName: 'Row',
      lastName: `Lead${++serial}`,
      status: 'New',
      source: 'Website Inquiry',
      channel: 'web',
      customerId,
      customerLink: { status: link },
      ...(followUp ? { followUp } : {}),
      createdAt: at('2026-11-01T10:00:00.000Z'),
      updatedAt: at('2026-11-01T10:00:00.000Z'),
    });
    await Lead.collection.insertMany([
      lead(both._id, { lastEngagementAt: at('2026-12-05T10:00:00.000Z'), lastCustomerActivityAt: at('2026-12-01T10:00:00.000Z') }),
      lead(both._id, { lastEngagementAt: null, lastCustomerActivityAt: at('2026-12-07T10:00:00.000Z') }),
      lead(both._id, { lastEngagementAt: at('2026-12-20T10:00:00.000Z') }, 'pending'),
      lead(engagedOnly._id, { lastEngagementAt: at('2026-12-06T10:00:00.000Z'), lastCustomerActivityAt: at('2026-12-08T10:00:00.000Z') }),
      lead(nothing._id, undefined),
    ] as any[]);

    const result = JSON.parse(JSON.stringify(await listCustomerRecords(LIST, { sort: 'newest', limit: 50 })));
    const row = (id: unknown) => result.customers.find((entry: any) => entry.id === String(id));
    expect(row(both._id).lastEngagementAt).toBe('2026-12-07T10:00:00.000Z');
    expect(row(engagedOnly._id).lastEngagementAt).toBe('2026-12-06T10:00:00.000Z');
    expect(row(nothing._id).lastEngagementAt).toBeNull();
    expect(row(both._id).leads).toEqual({ total: 2, open: 2, closed: 0 });
  });
});
