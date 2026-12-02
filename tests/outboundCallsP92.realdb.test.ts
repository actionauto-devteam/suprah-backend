const mockRoomEmit = jest.fn();
const mockHangupCall = jest.fn().mockResolvedValue({});

jest.mock('../src/services/telnyx.service', () => ({
  ...jest.requireActual('../src/services/telnyx.service'),
  COMPANY_NUMBER: '+18015550900',
  hangupCall: (...args: unknown[]) => mockHangupCall(...args),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  ...jest.requireActual('../src/utils/socketEmitter'),
  getSocketIO: () => ({ to: (room: string) => ({ emit: (event: string, data: unknown) => mockRoomEmit(room, event, data) }), emit: jest.fn() }),
  emitToOrg: (orgId: string, event: string, data: unknown) => mockRoomEmit(`org:${orgId}`, event, data),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/utils/safeNotification', () => ({
  notifyOrgAdmins: jest.fn().mockResolvedValue(undefined),
  notifyUsers: jest.fn().mockResolvedValue(undefined),
  safeCreateNotification: jest.fn().mockResolvedValue(undefined),
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import DealershipPhoneNumber from '../src/models/DealershipPhoneNumber.model';
import CrmLocation from '../src/models/CrmLocation.model';
import { CallLog } from '../src/models/communication.model';
import { CallRecording } from '../src/models/CallRecording.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import { errorHandler } from '../src/middleware/error.middleware';
import communicationRoutes from '../src/routes/communication.routes';
import { closeOutboundCall, outboundOutcome, sweepStaleCalls } from '../src/services/callLifecycle.service';
import { observeRecordingCall } from '../src/services/callRecording.service';
import * as callbackPermission from '../src/services/callbackPermission.service';

const app = express();
app.use(express.json());
app.use('/api/crm/communications', communicationRoutes);
app.use(errorHandler);

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const MAIN = '+18015550905';
const LEHI = '+18015550906';
const ownerUser = new mongoose.Types.ObjectId();
const repCrm = new mongoose.Types.ObjectId();
let token = '';
let serial = 0;
const saved = { org: process.env.COMM_ORG_ID, skip: process.env.SKIP_RATE_LIMIT };
const nextPhone = () => `+1801555${String(8300 + (++serial)).slice(-4)}`;
const nextClientId = () => `cc_p92_${Date.now()}_${++serial}`;
const logCall = (body: Record<string, unknown>) => request(app).post('/api/crm/communications/calls/log').set('Authorization', `Bearer ${token}`).send(body);
const row = (clientCallId: string) => CallLog.findOne({ clientCallId }).lean() as Promise<any>;

async function newLead(fields: Record<string, unknown> = {}) {
  const phone = nextPhone();
  const lead = await Lead.create({ organizationId: orgId, createdBy: ownerUser, firstName: 'Riley', lastName: 'Buyer', phone, status: 'New', channel: 'web', source: 'Website Inquiry', ...fields });
  return { phone, lead };
}

async function started(fields: Record<string, unknown> = {}) {
  const { phone, lead } = await newLead(fields);
  const clientCallId = nextClientId();
  const res = await logCall({ clientCallId, event: 'start', toPhone: phone, leadId: String(lead._id) });
  expect(res.status).toBe(200);
  return { phone, lead, clientCallId, call: res.body.data.call, correlation: res.body.data.correlation };
}

describe('Real-DB Phase 92: outbound calls are always closed with a clear result (local MongoDB, no live Telnyx)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('External network is blocked in this test'));
    process.env.COMM_ORG_ID = ORG;
    process.env.SKIP_RATE_LIMIT = 'true';
    await Promise.all([Lead.createIndexes(), CallLog.init(), CallRecording.init(), DealershipPhoneNumber.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Phase 92 Motors', slug: `p92-${orgId}`, status: 'active', metadata: {} } as any);
    await User.collection.insertOne({ _id: ownerUser, name: 'Ada Admin', email: `p92-owner-${orgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: orgId, isActive: true } as any);
    await CrmUser.collection.insertOne({ _id: repCrm, organizationId: orgId, fullName: 'Remy Rep', username: `p92-rep-${orgId}`, email: `p92-rep-${orgId}@example.com`, role: 'employee', isActive: true, password: 'x' } as any);
    await DealershipPhoneNumber.create({ organizationId: orgId, number: MAIN, label: 'Main Line', kind: 'main', location: '', department: '', telnyx: { status: 'ready', readyForCalls: true, readyForTexts: true, message: '', checkedAt: new Date() }, createdBy: ownerUser, updatedBy: ownerUser });
    await DealershipPhoneNumber.create({ organizationId: orgId, number: LEHI, label: 'Lehi Line', kind: 'location', location: 'Lehi', department: '', telnyx: { status: 'ready', readyForCalls: true, readyForTexts: true, message: '', checkedAt: new Date() }, createdBy: ownerUser, updatedBy: ownerUser });
    await CrmLocation.collection.insertMany([
      { organizationId: ORG, code: 'lehi', name: 'Lehi', aliasKeys: ['lehi'], status: 'active' },
      { organizationId: ORG, code: 'orem', name: 'Orem', aliasKeys: ['orem'], status: 'active' },
    ] as any[]);
    token = generateCrmToken(String(repCrm));
  });

  beforeEach(() => {
    mockHangupCall.mockClear();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    process.env.COMM_ORG_ID = saved.org;
    process.env.SKIP_RATE_LIMIT = saved.skip;
    const dbName = mongoose.connection.db?.databaseName || '';
    if (/test/i.test(dbName)) await mongoose.connection.db!.dropDatabase();
  });

  test('the result names follow what the phone company and the browser report', () => {
    expect(outboundOutcome({ answered: true, cause: 'user_busy' })).toBe('answered');
    expect(outboundOutcome({ answered: false, cause: 'USER_BUSY', localHangup: true })).toBe('rep-ended');
    expect(outboundOutcome({ answered: false, cause: 'originator_cancel' })).toBe('rep-ended');
    expect(outboundOutcome({ answered: false, cause: 'user_busy' })).toBe('busy');
    expect(outboundOutcome({ answered: false, cause: 'USER_BUSY' })).toBe('busy');
    expect(outboundOutcome({ answered: false, cause: 'timeout' })).toBe('no-answer');
    expect(outboundOutcome({ answered: false, cause: 'NO_ANSWER' })).toBe('no-answer');
    expect(outboundOutcome({ answered: false, sipCode: 480 })).toBe('no-answer');
    expect(outboundOutcome({ answered: false, cause: 'call_rejected' })).toBe('rejected');
    expect(outboundOutcome({ answered: false, cause: 'not_found' })).toBe('bad-number');
    expect(outboundOutcome({ answered: false, cause: 'something-else' })).toBe('not-connected');
  });

  test('a rep who presses End while it rings is saved as ended by the rep, even if the phone company later reports busy', async () => {
    const { clientCallId, call } = await started();
    const ended = await logCall({ clientCallId, event: 'end', hangupCause: 'USER_BUSY', localHangup: true });
    expect(ended.status).toBe(200);
    expect(await row(clientCallId)).toMatchObject({ status: 'canceled', outcome: 'rep-ended', closedBy: 'browser', localHangup: true, hangupCause: 'USER_BUSY' });
    await closeOutboundCall(call._id, { source: 'webhook', cause: 'user_busy' });
    expect(await row(clientCallId)).toMatchObject({ status: 'canceled', outcome: 'rep-ended', closedBy: 'browser' });
  });

  test('no answer, busy and declined are saved clearly whichever report arrives first', async () => {
    const first = await started();
    await closeOutboundCall(first.call._id, { source: 'webhook', cause: 'timeout' });
    const closedAt = (await row(first.clientCallId)).endedAt;
    await logCall({ clientCallId: first.clientCallId, event: 'end', hangupCause: 'NORMAL_CLEARING' });
    expect(await row(first.clientCallId)).toMatchObject({ status: 'canceled', outcome: 'no-answer', closedBy: 'webhook', hangupCause: 'timeout' });
    expect((await row(first.clientCallId)).endedAt).toEqual(closedAt);

    const second = await started();
    await logCall({ clientCallId: second.clientCallId, event: 'end', hangupCause: 'USER_BUSY' });
    await closeOutboundCall(second.call._id, { source: 'webhook', cause: 'user_busy' });
    expect(await row(second.clientCallId)).toMatchObject({ status: 'canceled', outcome: 'busy' });

    const third = await started();
    await logCall({ clientCallId: third.clientCallId, event: 'end', hangupCause: 'UNSPECIFIED' });
    expect(await row(third.clientCallId)).toMatchObject({ status: 'canceled', outcome: 'not-connected' });
    await closeOutboundCall(third.call._id, { source: 'webhook', cause: 'call_rejected' });
    expect(await row(third.clientCallId)).toMatchObject({ status: 'canceled', outcome: 'rejected', closedBy: 'webhook', hangupCause: 'call_rejected' });
    const wrong = await started();
    await closeOutboundCall(wrong.call._id, { source: 'webhook', cause: 'not_found' });
    expect(await row(wrong.clientCallId)).toMatchObject({ status: 'failed', outcome: 'bad-number' });
  });

  test('an answered call is completed with its talk time, even when both end reports land together', async () => {
    const { clientCallId, call } = await started();
    await logCall({ clientCallId, event: 'answered' });
    await CallLog.updateOne({ _id: call._id }, { $set: { answeredAt: new Date(Date.now() - 42_000) } });
    await Promise.all([
      closeOutboundCall(call._id, { source: 'webhook', cause: 'normal_clearing' }),
      logCall({ clientCallId, event: 'end', hangupCause: 'NORMAL_CLEARING', localHangup: true }),
    ]);
    const done = await row(clientCallId);
    expect(done).toMatchObject({ status: 'completed', outcome: 'answered' });
    expect(done.durationSec).toBeGreaterThanOrEqual(41);
    await logCall({ clientCallId, event: 'answered' });
    expect((await row(clientCallId)).status).toBe('completed');
  });

  test('when the "answered" report is lost, the end report still marks the call answered with its talk time and updates the lead', async () => {
    const { clientCallId, call, lead } = await started();
    await CallLog.updateOne({ _id: call._id }, { $set: { startedAt: new Date(Date.now() - 120_000) } });
    await Lead.updateOne({ _id: lead._id }, { $set: { 'followUp.awaitingReplySince': new Date(Date.now() - 600_000), 'followUp.lastCustomerActivityAt': new Date(Date.now() - 600_000) } });
    await logCall({ clientCallId, event: 'end', hangupCause: 'NORMAL_CLEARING', localHangup: true, talkMs: 30_000 });
    const done = await row(clientCallId);
    expect(done).toMatchObject({ status: 'completed', outcome: 'answered', durationSec: 30 });
    const updated: any = await Lead.findById(lead._id).lean();
    expect(updated.followUp?.lastAnsweredAt).toBeTruthy();
    expect(updated.followUp?.awaitingReplySince ?? null).toBeNull();
  });

  test('an answered call the clean-up closed too early is repaired by the end report from the browser', async () => {
    const { clientCallId, call } = await started();
    await CallLog.updateOne({ _id: call._id }, { $set: { startedAt: new Date(Date.now() - 10 * 60_000) } });
    await sweepStaleCalls(new Date());
    expect(await row(clientCallId)).toMatchObject({ status: 'canceled', outcome: 'unknown', closedBy: 'sweeper' });
    await logCall({ clientCallId, event: 'end', hangupCause: 'NORMAL_CLEARING', localHangup: true, talkMs: 420_000 });
    expect(await row(clientCallId)).toMatchObject({ status: 'completed', outcome: 'answered', closedBy: 'browser', durationSec: 420 });
    const quiet = await started();
    await CallLog.updateOne({ _id: quiet.call._id }, { $set: { startedAt: new Date(Date.now() - 10 * 60_000) } });
    await sweepStaleCalls(new Date());
    await logCall({ clientCallId: quiet.clientCallId, event: 'end', hangupCause: 'USER_BUSY', localHangup: true });
    expect(await row(quiet.clientCallId)).toMatchObject({ status: 'canceled', outcome: 'unknown', closedBy: 'sweeper' });
  });

  test('a repeated start for the same call returns the same record and does not check the customer again', async () => {
    const { phone, lead } = await newLead();
    const clientCallId = nextClientId();
    const checks = jest.spyOn(callbackPermission, 'authorizeOutboundCall');
    const first = await logCall({ clientCallId, event: 'start', toPhone: phone, leadId: String(lead._id) });
    const second = await logCall({ clientCallId, event: 'start', toPhone: phone, leadId: String(lead._id) });
    expect(second.status).toBe(200);
    expect(second.body.data.call._id).toBe(first.body.data.call._id);
    expect(await CallLog.countDocuments({ clientCallId })).toBe(1);
    expect(checks).toHaveBeenCalledTimes(1);
    checks.mockRestore();
  });

  test('a close that raced with an earlier close never overwrites it', async () => {
    const { clientCallId, call } = await started();
    await logCall({ clientCallId, event: 'end', hangupCause: 'USER_BUSY', localHangup: true });
    const closed = await row(clientCallId);
    const stale = { ...closed, endedAt: null, closedBy: undefined, outcome: undefined, status: 'ringing' };
    jest.spyOn(CallLog, 'findOne').mockImplementationOnce((() => ({ select: () => ({ lean: () => Promise.resolve(stale) }) })) as any);
    await closeOutboundCall(call._id, { source: 'webhook', cause: 'timeout' });
    const after = await row(clientCallId);
    expect(after).toMatchObject({ status: 'canceled', outcome: 'rep-ended', closedBy: 'browser' });
    expect(after.endedAt).toEqual(closed.endedAt);
  });

  test('a call the browser could not start is saved as not connected', async () => {
    const { clientCallId } = await started();
    await logCall({ clientCallId, event: 'failed', hangupCause: 'call-not-started' });
    expect(await row(clientCallId)).toMatchObject({ status: 'failed', outcome: 'not-connected', hangupCause: 'call-not-started' });
    const early = await started();
    await logCall({ clientCallId: early.clientCallId, event: 'end', hangupCause: 'ended-before-dial', localHangup: true });
    expect(await row(early.clientCallId)).toMatchObject({ status: 'canceled', outcome: 'rep-ended' });
  });

  test('the clean-up closes calls whose browser never sent the end, and leaves live calls alone', async () => {
    const now = new Date();
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const base = { orgId: ORG, direction: 'outbound', from: MAIN, to: nextPhone(), placedBy: { userId: String(repCrm), name: 'Remy Rep' } };
    const ids = (await CallLog.collection.insertMany([
      { ...base, status: 'ringing', startedAt: minutesAgo(4), createdAt: minutesAgo(4), updatedAt: minutesAgo(4) },
      { ...base, status: 'in-progress', startedAt: minutesAgo(301), answeredAt: minutesAgo(300), createdAt: minutesAgo(301), updatedAt: minutesAgo(300) },
      { ...base, status: 'ringing', startedAt: minutesAgo(1), createdAt: minutesAgo(1), updatedAt: minutesAgo(1) },
      { orgId: ORG, direction: 'inbound', from: nextPhone(), to: MAIN, status: 'ivr', providerCallControlId: 'stuck-ivr-leg', createdAt: minutesAgo(2), updatedAt: minutesAgo(2) },
      { orgId: ORG, direction: 'inbound', from: nextPhone(), to: MAIN, status: 'ivr', providerCallControlId: 'menu-leg', routing: { stage: 'menu', revision: 1 }, createdAt: minutesAgo(2), updatedAt: minutesAgo(2) },
    ] as any[])).insertedIds;
    await sweepStaleCalls(now);
    const [staleRing, staleLive, freshRing, stuckIvr, menuIvr] = await Promise.all(Object.values(ids).map((id) => CallLog.findById(id).lean() as Promise<any>));
    expect(staleRing).toMatchObject({ status: 'canceled', outcome: 'unknown', closedBy: 'sweeper', hangupCause: 'no-end-report' });
    expect(staleLive).toMatchObject({ status: 'completed', outcome: 'answered', closedBy: 'sweeper' });
    expect(staleLive.durationSec).toBeUndefined();
    expect(freshRing.status).toBe('ringing');
    expect(stuckIvr).toMatchObject({ status: 'failed', hangupCause: 'not-started' });
    expect(mockHangupCall).toHaveBeenCalledWith('stuck-ivr-leg');
    expect(menuIvr.status).toBe('ivr');
    await CallLog.deleteMany({ _id: { $in: Object.values(ids) } });
  });

  test('each call keeps its store: the store line used, or the lead\'s store when the main number is used', async () => {
    const lehi = await started({ location: 'Lehi' });
    expect(lehi.call).toMatchObject({ from: LEHI, locationCode: 'lehi', locationSource: 'line' });
    const orem = await started({ location: 'Orem' });
    expect(orem.call).toMatchObject({ from: MAIN, locationCode: 'orem', locationSource: 'lead' });
    const none = await started();
    expect(none.call.locationCode ?? null).toBeNull();
  });

  test('the phone company events still find the call when the numbers are written differently, but never a different number', async () => {
    const { clientCallId, call, correlation, phone } = await started();
    expect(correlation?.token).toBeTruthy();
    const clientState = Buffer.from(JSON.stringify({ kind: 'recording-outbound', ...correlation })).toString('base64');
    const event = { client_state: clientState, connection_id: 'p92-connection', call_control_id: 'p92-out-leg', call_session_id: 'p92-out-session', from: 'sip:remy@sip.telnyx.com' };
    await observeRecordingCall('call.initiated', { ...event, to: `1${phone.replace(/\D/g, '').slice(-10)}` });
    const located: any = await CallLog.findById(call._id).select('+recordingCorrelation').lean();
    expect(located.recordingCorrelation?.verified).toBe(true);
    expect(located.providerCallControlId).toBe('p92-out-leg');
    await observeRecordingCall('call.hangup', { ...event, to: phone, hangup_cause: 'timeout' });
    expect(await row(clientCallId)).toMatchObject({ status: 'canceled', outcome: 'no-answer', closedBy: 'webhook' });

    const other = await started();
    const otherState = Buffer.from(JSON.stringify({ kind: 'recording-outbound', ...other.correlation })).toString('base64');
    await observeRecordingCall('call.initiated', { client_state: otherState, connection_id: 'p92-connection', call_control_id: 'p92-other-leg', call_session_id: 'p92-other-session', from: MAIN, to: '+18015559999' });
    const untouched: any = await CallLog.findById(other.call._id).select('+recordingCorrelation').lean();
    expect(untouched.recordingCorrelation?.verified).toBeFalsy();
  });
});
