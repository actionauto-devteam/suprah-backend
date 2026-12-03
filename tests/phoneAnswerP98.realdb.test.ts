const mockTelnyx = {
  transferToAgent: jest.fn(),
  playMissedAndHangup: jest.fn(),
  hangupCall: jest.fn(),
  answerCall: jest.fn(),
  speak: jest.fn(),
  speakIvr: jest.fn(),
  gatherIvr: jest.fn(),
  playHoldMusic: jest.fn(),
  stopPlayback: jest.fn(),
  sendSms: jest.fn(),
  findAccountPhoneNumber: jest.fn(),
  dialPhone: jest.fn(),
  createTelephonyCredential: jest.fn(),
  createRtcLoginToken: jest.fn(),
  deleteTelephonyCredential: jest.fn(),
};
const mockRoomEmit = jest.fn();

jest.mock('../src/services/telnyx.service', () => {
  const nodeCrypto = require('crypto');
  const keys = nodeCrypto.generateKeyPairSync('ed25519');
  const der: Buffer = keys.publicKey.export({ format: 'der', type: 'spki' });
  process.env.TELNYX_PUBLIC_KEY = der.subarray(der.length - 32).toString('base64');
  (globalThis as any).mockTelnyxPrivateKey = keys.privateKey;
  const actual = jest.requireActual('../src/services/telnyx.service');
  const forward = (name: keyof typeof mockTelnyx) => (...args: unknown[]) => (mockTelnyx[name] as jest.Mock)(...args);
  return {
    ...actual,
    COMPANY_NUMBER: '+18015550900',
    ...Object.fromEntries((Object.keys(mockTelnyx) as Array<keyof typeof mockTelnyx>).map((name) => [name, forward(name)])),
    recordingCommand: jest.fn(),
    recordingDisclosure: jest.fn(),
    findRecordings: jest.fn().mockResolvedValue([]),
    deleteProviderRecording: jest.fn(),
  };
});
jest.mock('../src/utils/socketEmitter', () => {
  const actual = jest.requireActual('../src/utils/socketEmitter');
  return {
    ...actual,
    getSocketIO: () => ({ to: (room: unknown) => ({ emit: (event: string, data: unknown) => mockRoomEmit(room, event, data) }), emit: jest.fn() }),
    emitToOrg: (orgId: string, event: string, data: unknown) => mockRoomEmit(`org:${orgId}`, event, data),
    emitToUser: jest.fn(),
    emitToCrmUser: jest.fn(),
    streamLogToAdmins: jest.fn(),
  };
});
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/utils/safeNotification', () => ({
  notifyOrgAdmins: jest.fn().mockResolvedValue(undefined),
  notifyUsers: jest.fn().mockResolvedValue(undefined),
  safeCreateNotification: jest.fn().mockResolvedValue(undefined),
}));

import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import UnifiedPushService from '../src/services/unifiedPush.service';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import CrmLeadGroup from '../src/models/CrmLeadGroup.model';
import Lead from '../src/models/lead.model';
import DealershipPhoneNumber from '../src/models/DealershipPhoneNumber.model';
import StaffCallPhone from '../src/models/StaffCallPhone.model';
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import Customer from '../src/models/Customer.model';
import { normalizeIdentityPhone } from '../src/utils/contactIdentity';
import CallRoutingConfig, { IvrInboundClaim } from '../src/models/CallRoutingConfig.model';
import { CallLog, Conversation, TelephonyCredential, TelephonyTabCredential } from '../src/models/communication.model';
import { clearLeadIntakeModeCache } from '../src/services/leadIntakeControl.service';
import { incomingCallPushPayload } from '../src/services/communication.service';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import { errorHandler } from '../src/middleware/error.middleware';
import communicationRoutes from '../src/routes/communication.routes';
import telnyxWebhookRoute from '../src/routes/telnyxWebhook.route';

const app = express();
app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf.toString(); } }));
app.use('/api/webhooks/telnyx', telnyxWebhookRoute);
app.use('/api/crm/communications', communicationRoutes);
app.use(errorHandler);

const orgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const MAIN = '+18015550900';
const SERVICE = '+18015550932';
const MENU = '+18015550935';
const ids = {
  adminUser: new mongoose.Types.ObjectId(), adminCrm: new mongoose.Types.ObjectId(),
  techUser: new mongoose.Types.ObjectId(), techCrm: new mongoose.Types.ObjectId(),
  repUser: new mongoose.Types.ObjectId(), repCrm: new mongoose.Types.ObjectId(),
  serviceTeam: new mongoose.Types.ObjectId(),
};
const tokens: Record<string, string> = {};
let serial = 0;
const nextPhone = () => `+1801555${String(6100 + (++serial)).slice(-4)}`;
const nextControlId = () => `v3:p98-${Date.now()}-${++serial}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const timers: Array<{ fn: () => Promise<void>; handle: { cleared: boolean }; ms: number }> = [];
const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
const saved = { org: process.env.COMM_ORG_ID, skip: process.env.SKIP_RATE_LIMIT };
const encode = (value: Record<string, unknown>) => Buffer.from(JSON.stringify(value)).toString('base64');
const ready = { status: 'ready', readyForCalls: true, readyForTexts: true, message: '', checkedAt: new Date() };
const tail = (id: unknown) => String(id).slice(-6);

function webhook(eventType: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ data: { id: `evt-p98-${Date.now()}-${++serial}`, event_type: eventType, payload, ...extra } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.sign(null, Buffer.from(`${timestamp}|${body}`), (globalThis as any).mockTelnyxPrivateKey).toString('base64');
  return request(app).post('/api/webhooks/telnyx').set('Content-Type', 'application/json')
    .set('telnyx-timestamp', timestamp).set('telnyx-signature-ed25519', signature).send(body);
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 6000): Promise<T> {
  const end = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < end) {
    await wait(40);
    value = await read();
  }
  return value;
}

async function incoming(from: string, to: string, extra: Record<string, unknown> = {}) {
  const controlId = nextControlId();
  const res = await webhook('call.initiated', { call_control_id: controlId, call_session_id: `session-${controlId}`, direction: 'incoming', from, to, state: 'parked' }, extra);
  expect(res.status).toBe(200);
  const call: any = await until(() => CallLog.findOne({ providerCallControlId: controlId }).lean(), Boolean);
  return { call, controlId };
}

async function pressMenu(digit: string) {
  const { call, controlId } = await incoming(nextPhone(), MENU);
  await webhook('call.answered', { call_control_id: controlId, client_state: encode({ kind: 'ivr-customer', callLogId: String(call._id) }) });
  const menuCall: any = await until(() => CallLog.findById(call._id).lean(), (row: any) => row?.routing?.stage === 'menu');
  await webhook('call.gather.ended', { call_control_id: controlId, client_state: encode({ kind: 'ivr-menu', callLogId: String(call._id), revision: menuCall.routing.revision }), digits: digit, status: 'valid' });
  return { call, controlId };
}

const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const claim = (callId: unknown, who: string, body: Record<string, unknown> = {}) =>
  request(app).post(`/api/crm/communications/calls/${callId}/claim`).set(as(who)).send(body);
const pushesFor = (callId: unknown) => (UnifiedPushService.sendToUser as jest.Mock).mock.calls
  .filter(([, payload]: any[]) => payload?.tag === `incoming-call-${callId}`);
const infoLines = (spy: jest.SpyInstance) => spy.mock.calls.map(([text]) => String(text));

describe('Real-DB Phase 98: answering calls on a phone (local MongoDB, simulated Telnyx only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    process.env.COMM_ORG_ID = ORG;
    process.env.SKIP_RATE_LIMIT = 'true';
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('External network is blocked in this test'));
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
      if (typeof ms === 'number' && ms >= 5_000 && ms <= 60_000) {
        const handle = { p98Timer: true, cleared: false, ref() { return this; }, unref() { return this; }, hasRef: () => false };
        timers.push({ fn, handle, ms });
        return handle as any;
      }
      return realSetTimeout(fn, ms, ...args);
    }) as any);
    jest.spyOn(global, 'clearTimeout').mockImplementation(((handle: any) => {
      if (handle?.p98Timer) {
        handle.cleared = true;
        return;
      }
      realClearTimeout(handle);
    }) as any);
    await Promise.all([Lead.createIndexes(), IvrInboundClaim.init(), CallLog.init(), Conversation.init(), TelephonyCredential.init(), TelephonyTabCredential.init(), DealershipPhoneNumber.init(), StaffCallPhone.init(), LeadIntakeControl.init()]);
    await Organization.collection.insertMany([
      { _id: orgId, name: 'Phase 98 Motors', slug: `p98-${orgId}`, status: 'active', metadata: {} },
      { _id: otherOrgId, name: 'Other Motors', slug: `p98-${otherOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    const userRow = (id: any, name: string, key: string, role = 'employee') => ({ _id: id, name, email: `p98-${key}-${orgId}@example.com`, password: 'x', role, organizationRole: role === 'admin' ? 'admin' : 'member', organizationId: orgId, isActive: true });
    const crmRow = (id: any, name: string, key: string, role = 'employee') => ({ _id: id, organizationId: orgId, fullName: name, username: `p98-${key}-${orgId}`, email: `p98-${key}-${orgId}@example.com`, role, isActive: true, password: 'x' });
    await User.collection.insertMany([userRow(ids.adminUser, 'Ada Admin', 'admin', 'admin'), userRow(ids.techUser, 'Toni Tech', 'tech'), userRow(ids.repUser, 'Remy Rep', 'rep')] as any[]);
    await CrmUser.collection.insertMany([crmRow(ids.adminCrm, 'Ada Admin', 'admin', 'admin'), crmRow(ids.techCrm, 'Toni Tech', 'tech'), crmRow(ids.repCrm, 'Remy Rep', 'rep')] as any[]);
    await TelephonyCredential.collection.insertMany([
      { userId: ids.techCrm, credentialId: 'cred-tech', sipUsername: 'p98tech' },
      { userId: ids.repCrm, credentialId: 'cred-rep', sipUsername: 'p98rep' },
    ] as any[]);
    await CrmLeadGroup.collection.insertOne({ _id: ids.serviceTeam, organizationId: orgId, name: 'Service Team', isActive: true, memberIds: [ids.techUser, ids.repUser], createdBy: ids.adminCrm } as any);
    await DealershipPhoneNumber.create([
      { organizationId: orgId, number: MAIN, label: 'Main', kind: 'main', telnyx: ready, createdBy: ids.adminCrm, updatedBy: ids.adminCrm },
      { organizationId: orgId, number: SERVICE, label: 'Service Department', kind: 'department', department: 'Service', ringGroupId: ids.serviceTeam, telnyx: ready, createdBy: ids.adminCrm, updatedBy: ids.adminCrm },
    ]);
    await CallRoutingConfig.collection.insertOne({
      organizationId: orgId, enabled: true, name: 'Main menu', inboundNumber: MENU, mainNumber: MENU, greeting: 'Press 1 for service.',
      ringTimeoutSeconds: 30, retryCount: 0, receptionGroupId: String(ids.serviceTeam), allOrgFallback: false,
      options: [{ digit: '1', label: 'Service', type: 'department', groupId: String(ids.serviceTeam), leadLocation: '', language: '', externalDestination: '', phoneNumberId: null }],
      updatedBy: ids.adminCrm,
    } as any);
    const verifiedAt = new Date();
    await StaffCallPhone.collection.insertMany([
      { organizationId: orgId, userId: String(ids.techCrm), phone: '+13855550171', enabled: true, verifiedAt },
      { organizationId: orgId, userId: String(ids.repCrm), phone: '+13855550172', enabled: true, verifiedAt },
    ] as any[]);
    for (const who of ['adminCrm', 'techCrm', 'repCrm'] as const) tokens[who] = generateCrmToken(String(ids[who]));
  });

  beforeEach(() => {
    Object.values(mockTelnyx).forEach((mock) => mock.mockReset());
    mockTelnyx.transferToAgent.mockResolvedValue({ data: { result: 'ok' } });
    mockTelnyx.playMissedAndHangup.mockResolvedValue(undefined);
    mockTelnyx.hangupCall.mockResolvedValue({});
    mockTelnyx.answerCall.mockResolvedValue({});
    mockTelnyx.gatherIvr.mockResolvedValue({});
    mockTelnyx.speakIvr.mockResolvedValue({});
    mockTelnyx.playHoldMusic.mockResolvedValue({});
    mockTelnyx.stopPlayback.mockResolvedValue({});
    mockTelnyx.findAccountPhoneNumber.mockResolvedValue(null);
    mockTelnyx.dialPhone.mockImplementation(async (opts: any) => ({ callControlId: `v3:leg-${opts.to}-${++serial}` }));
    mockTelnyx.sendSms.mockImplementation(async (to: string) => ({ id: `sim-${++serial}`, to: [{ phone_number: to }] }));
    (UnifiedPushService.sendToUser as jest.Mock).mockClear();
    mockRoomEmit.mockReset();
    timers.length = 0;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    process.env.COMM_ORG_ID = saved.org;
    process.env.SKIP_RATE_LIMIT = saved.skip;
    const dbName = mongoose.connection.db?.databaseName || '';
    if (/test/i.test(dbName)) await mongoose.connection.db!.dropDatabase();
  });

  test('customer calls no longer ring anyone\'s own cell phone, even reps who saved and confirmed a number before; the saved numbers stay', async () => {
    const direct = await incoming(nextPhone(), SERVICE);
    await until(async () => pushesFor(direct.call._id).length, (count) => count >= 1);
    const menu = await pressMenu('1');
    const routed: any = await until(() => CallLog.findById(menu.call._id).lean(), (row: any) => row?.status === 'ringing');
    const menuPush = await until(async () => pushesFor(menu.call._id), (rows) => rows.length >= 1);
    expect(menuPush[0][1].data.callRevision).toBe(routed.routing.revision);
    await wait(200);
    expect(mockTelnyx.dialPhone).not.toHaveBeenCalled();
    expect((await CallLog.findById(direct.call._id).lean() as any).phoneLegs).toBeUndefined();
    expect((await CallLog.findById(menu.call._id).lean() as any).phoneLegs).toBeUndefined();
    expect(await StaffCallPhone.countDocuments({ organizationId: orgId })).toBe(2);
  });

  test('the call notification says who is calling and on which line, opens straight to the call, offers Answer and Decline, and expires after a minute', async () => {
    const { call } = await incoming(nextPhone(), SERVICE);
    const pushed = await until(async () => pushesFor(call._id), (rows) => rows.length >= 2);
    expect(pushed.map(([id]: any[]) => String(id))).toEqual(expect.arrayContaining([String(ids.techCrm), String(ids.repCrm)]));
    expect(pushed[0][1]).toMatchObject({
      body: 'On Service Department',
      tag: `incoming-call-${call._id}`,
      topic: `incoming-call-${call._id}`,
      ttlSeconds: 60,
      callActions: [{ action: 'answer', title: 'Answer' }, { action: 'decline', title: 'Decline' }],
      data: { url: `/crm/leads?leadId=${call.leadId}&incomingCall=${call._id}`, callId: String(call._id) },
    });
    expect(pushed[0][1].actions).toBeUndefined();
    expect(pushed[0][1].data.callRevision).toBeUndefined();
    expect(pushed[0][1].title).toMatch(/^Incoming call from /);
  });

  test('when lead intake is paused, the caller\'s name still comes from their lead; two different names for one number show the number instead', async () => {
    await LeadIntakeControl.create({ organizationId: orgId, mode: 'paused' });
    clearLeadIntakeModeCache(ORG);
    try {
      const known = nextPhone();
      await Lead.create({ organizationId: orgId, createdBy: ids.adminUser, firstName: 'Paula', lastName: 'Paused', phone: known, channel: 'phone', source: 'Phone Call' });
      const { call } = await incoming(known, SERVICE);
      expect(call.customerName).toBe('Paula Paused');
      const pushed = await until(async () => pushesFor(call._id), (rows) => rows.length >= 1);
      expect(pushed[0][1].title).toBe('Incoming call from Paula Paused');
      expect(pushed[0][1].data.url).toBe(`/crm/leads?incomingCall=${call._id}`);

      const shared = nextPhone();
      await Lead.create({ organizationId: orgId, createdBy: ids.adminUser, firstName: 'Ann', lastName: 'One', phone: shared, channel: 'phone', source: 'Phone Call' });
      await Lead.create({ organizationId: orgId, createdBy: ids.adminUser, firstName: 'Bob', lastName: 'Two', phone: shared, channel: 'phone', source: 'Phone Call' });
      const second = await incoming(shared, SERVICE);
      expect(second.call.customerName).toBeUndefined();
      const digits = shared.replace(/\D/g, '').slice(-10);
      const secondPush = await until(async () => pushesFor(second.call._id), (rows) => rows.length >= 1);
      expect(secondPush[0][1].title).toBe(`Incoming call from (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`);

      const placeholder = nextPhone();
      await Lead.create({ organizationId: orgId, createdBy: ids.adminUser, firstName: 'Unknown', phone: placeholder, channel: 'phone', source: 'Phone Call' });
      expect((await incoming(placeholder, SERVICE)).call.customerName).toBeUndefined();
    } finally {
      await LeadIntakeControl.deleteMany({ organizationId: orgId });
      clearLeadIntakeModeCache(ORG);
    }
  });

  test('a caller saved only as "Unknown" shows the number, or their real name when a lead has it', async () => {
    const insertUnknownCustomer = (phone: string) => Customer.collection.insertOne({
      _id: new mongoose.Types.ObjectId(), organizationId: ORG, firstName: 'Unknown', lastName: '', phone,
      normalizedPhone: normalizeIdentityPhone(phone), identityVersion: 1, isActive: true, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    const nameless = nextPhone();
    await insertUnknownCustomer(nameless);
    const first = await incoming(nameless, SERVICE);
    expect(first.call.customerName).toBeUndefined();
    const digits = nameless.replace(/\D/g, '').slice(-10);
    const firstPush = await until(async () => pushesFor(first.call._id), (rows) => rows.length >= 1);
    expect(firstPush[0][1].title).toBe(`Incoming call from (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`);

    const named = nextPhone();
    await insertUnknownCustomer(named);
    await Lead.create({ organizationId: orgId, createdBy: ids.adminUser, firstName: 'John', lastName: 'Smith', phone: named, channel: 'phone', source: 'Phone Call' });
    const second = await incoming(named, SERVICE);
    expect(second.call.customerName).toBe('John Smith');
    const secondPush = await until(async () => pushesFor(second.call._id), (rows) => rows.length >= 1);
    expect(secondPush[0][1].title).toBe('Incoming call from John Smith');
  });

  test('the notification text for menu calls and for calls with no line name', () => {
    const id = new mongoose.Types.ObjectId();
    expect(incomingCallPushPayload({ _id: id, from: '+18015550101' })).toMatchObject({
      title: 'Incoming call from (801) 555-0101', body: 'Customer call', data: { url: `/crm/leads?incomingCall=${id}`, callId: String(id) },
    });
    expect(incomingCallPushPayload({ _id: id, from: '+18015550101', customerName: 'Erik', lineLabel: 'Main', routing: { selectedLabel: 'Orem' } }))
      .toMatchObject({ title: 'Incoming call from Erik', body: 'On Main, Orem' });
  });

  test('answering logs how long each server step took', async () => {
    const logs = jest.spyOn(console, 'info');
    try {
      const { call } = await incoming(nextPhone(), SERVICE);
      const res = await claim(call._id, 'techCrm');
      expect(res.status).toBe(200);
      expect(mockTelnyx.transferToAgent).toHaveBeenCalledWith(call.providerCallControlId, 'p98tech', expect.objectContaining({ kind: 'agent-leg', callLogId: String(call._id) }));
      const line = infoLines(logs).find((text) => text.startsWith(`[call-claim] call=${tail(call._id)}`));
      expect(line).toMatch(/^\[call-claim\] call=\w{6} rev=- line=shared lookup=\d+ms hold=\d+ms transfer=\d+ms total=\d+ms result=ok$/);
    } finally {
      logs.mockRestore();
    }
  });

  test('on a line without a menu, a transfer that Telnyx does not confirm in time waits for the answer, and becomes a missed call with voicemail if nobody connects', async () => {
    mockTelnyx.transferToAgent.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    const { call, controlId } = await incoming(nextPhone(), SERVICE);
    const res = await claim(call._id, 'techCrm');
    expect(res.status).toBe(200);
    expect((await CallLog.findById(call._id).lean() as any).status).toBe('answering');
    const backstop = timers.find((timer) => timer.ms === 50_000);
    expect(backstop).toBeDefined();
    await backstop!.fn();
    const missed: any = await until(() => CallLog.findById(call._id).lean(), (row: any) => row?.status === 'missed');
    expect(missed).toMatchObject({ status: 'missed', hangupCause: 'transfer-not-confirmed', answeredBy: null });
    await until(async () => mockTelnyx.speakIvr.mock.calls.length, (count) => count > 0);
    expect(mockTelnyx.answerCall).toHaveBeenCalledWith(controlId);
    expect(mockTelnyx.speakIvr.mock.calls[0][2]).toMatchObject({ kind: 'voicemail-greeting', callLogId: String(call._id) });
  });

  test('if the rep\'s phone picks up after an unconfirmed transfer, the call stays connected when the wait runs out', async () => {
    mockTelnyx.transferToAgent.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    const { call, controlId } = await incoming(nextPhone(), SERVICE);
    expect((await claim(call._id, 'techCrm')).status).toBe(200);
    await webhook('call.answered', { call_control_id: nextControlId(), call_session_id: `session-${controlId}`, client_state: encode({ kind: 'agent-leg', callLogId: String(call._id), userId: String(ids.techCrm) }) });
    await until(() => CallLog.findById(call._id).lean(), (row: any) => row?.status === 'in-progress');
    await timers.find((timer) => timer.ms === 50_000)!.fn();
    expect((await CallLog.findById(call._id).lean() as any).status).toBe('in-progress');
    expect(mockTelnyx.speakIvr).not.toHaveBeenCalled();
  });

  test('if the rep\'s leg fails while the transfer reply is late, the call keeps ringing for the team and still goes to voicemail at the end', async () => {
    const { call, controlId } = await incoming(nextPhone(), SERVICE);
    mockTelnyx.transferToAgent.mockImplementationOnce(async (_id: string, _sip: string, state: Record<string, unknown>) => {
      await webhook('call.hangup', { call_control_id: 'v3:p98-agent-late', call_session_id: `session-${controlId}`, client_state: encode(state), hangup_cause: 'user_busy' });
      await until(() => CallLog.findById(call._id).lean(), (row: any) => row?.status === 'ringing');
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    });
    expect((await claim(call._id, 'techCrm')).status).toBe(200);
    expect((await CallLog.findById(call._id).lean() as any).status).toBe('ringing');
    expect(timers.some((timer) => timer.ms === 50_000)).toBe(false);
    const reRing = timers.filter((timer) => !timer.handle.cleared && timer.ms < 50_000).pop();
    expect(reRing).toBeDefined();
    await reRing!.fn();
    const missed: any = await until(() => CallLog.findById(call._id).lean(), (row: any) => row?.status === 'missed');
    expect(missed.status).toBe('missed');
    await until(async () => mockTelnyx.speakIvr.mock.calls.length, (count) => count > 0);
    expect(mockTelnyx.speakIvr.mock.calls[0][2]).toMatchObject({ kind: 'voicemail-greeting', callLogId: String(call._id) });
  });

  test('a transfer that fails outright still sends the call back to the team right away, as before', async () => {
    mockTelnyx.transferToAgent.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const { call } = await incoming(nextPhone(), SERVICE);
    const res = await claim(call._id, 'techCrm');
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/ringing for your teammates again/);
    expect((await CallLog.findById(call._id).lean() as any).status).toBe('ringing');
    expect(timers.some((timer) => timer.ms === 50_000)).toBe(false);
  });

  test('the phone reports its answer timings and call quality; only clean values are logged, and only for this dealership\'s calls', async () => {
    const { call } = await incoming(nextPhone(), SERVICE);
    expect((await claim(call._id, 'techCrm')).status).toBe(200);
    const logs = jest.spyOn(console, 'info');
    try {
      const answered = await request(app).post(`/api/crm/communications/calls/${call._id}/answered`).set(as('techCrm')).send({
        timings: { tapToMic: 120, micToLine: 2300.4, lineToClaim: 410, claimToLeg: 1800, legToActive: 650, extra: 5 },
        lineReused: false, resumed: true, network: '4g', legId: 'leg_ABC-123456',
      });
      expect(answered.status).toBe(200);
      expect(answered.body.data.updated).toBe(true);
      expect(infoLines(logs).filter((text) => text.startsWith('[call-answer]'))).toEqual([
        `[call-answer] call=${tail(call._id)} tapToMic=120ms micToLine=2300ms lineToClaim=410ms claimToLeg=1800ms legToActive=650ms line=new resumed=yes net=4g leg=123456`,
      ]);
      logs.mockClear();
      await request(app).post(`/api/crm/communications/calls/${call._id}/answered`).set(as('techCrm')).send({ timings: { tapToMic: -5, micToLine: 'slow', lineToClaim: '' }, network: 'x y<b>' });
      await request(app).post('/api/crm/communications/calls/ab%0D%0Axyz/answered').set(as('techCrm')).send({ timings: { tapToMic: 1 } });
      const elsewhere = await CallLog.create({ orgId: otherOrgId, direction: 'inbound', from: nextPhone(), to: '+18015550999', status: 'completed' });
      await request(app).post(`/api/crm/communications/calls/${elsewhere._id}/answered`).set(as('techCrm')).send({ timings: { tapToMic: 1 } });
      expect(infoLines(logs).some((text) => text.startsWith('[call-answer]'))).toBe(false);

      const quality = await request(app).post(`/api/crm/communications/calls/${call._id}/quality`).set(as('techCrm')).send({
        at: 5, direction: 'inbound', candidateType: 'relay', protocol: 'tcp', rttMs: 182.6, jitterMs: 31, jitterBufferMs: 240, packetsLost: 12, packetsReceived: 2400, network: '4g',
      });
      expect(quality.status).toBe(200);
      expect(infoLines(logs).filter((text) => text.startsWith('[call-quality]'))).toEqual([
        `[call-quality] call=${tail(call._id)} at=5s dir=in path=relay/tcp rtt=183 jitter=31 buffer=240 lost=12 received=2400 net=4g`,
      ]);
      logs.mockClear();
      await request(app).post(`/api/crm/communications/calls/${call._id}/quality`).set(as('techCrm')).send({ at: 30, candidateType: 'evil', protocol: 'sctp', rttMs: 'x' });
      expect(infoLines(logs).filter((text) => text.startsWith('[call-quality]'))).toEqual([`[call-quality] call=${tail(call._id)} at=30s dir=- path=-/- net=-`]);
      logs.mockClear();
      const foreign = await CallLog.create({ orgId: otherOrgId, direction: 'inbound', from: nextPhone(), to: '+18015550999', status: 'completed' });
      expect((await request(app).post(`/api/crm/communications/calls/${foreign._id}/quality`).set(as('techCrm')).send({ at: 5 })).status).toBe(200);
      expect((await request(app).post('/api/crm/communications/calls/not-an-id/quality').set(as('techCrm')).send({ at: 5 })).status).toBe(200);
      expect(infoLines(logs).some((text) => text.startsWith('[call-quality]'))).toBe(false);
    } finally {
      logs.mockRestore();
    }
  });

  test('call events show how late Telnyx delivered them', async () => {
    const logs = jest.spyOn(console, 'info');
    try {
      const { call } = await incoming(nextPhone(), SERVICE, { occurred_at: new Date(Date.now() - 2500).toISOString() });
      const line = await until(async () => infoLines(logs).find((text) => text.startsWith('[call-event] call.initiated') && text.includes(`call=${tail(call._id)}`)), Boolean);
      const delay = Number(/ delay=(\d+) /.exec(line || '')?.[1]);
      expect(delay).toBeGreaterThanOrEqual(2500);
      expect(delay).toBeLessThan(60_000);
    } finally {
      logs.mockRestore();
    }
  });

  test('cell-phone calls that were already ringing when this update goes live are hung up, never connected', async () => {
    const { call } = await incoming(nextPhone(), SERVICE);
    const leg = 'v3:p98-old-cell-1';
    const state = { kind: 'phone-leg', callLogId: String(call._id), userId: String(ids.techCrm) };
    await webhook('call.answered', { call_control_id: leg, call_session_id: 'p98-old-cell-session', client_state: encode(state) });
    await until(async () => mockTelnyx.hangupCall.mock.calls.some(([id]) => id === leg), Boolean);
    expect(mockTelnyx.hangupCall).toHaveBeenCalledWith(leg);
    mockTelnyx.hangupCall.mockClear();
    await webhook('call.gather.ended', { call_control_id: leg, client_state: encode({ ...state, kind: 'phone-accept' }), digits: '1', status: 'valid' });
    await until(async () => mockTelnyx.hangupCall.mock.calls.some(([id]) => id === leg), Boolean);
    await wait(150);
    expect((await CallLog.findById(call._id).lean() as any).status).toBe('ringing');
    expect(mockTelnyx.transferToAgent).not.toHaveBeenCalled();
    expect(mockTelnyx.dialPhone).not.toHaveBeenCalled();

    const bridged = await CallLog.create({ orgId, direction: 'inbound', from: nextPhone(), to: SERVICE, status: 'in-progress', answeredVia: 'phone', agentLegCallControlId: 'v3:p98-cell-2', providerCallControlId: 'v3:p98-customer-2', providerCallSessionId: 'p98-session-2', answeredAt: new Date() });
    await webhook('call.hangup', { call_control_id: 'v3:p98-cell-2', call_session_id: 'p98-cell-session-2', client_state: encode({ kind: 'phone-accept', callLogId: String(bridged._id) }), hangup_cause: 'normal_clearing' });
    await until(async () => mockTelnyx.hangupCall.mock.calls.some(([id]) => id === 'v3:p98-customer-2'), Boolean);
    expect(mockTelnyx.hangupCall).toHaveBeenCalledWith('v3:p98-customer-2');

    const withLeg = await CallLog.create({ orgId, direction: 'inbound', from: nextPhone(), to: SERVICE, status: 'in-progress', answeredVia: 'phone', providerCallControlId: 'v3:p98-customer-3', providerCallSessionId: 'p98-session-3', answeredAt: new Date(), phoneLegs: [{ userId: String(ids.techCrm), phone: '+13855550171', callControlId: 'v3:p98-cell-3', state: 'answered', at: new Date() }, { userId: String(ids.repCrm), phone: '+13855550172', callControlId: 'v3:p98-cell-4', state: 'ended', at: new Date() }] });
    await webhook('call.hangup', { call_control_id: 'v3:p98-customer-3', call_session_id: 'p98-session-3', hangup_cause: 'normal_clearing' });
    await until(() => CallLog.findById(withLeg._id).lean(), (row: any) => row?.status === 'completed');
    await until(async () => mockTelnyx.hangupCall.mock.calls.some(([id]) => id === 'v3:p98-cell-3'), Boolean);
    expect(mockTelnyx.hangupCall).toHaveBeenCalledWith('v3:p98-cell-3');
    expect(mockTelnyx.hangupCall).not.toHaveBeenCalledWith('v3:p98-cell-4');
  });

  test('getting a phone line logs whether a new line was made and how long it took', async () => {
    mockTelnyx.createTelephonyCredential.mockResolvedValue({ id: 'cred-p98-tab', sip_username: 'p98tab' });
    mockTelnyx.createRtcLoginToken.mockResolvedValue('jwt-p98');
    const logs = jest.spyOn(console, 'info');
    try {
      const tabKey = 'p98browser0001:1';
      const first = await request(app).post('/api/crm/communications/rtc/token').set(as('repCrm')).send({ tabKey });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ token: 'jwt-p98', sipUsername: 'p98tab', tabKey });
      const second = await request(app).post('/api/crm/communications/rtc/token').set(as('repCrm')).send({ tabKey });
      expect(second.status).toBe(200);
      const shared = await request(app).post('/api/crm/communications/rtc/token').set(as('techCrm')).send({});
      expect(shared.status).toBe(200);
      const lines = infoLines(logs).filter((text) => text.startsWith('[rtc-token]'));
      expect(lines[0]).toMatch(new RegExp(`^\\[rtc-token\\] user=${tail(ids.repCrm)} line=tab created=yes ms=\\d+$`));
      expect(lines[1]).toMatch(new RegExp(`^\\[rtc-token\\] user=${tail(ids.repCrm)} line=tab created=no ms=\\d+$`));
      expect(lines[2]).toMatch(new RegExp(`^\\[rtc-token\\] user=${tail(ids.techCrm)} line=shared created=no ms=\\d+$`));
      expect(mockTelnyx.createTelephonyCredential).toHaveBeenCalledTimes(1);

      mockTelnyx.createRtcLoginToken.mockReset()
        .mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
        .mockResolvedValueOnce('jwt-p98-shared');
      const slow = await request(app).post('/api/crm/communications/rtc/token').set(as('repCrm')).send({ tabKey });
      expect(slow.status).toBe(200);
      expect(slow.body.data).toMatchObject({ token: 'jwt-p98-shared', tabKey: null });
      expect(await TelephonyTabCredential.countDocuments({ userId: String(ids.repCrm), browserId: 'p98browser0001', slot: 1 })).toBe(1);
      expect(mockTelnyx.deleteTelephonyCredential).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
    }
  });
});
