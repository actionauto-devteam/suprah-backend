import mongoose from 'mongoose';
import express from 'express';
import request from 'supertest';

const mockEmit = jest.fn();
const mockGlobalEmit = jest.fn();
const mockTo = jest.fn(() => ({ emit: mockEmit }));
const mockIo = { to: mockTo, emit: mockGlobalEmit };
jest.mock('../src/utils/socketEmitter', () => ({ getSocketIO: () => mockIo, emitToOrg: jest.fn() }));
jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999', answerCall: jest.fn().mockResolvedValue({}),
  gatherIvr: jest.fn().mockResolvedValue({}), speakIvr: jest.fn().mockResolvedValue({}),
  playHoldMusic: jest.fn().mockResolvedValue({}), stopPlayback: jest.fn().mockResolvedValue({}),
  transferToAgent: jest.fn().mockResolvedValue({}), hangupCall: jest.fn().mockResolvedValue({}),
  playMissedAndHangup: jest.fn().mockResolvedValue({}), sendSms: jest.fn().mockResolvedValue({ id: 'test-sms' }),
  recordingCommand: jest.fn().mockResolvedValue({ data: { result: 'ok' } }),
  createTelephonyCredential: jest.fn(), createRtcLoginToken: jest.fn().mockResolvedValue('rtc-token'),
  deleteTelephonyCredential: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/utils/safeNotification', () => ({ notifyOrgAdmins: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/utils/aiAgentTask', () => ({ createAiAgentTaskAndNotify: jest.fn() }));
jest.mock('../src/utils/leadNote', () => ({ addLeadNoteAndNotify: jest.fn() }));
jest.mock('../src/services/aiAgent.service', () => ({ resolveAiAgentSettings: jest.fn().mockResolvedValue({}), processAlexTurn: jest.fn(), HISTORY_LIMIT: 12 }));

import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Customer from '../src/models/Customer.model';
import CustomerIdentityLock from '../src/models/CustomerIdentityLock.model';
import CrmLeadGroup from '../src/models/CrmLeadGroup.model';
import CallRoutingConfig, { IvrInboundClaim, RoutingConfig } from '../src/models/CallRoutingConfig.model';
import { CallLog, Conversation, CommunicationMessage, TelephonyCredential, TelephonyTabCredential } from '../src/models/communication.model';
import { CallRecording, CallRecordingSettings } from '../src/models/CallRecording.model';
import { getInboundRoutingConfig, routingGroupRecipients, validateRoutingGroups } from '../src/services/callRoutingConfig.service';
import { initializeIvr, handleIvrGather, handleIvrCustomerAnswered, expireIvr, recoverIvrCalls, clearIvrTimer } from '../src/services/ivr.service';
import * as comm from '../src/services/communication.service';
import * as telnyx from '../src/services/telnyx.service';
import { TelnyxError } from '../src/services/telnyxErrors';
import CrmLocation from '../src/models/CrmLocation.model';
import { claimCall, listRingingCalls } from '../src/controllers/communication.controller';
import { listRoutingConfigs, saveRoutingConfig } from '../src/controllers/callRoutingConfig.controller';

let orgId: string;
let otherOrgId: string;
let userIds: string[];
let crmIds: string[];
let groupIds: string[];
let config: RoutingConfig;
let serial = 0;
let now: number;
const missed = jest.fn().mockResolvedValue(undefined);
const callbacks = { missed };

function tag(kind: string, call: any, revision = call.routing?.revision) {
  return Buffer.from(JSON.stringify({ kind, callLogId: String(call._id), revision })).toString('base64');
}
function gather(call: any, digits: string) {
  return { call_control_id: call.providerCallControlId, client_state: tag('ivr-menu', call), digits, status: digits ? 'valid' : 'timeout' };
}
async function freshCall() {
  const phone = `+1801555${String(++serial).padStart(4, '0')}`;
  const lead = await Lead.create({ organizationId: orgId, createdBy: userIds[0], firstName: 'IVR Test', lastName: 'Fixture', phone, channel: 'phone', source: 'Phone Call', location: 'Existing' });
  const call = await CallLog.create({ orgId, direction: 'inbound', from: phone, to: config.inboundNumber, status: 'ivr',
    leadId: lead._id, providerCallControlId: `ivr-test-${now}-${serial}`, providerCallSessionId: `session-${now}-${serial}` });
  await initializeIvr(call, config, callbacks);
  await handleIvrCustomerAnswered({ call_control_id: call.providerCallControlId, client_state: tag('ivr-customer', call) }, callbacks);
  return CallLog.findById(call._id);
}
async function select(digit: string) {
  const call = await freshCall(); await handleIvrGather(gather(call, digit), callbacks);
  return CallLog.findById(call._id);
}

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.orgId = orgId;
  req.crmUser = { _id: req.header('x-user') || crmIds?.[0], role: req.header('x-role') || 'admin' } as any;
  next();
});
app.get('/ringing', listRingingCalls);
app.post('/claim/:id', claimCall);
app.get('/configs', listRoutingConfigs);
app.post('/configs', saveRoutingConfig);
app.put('/configs/:id', saveRoutingConfig);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

beforeAll(async () => {
  now = Date.now();
  await Promise.all([CallRoutingConfig.init(), IvrInboundClaim.init()]);
  const org = await Organization.create({ name: 'Stage 41B Test', slug: `ivr-test-${now}`, status: 'active' });
  const other = await Organization.create({ name: 'Stage 41B Other', slug: `ivr-other-${now}`, status: 'active' });
  orgId = String(org._id); otherOrgId = String(other._id);
  userIds = []; crmIds = []; groupIds = [];
  for (let i = 0; i < 6; i++) {
    const email = `ivr-${now}-${i}@example.com`;
    const user = await User.create({ organizationId: orgId, email, name: `Handler ${i}`, role: 'admin', password: 'Password123!', isActive: true });
    const crm = await CrmUser.create({ organizationId: orgId, email, fullName: `Handler ${i}`, username: `ivr-${now}-${i}`, role: 'admin', password: 'Password123!', isActive: true });
    const group = await CrmLeadGroup.create({ organizationId: orgId, name: `Route ${i}`, memberIds: [user._id], createdBy: crm._id });
    userIds.push(String(user._id)); crmIds.push(String(crm._id)); groupIds.push(String(group._id));
    await TelephonyCredential.create({ userId: String(crm._id), credentialId: `test-${now}-${i}`, sipUsername: `test-${i}` });
  }
  config = {
    enabled: true, name: 'Test IVR', inboundNumber: '+18015550888', mainNumber: '+18017666137', greeting: 'Press 0 to 4',
    ringTimeoutSeconds: 35, retryCount: 1, receptionGroupId: groupIds[0], allOrgFallback: false,
    options: [
      { digit: '0', label: 'Spanish', type: 'language', groupId: null, leadLocation: '', language: 'Spanish', externalDestination: '' },
      { digit: '1', label: 'Orem', type: 'location', groupId: groupIds[1], leadLocation: 'Orem', language: '', externalDestination: '' },
      { digit: '2', label: 'Lehi', type: 'location', groupId: groupIds[2], leadLocation: 'Lehi', language: '', externalDestination: '' },
      { digit: '3', label: 'Service', type: 'department', groupId: groupIds[3], leadLocation: '', language: '', externalDestination: '+18018752782' },
      { digit: '4', label: 'Title/Licensing', type: 'department', groupId: groupIds[4], leadLocation: '', language: '', externalDestination: '' },
    ],
  };
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Live network forbidden in IVR tests'));
  process.env.COMM_ORG_ID = orgId;
});
afterEach(async () => {
  if (mongoose.connection.readyState !== 1 || !orgId) { jest.restoreAllMocks(); return; }
  const calls = await CallLog.find({ orgId }).select('_id');
  for (const call of calls) clearIvrTimer(String(call._id));
  await CallLog.updateMany({ orgId, status: { $in: ['ivr', 'ringing', 'answering'] } }, { $set: { status: 'canceled', 'routing.deadline': null } });
  jest.restoreAllMocks();
});
afterAll(async () => {
  if (!orgId || mongoose.connection.readyState !== 1) { await mongoose.disconnect(); return; }
  await Promise.all([
    CallLog.deleteMany({ orgId }), Conversation.deleteMany({ orgId }), CommunicationMessage.deleteMany({ orgId }),
    Lead.deleteMany({ organizationId: orgId }), CallRoutingConfig.deleteMany({ organizationId: orgId }),
    Customer.deleteMany({ organizationId: orgId }), CustomerIdentityLock.deleteMany({ organizationId: orgId }),
    IvrInboundClaim.deleteMany({ organizationId: orgId }), CrmLeadGroup.deleteMany({ organizationId: orgId }),
    CallRecording.deleteMany({ organizationId: orgId }),
    TelephonyCredential.deleteMany({ userId: { $in: crmIds } }),
    TelephonyTabCredential.deleteMany({ userId: { $in: crmIds } }),
    User.deleteMany({ organizationId: orgId }), CrmUser.deleteMany({ organizationId: orgId }),
    Organization.deleteMany({ _id: { $in: [orgId, otherOrgId] } }),
  ]);
  await mongoose.disconnect();
});

describe('Stage 41B local MongoDB verification', () => {
  it('resolves main and CRM identities within the organization', async () => {
    expect(await routingGroupRecipients(orgId, groupIds[1])).toEqual(expect.arrayContaining([userIds[1], crmIds[1]]));
    expect(await routingGroupRecipients(otherOrgId, groupIds[1])).toEqual([]);
    await expect(validateRoutingGroups(otherOrgId, config)).rejects.toThrow('this organization');
  });
  it.each(['0', '1', '2', '3', '4'])('persists digit %s routing and correct Lead location', async digit => {
    const call = await select(digit);
    expect(call.status).toBe('ringing'); expect(call.routing.targetGroupId).toBe(groupIds[Number(digit)]);
    expect(call.routing.recipientIds).toContain(crmIds[Number(digit)]);
    const lead = await Lead.findById(call.leadId);
    expect(lead.location).toBe(digit === '1' ? 'Orem' : digit === '2' ? 'Lehi' : 'Existing');
    expect(mockTo).toHaveBeenCalledWith(expect.arrayContaining([`user:${crmIds[Number(digit)]}`]));
    expect(mockIo.emit).not.toHaveBeenCalledWith('comm:call:incoming', expect.anything());
    expect(telnyx.transferToAgent).not.toHaveBeenCalled();
    if (digit === '0') expect(call.routing.language).toBe('Spanish');
  });
  it('does not notify anyone before route selection or hang up after the menu/hold speech', async () => {
    const call = await freshCall(); expect(mockEmit).not.toHaveBeenCalled();
    await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-menu', call) });
    expect(telnyx.hangupCall).not.toHaveBeenCalled();
    await handleIvrGather(gather(call, '1'), callbacks);
    await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-hold', call) });
    expect(telnyx.hangupCall).not.toHaveBeenCalled();
  });
  it('waits until the customer line is answered before the greeting starts, and plays it once', async () => {
    const phone = `+1801555${String(++serial).padStart(4, '0')}`;
    const call = await CallLog.create({ orgId, direction: 'inbound', from: phone, to: config.inboundNumber, status: 'ivr', providerCallControlId: `ivr-wait-${now}-${serial}`, providerCallSessionId: `session-wait-${now}-${serial}` });
    await initializeIvr(call, config, callbacks);
    expect(telnyx.answerCall).toHaveBeenCalledTimes(1);
    expect(telnyx.gatherIvr).not.toHaveBeenCalled();
    const answered = { call_control_id: call.providerCallControlId, call_session_id: call.providerCallSessionId, client_state: tag('ivr-customer', call) };
    await Promise.all([comm.handleCallAnswered(answered), comm.handleCallAnswered(answered)]);
    expect(telnyx.gatherIvr).toHaveBeenCalledTimes(1);
    expect((await CallLog.findById(call._id)).routing.stage).toBe('menu');
  });
  it('says the hold line once, then keeps the music going through every ring stage', async () => {
    const original = config; config = { ...config, allOrgFallback: true };
    try {
      const call = await select('1');
      expect(telnyx.speakIvr).toHaveBeenCalledTimes(1);
      expect(telnyx.playHoldMusic).not.toHaveBeenCalled();
      await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-hold', call) });
      expect(telnyx.playHoldMusic).toHaveBeenCalledTimes(1);
      expect((telnyx.playHoldMusic as jest.Mock).mock.calls[0][1]).toMatch(/\/sounds\/hold-music\.wav$/);
      await expireIvr(String(call._id), call.routing.revision, callbacks);
      const reception = await CallLog.findById(call._id);
      expect(reception.routing.stage).toBe('reception');
      await expireIvr(String(call._id), reception.routing.revision, callbacks);
      expect((await CallLog.findById(call._id)).routing.stage).toBe('all-org');
      expect(telnyx.speakIvr).toHaveBeenCalledTimes(1);
      expect(telnyx.playHoldMusic).toHaveBeenCalledTimes(1);
    } finally { config = original; }
  });
  it('stops the music before connecting the employee, and brings it back if that employee fails', async () => {
    const call = await select('1');
    await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-hold', call) });
    (telnyx.transferToAgent as jest.Mock).mockRejectedValueOnce(new TelnyxError(422, [{ detail: 'Call is not active' }]));
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } })).rejects.toMatchObject({ statusCode: 502 });
    expect(telnyx.stopPlayback).toHaveBeenCalledWith(call.providerCallControlId);
    expect((telnyx.stopPlayback as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((telnyx.transferToAgent as jest.Mock).mock.invocationCallOrder[0]);
    const retry = await CallLog.findById(call._id);
    expect(retry.routing.stage).toBe('reception');
    expect(telnyx.playHoldMusic).toHaveBeenCalledTimes(2);
    expect(telnyx.speakIvr).toHaveBeenCalledTimes(1);
  });
  it('stops the music when the employee picks up, and no music starts after the call is taken', async () => {
    const call = await select('1');
    await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-hold', call) });
    expect(telnyx.playHoldMusic).not.toHaveBeenCalled();
    const taken = await CallLog.findById(call._id);
    (telnyx.stopPlayback as jest.Mock).mockClear();
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent', client_state: tag('agent-leg', taken) });
    expect((await CallLog.findById(call._id)).status).toBe('in-progress');
    expect(telnyx.stopPlayback).toHaveBeenCalledTimes(1);
  });
  it('stops the music before the missed-call message so the caller can hear it', async () => {
    const call = await select('1');
    await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-hold', call) });
    await expireIvr(String(call._id), call.routing.revision, callbacks);
    const reception = await CallLog.findById(call._id);
    await expireIvr(String(call._id), reception.routing.revision, callbacks);
    expect((await CallLog.findById(call._id)).status).toBe('missed');
    expect(missed).toHaveBeenCalledTimes(1);
    expect((telnyx.stopPlayback as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(missed.mock.invocationCallOrder[0]);
  });
  it('a failed music start never drops the call', async () => {
    (telnyx.playHoldMusic as jest.Mock).mockRejectedValueOnce(new Error('music unavailable'));
    const call = await select('1');
    await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: tag('ivr-hold', call) });
    const after = await CallLog.findById(call._id);
    expect(after.status).toBe('ringing');
    expect(after.routing.holdPlaying).toBe(false);
  });
  it('ringing recovery hides calls from other groups and claims reject non-members', async () => {
    const call = await select('2');
    const outsider = await request(app).get('/ringing').set('x-user', crmIds[5]);
    expect(outsider.status).toBe(200); expect(outsider.body.data.items.map((item: any) => item._id)).not.toContain(String(call._id));
    const member = await request(app).get('/ringing').set('x-user', crmIds[2]);
    expect(member.body.data.items.map((item: any) => item._id)).toContain(String(call._id));
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[5] } })).rejects.toMatchObject({ statusCode: 403 });
    const claims = await Promise.allSettled([0, 1].map(() => comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[2] } })));
    expect(claims.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(telnyx.transferToAgent).toHaveBeenCalledTimes(1);
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId: otherOrgId, user: { userId: crmIds[2] } })).rejects.toMatchObject({ statusCode: 409 });
  });
  it('distinguishes IVR answer from employee answer and ignores stale agent events', async () => {
    const call = await freshCall();
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, client_state: tag('ivr-customer', call) });
    expect((await CallLog.findById(call._id)).status).toBe('ivr');
    await handleIvrGather(gather(call, '1'), callbacks);
    const selected = await CallLog.findById(call._id);
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent', client_state: tag('agent-leg', selected, selected.routing.revision - 1) });
    expect((await CallLog.findById(call._id)).status).toBe('answering');
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent', client_state: tag('agent-leg', selected) });
    expect((await CallLog.findById(call._id)).status).toBe('answering');
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent', client_state: tag('agent-leg', claimed) });
    expect((await CallLog.findById(call._id)).status).toBe('in-progress');
    await comm.handleCallInitiated({ direction: 'outgoing', call_session_id: call.providerCallSessionId, call_control_id: 'agent', client_state: tag('agent-leg', claimed) });
    expect(telnyx.hangupCall).not.toHaveBeenCalled();
  });
  it('counts an untagged answer from the employee leg as picked up, so the ring timer cannot cut in', async () => {
    const call = await select('1');
    await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    const claimed = await CallLog.findById(call._id);
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent-untagged', client_state: null });
    const live = await CallLog.findById(call._id);
    expect(live.status).toBe('in-progress');
    expect(live.agentLegCallControlId).toBe('agent-untagged');
    expect(live.routing.deadline).toBeNull();
    await expireIvr(String(call._id), claimed.routing.revision, callbacks);
    await expireIvr(String(call._id), live.routing.revision, callbacks);
    const after = await CallLog.findById(call._id);
    expect(after.status).toBe('in-progress');
    expect(after.routing.stage).toBe(live.routing.stage);
    expect(missed).not.toHaveBeenCalled();
    expect(telnyx.playMissedAndHangup).not.toHaveBeenCalled();
  });
  it('an untagged answer on the customer line, or before anyone takes the call, does not count', async () => {
    const ringing = await select('1');
    await comm.handleCallAnswered({ call_session_id: ringing.providerCallSessionId, call_control_id: 'someone-else', client_state: null });
    expect((await CallLog.findById(ringing._id)).status).toBe('ringing');
    await comm.claimInboundCall({ callId: String(ringing._id), orgId, user: { userId: crmIds[1] } });
    await comm.handleCallAnswered({ call_session_id: ringing.providerCallSessionId, call_control_id: ringing.providerCallControlId, client_state: null });
    expect((await CallLog.findById(ringing._id)).status).toBe('answering');
  });
  it('a voicemail greeting saved in the recording settings replaces the standard one, and a Spanish menu choice records the voicemail in Spanish', async () => {
    await CallRecordingSettings.updateOne({ organizationId: orgId }, { $set: { voicemailGreeting: 'Gracias por llamar. Please leave a message after the tone.' } }, { upsert: true });
    try {
      const call = await select('1');
      await CallLog.updateOne({ _id: call._id }, { $set: { 'recordingCorrelation.connectionId': 'voice-app', 'recordingCorrelation.customerLegId': 'customer-leg', 'routing.selectedLabel': 'Spanish' } });
      for (let i = 0; i < 3 && (await CallLog.findById(call._id)).status !== 'missed'; i++) {
        await CallLog.updateOne({ _id: call._id }, { $set: { 'routing.deadline': new Date(Date.now() - 1000) } });
        await comm.recoverPendingIvrCalls(orgId);
      }
      const greeting: any = (telnyx.speakIvr as jest.Mock).mock.calls.find(([id, , state]) => id === call.providerCallControlId && state?.kind === 'voicemail-greeting');
      expect(greeting?.[1]).toBe('Gracias por llamar. Please leave a message after the tone.');
      await comm.handleSpeakEnded({ call_control_id: call.providerCallControlId, client_state: Buffer.from(JSON.stringify(greeting[2])).toString('base64'), status: 'completed' });
      expect(telnyx.recordingCommand).toHaveBeenCalledWith(call.providerCallControlId, 'start', expect.stringMatching(/^voicemail-start-/), expect.objectContaining({ play_beep: true, transcription_language: 'es-US' }));
    } finally {
      await CallRecordingSettings.deleteOne({ organizationId: orgId });
    }
  });
  it('when nobody answers, the operator invites a voicemail, then records up to 2 minutes after a beep for the people the call rang', async () => {
    const call = await select('1');
    await CallLog.updateOne({ _id: call._id }, { $set: { 'recordingCorrelation.connectionId': 'voice-app', 'recordingCorrelation.customerLegId': 'customer-leg' } });
    for (let i = 0; i < 3 && (await CallLog.findById(call._id)).status !== 'missed'; i++) {
      await CallLog.updateOne({ _id: call._id }, { $set: { 'routing.deadline': new Date(Date.now() - 1000) } });
      await comm.recoverPendingIvrCalls(orgId);
    }
    const missedCall: any = await CallLog.findById(call._id);
    expect(missedCall.status).toBe('missed');
    const greeting: any = (telnyx.speakIvr as jest.Mock).mock.calls.find(([id, , state]) => id === call.providerCallControlId && state?.kind === 'voicemail-greeting');
    expect(greeting?.[1]).toMatch(/busy right now\. Please leave a message after the tone/);
    expect(telnyx.playMissedAndHangup).not.toHaveBeenCalled();
    expect(telnyx.sendSms).toHaveBeenCalledTimes(1);
    expect(telnyx.recordingCommand).not.toHaveBeenCalled();
    const ended = { call_control_id: call.providerCallControlId, client_state: Buffer.from(JSON.stringify(greeting[2])).toString('base64'), status: 'completed' };
    await comm.handleSpeakEnded(ended);
    await comm.handleSpeakEnded(ended);
    expect(telnyx.recordingCommand).toHaveBeenCalledTimes(1);
    expect(telnyx.recordingCommand).toHaveBeenCalledWith(call.providerCallControlId, 'start', expect.stringMatching(/^voicemail-start-/), expect.objectContaining({ play_beep: true, max_length: 120, channels: 'single' }));
    const voicemail: any = await CallRecording.findOne({ callLogId: call._id });
    expect(voicemail).toMatchObject({ kind: 'voicemail', state: 'recording', legId: 'customer-leg', openToAllStaff: false });
    expect(voicemail.listenerIds.length).toBeGreaterThan(0);
    expect(voicemail.listenerIds).toEqual(expect.arrayContaining(missedCall.routing.notifiedIds.map(String)));
    expect(telnyx.hangupCall).not.toHaveBeenCalledWith(call.providerCallControlId);
    await CallRecording.deleteMany({ callLogId: call._id });
  });
  it('a caller who hangs up during the voicemail greeting leaves no recording', async () => {
    const call = await select('1');
    await CallLog.updateOne({ _id: call._id }, { $set: { status: 'missed', endedAt: new Date(), 'recordingCorrelation.connectionId': 'voice-app', 'recordingCorrelation.customerLegId': 'customer-leg' } });
    const interrupted = { call_control_id: call.providerCallControlId, client_state: Buffer.from(JSON.stringify({ kind: 'voicemail-greeting', callLogId: String(call._id), revision: call.routing.revision })).toString('base64'), status: 'call_hangup' };
    await comm.handleSpeakEnded(interrupted);
    expect(telnyx.recordingCommand).not.toHaveBeenCalled();
    expect(await CallRecording.countDocuments({ callLogId: call._id })).toBe(0);
  });
  it('a caller who gives up in the menu or while it rings is a missed call: one text back, the missed-call notice, no voicemail', async () => {
    const { notifyOrgAdmins } = jest.requireMock('../src/utils/safeNotification');
    const hangup = (call: any) => ({ call_session_id: call.providerCallSessionId, call_control_id: call.providerCallControlId, hangup_cause: 'normal_clearing' });
    const greetings = () => (telnyx.speakIvr as jest.Mock).mock.calls.filter(([, , state]) => state?.kind === 'voicemail-greeting').length;
    const inMenu = await freshCall();
    await CallLog.updateOne({ _id: inMenu._id }, { $set: { startedAt: new Date(Date.now() - 15000) } });
    await Promise.all([comm.handleCallHangup(hangup(inMenu)), comm.handleCallHangup(hangup(inMenu))]);
    const gaveUp = await CallLog.findById(inMenu._id);
    expect(gaveUp.status).toBe('missed'); expect(gaveUp.abandonedAt).toBeTruthy(); expect(gaveUp.routing.stage).toBe('terminal');
    expect(gaveUp.textBackSentAt).toBeTruthy();
    expect(telnyx.sendSms).toHaveBeenCalledTimes(1);
    expect(notifyOrgAdmins).toHaveBeenCalledWith(orgId, 'missed_call', expect.any(String), expect.any(String), expect.objectContaining({ callId: String(inMenu._id) }));
    const ringing = await select('1');
    await CallLog.updateOne({ _id: ringing._id }, { $set: { startedAt: new Date(Date.now() - 40000) } });
    await comm.handleCallHangup(hangup(ringing));
    expect((await CallLog.findById(ringing._id)).status).toBe('missed');
    expect(telnyx.sendSms).toHaveBeenCalledTimes(2);
    const quick = await freshCall();
    await comm.handleCallHangup(hangup(quick));
    const ended = await CallLog.findById(quick._id);
    expect(ended.status).toBe('canceled'); expect(ended.abandonedAt).toBeFalsy();
    expect(telnyx.sendSms).toHaveBeenCalledTimes(2);
    expect(greetings()).toBe(0);
    expect(telnyx.answerCall).toHaveBeenCalledTimes(3);
  });
  it('invalid/no input replays once then routes to Reception, ignoring repeated delivery', async () => {
    const call = await freshCall(); const invalid = gather(call, '9');
    await Promise.all([handleIvrGather(invalid, callbacks), handleIvrGather(invalid, callbacks)]);
    const retried = await CallLog.findById(call._id); expect(retried.routing.attempts).toBe(1);
    expect(telnyx.gatherIvr).toHaveBeenCalledTimes(2);
    await handleIvrGather(gather(retried, ''), callbacks);
    expect((await CallLog.findById(call._id)).routing.stage).toBe('reception');
  });
  it('selected timeout goes to Reception; final timeout invokes missed only once', async () => {
    const call = await select('1');
    await expireIvr(String(call._id), call.routing.revision, callbacks);
    const reception = await CallLog.findById(call._id); expect(reception.routing.stage).toBe('reception');
    await Promise.all([expireIvr(String(call._id), reception.routing.revision, callbacks), expireIvr(String(call._id), reception.routing.revision, callbacks)]);
    expect((await CallLog.findById(call._id)).status).toBe('missed'); expect(missed).toHaveBeenCalledTimes(1);
  });
  it('all-org fallback requires opt-in and follows Reception', async () => {
    const original = config; config = { ...config, allOrgFallback: true };
    try {
      const call = await select('0'); await expireIvr(String(call._id), call.routing.revision, callbacks);
      const fallback = await CallLog.findById(call._id);
      expect(fallback.routing.stage).toBe('all-org'); expect(fallback.routing.allOrg).toBe(true);
      const outsider = await request(app).get('/ringing').set('x-user', crmIds[5]);
      expect(outsider.body.data.items.map((item: any) => item._id)).toContain(String(call._id));
    } finally { config = original; }
  });
  it('falls back when a selected group becomes inactive', async () => {
    const call = await freshCall(); await CrmLeadGroup.updateOne({ _id: groupIds[3] }, { $set: { isActive: false } });
    try {
      await handleIvrGather(gather(call, '3'), callbacks);
      expect((await CallLog.findById(call._id)).routing.stage).toBe('reception');
    } finally { await CrmLeadGroup.updateOne({ _id: groupIds[3] }, { $set: { isActive: true } }); }
  });
  it('recovers persisted expired deadlines after losing the in-memory timer', async () => {
    const call = await select('4'); clearIvrTimer(String(call._id));
    await CallLog.updateOne({ _id: call._id }, { $set: { 'routing.deadline': new Date(Date.now() - 1000) } });
    await recoverIvrCalls(callbacks, orgId);
    expect((await CallLog.findById(call._id)).routing.stage).toBe('reception');
  });
  it('preserves legacy ringing if answer or initial gather cannot initialize safely', async () => {
    (telnyx.answerCall as jest.Mock).mockRejectedValueOnce(new Error('answer timeout'));
    const failedAnswer = await freshCall();
    expect(failedAnswer.routing.allOrg).toBe(true); expect(failedAnswer.status).toBe('ringing');
    (telnyx.gatherIvr as jest.Mock).mockRejectedValueOnce(new Error('gather timeout'));
    const failedGather = await freshCall();
    expect(failedGather.routing.allOrg).toBe(true); expect(failedGather.status).toBe('ringing');
  });
  it('creates and links a new inbound Lead before DTMF, then applies the selected location', async () => {
    await CallRoutingConfig.create({ ...config, organizationId: orgId, updatedBy: crmIds[0] });
    try {
      const phone = `+1801${String(now).slice(-7)}`;
      const payload = { direction: 'incoming', call_control_id: `new-lead-${now}`, call_session_id: `new-lead-session-${now}`, from: phone, to: config.inboundNumber };
      await comm.handleCallInitiated(payload);
      const initiated = await CallLog.findOne({ orgId, providerCallControlId: payload.call_control_id });
      await comm.handleCallAnswered({ call_control_id: payload.call_control_id, call_session_id: payload.call_session_id, client_state: tag('ivr-customer', initiated) });
      const call = await CallLog.findOne({ orgId, providerCallControlId: payload.call_control_id });
      expect(call.status).toBe('ivr'); expect(call.leadId).toBeTruthy();
      const lead = await Lead.findById(call.leadId); expect(lead.phone).toBe(phone);
      const conversation = await Conversation.findById(call.conversationId); expect(String(conversation.leadId)).toBe(String(lead._id));
      await comm.handleCallGatherEnded(gather(call, '1'));
      expect((await Lead.findById(lead._id)).location).toBe('Orem');
    } finally { await CallRoutingConfig.deleteMany({ organizationId: orgId }); }
  });
  it('saves admin config; rejects non-admin, foreign groups, loops and external activation', async () => {
    expect((await request(app).get('/configs').set('x-role', 'employee')).status).toBe(403);
    expect((await request(app).post('/configs').set('x-role', 'manager').send(config)).status).toBe(403);
    const response = await request(app).post('/configs').send(config); expect(response.status).toBe(200);
    expect(response.body.data.enabled).toBe(true);
    const id = response.body.data._id;
    for (const destination of [config.mainNumber, config.inboundNumber, '+18015550999']) {
      const bad = { ...config, options: config.options.map(option => ({ ...option, externalDestination: destination })) };
      expect((await request(app).put(`/configs/${id}`).send(bad)).status).toBe(400);
    }
    expect((await request(app).put(`/configs/${id}`).send({ ...config, externalTransferEnabled: true })).status).toBe(400);
    expect((await getInboundRoutingConfig(config.inboundNumber))?.orgId).toBe(orgId);
    await CallRoutingConfig.updateOne({ _id: id }, { $set: { enabled: false } });
    expect(await getInboundRoutingConfig(config.inboundNumber)).toBeNull();
    await CallRoutingConfig.deleteOne({ _id: id });
  });
  it('duplicate inbound/gather webhooks create one CallLog and select one route', async () => {
    await CallRoutingConfig.create({ ...config, organizationId: orgId, updatedBy: crmIds[0] });
    const control = `dedup-${now}`;
    const payload = { direction: 'incoming', call_control_id: control, call_session_id: `dedup-session-${now}`, from: '+18015550777', to: config.inboundNumber };
    await Lead.create({ organizationId: orgId, createdBy: userIds[0], firstName: 'Duplicate', phone: payload.from, channel: 'phone', source: 'Phone Call' });
    await Promise.all([comm.handleCallInitiated(payload), comm.handleCallInitiated(payload)]);
    expect(await CallLog.countDocuments({ orgId, providerCallControlId: control })).toBe(1);
    expect(telnyx.answerCall).toHaveBeenCalledTimes(1);
    const initiated = await CallLog.findOne({ orgId, providerCallControlId: control });
    await comm.handleCallAnswered({ call_control_id: control, call_session_id: payload.call_session_id, client_state: tag('ivr-customer', initiated) });
    const call = await CallLog.findOne({ orgId, providerCallControlId: control });
    const event = gather(call, '2'); await Promise.all([comm.handleCallGatherEnded(event), comm.handleCallGatherEnded(event)]);
    const selected = await CallLog.findById(call._id);
    expect(selected.routing.selectedDigit).toBe('2'); expect(selected.routing.history.filter((entry: any) => entry.reason === 'digit-selected')).toHaveLength(1);
    await comm.recoverPendingIvrCalls(orgId);
    await CallLog.updateOne({ _id: call._id }, { $set: { 'routing.deadline': new Date(Date.now() - 1000) } });
    await comm.recoverPendingIvrCalls(orgId);
    await CallLog.updateOne({ _id: call._id }, { $set: { 'routing.deadline': new Date(Date.now() - 1000) } });
    await Promise.all([comm.recoverPendingIvrCalls(orgId), comm.recoverPendingIvrCalls(orgId)]);
    expect((await CallLog.findById(call._id)).textBackSentAt).toBeTruthy();
    expect(telnyx.sendSms).toHaveBeenCalledTimes(1);
    await comm.handleCallHangup({ call_session_id: call.providerCallSessionId, call_control_id: control, hangup_cause: 'normal_clearing' });
    expect(telnyx.sendSms).toHaveBeenCalledTimes(1);
    await comm.handleSpeakEnded({ call_control_id: control, client_state: tag('ivr-missed', await CallLog.findById(call._id)) });
    expect(telnyx.hangupCall).toHaveBeenCalledWith(control);
    await CallRoutingConfig.deleteMany({ organizationId: orgId });
  });
  it('missing, disabled and invalid configs leave inbound calling on legacy ringing', async () => {
    for (const mode of ['missing', 'disabled', 'invalid']) {
      const number = mode === 'missing' ? '+18015550999' : `+1801${String(now).slice(-6)}${mode === 'disabled' ? '2' : '3'}`;
      if (mode !== 'missing') await CallRoutingConfig.create({ ...config, organizationId: orgId, updatedBy: crmIds[0], inboundNumber: number, enabled: mode === 'invalid', ...(mode === 'invalid' ? { receptionGroupId: null } : {}) });
      const payload = { direction: 'incoming', call_control_id: `legacy-${now}-${mode}`, call_session_id: `legacy-session-${now}-${mode}`, from: `+18015550${mode === 'missing' ? '201' : mode === 'disabled' ? '202' : '203'}`, to: number };
      await Lead.create({ organizationId: orgId, createdBy: userIds[0], firstName: 'Legacy', phone: payload.from, channel: 'phone', source: 'Phone Call' });
      if (mode !== 'missing') process.env.COMM_ORG_ID = otherOrgId;
      await comm.handleCallInitiated(payload);
      const call = await CallLog.findOne({ orgId, providerCallControlId: payload.call_control_id });
      expect(call.status).toBe('ringing'); expect(call.routing).toBeUndefined();
      expect(String(call.orgId)).toBe(orgId);
      process.env.COMM_ORG_ID = orgId;
      await comm.handleCallHangup({ call_session_id: payload.call_session_id, call_control_id: payload.call_control_id, hangup_cause: 'normal_clearing' });
    }
    expect(telnyx.gatherIvr).not.toHaveBeenCalled();
  });
});

describe('Phase 97: the recording notice no longer hangs up a call that was answered', () => {
  it('the notice ending on the rep line, the browser line or the other side of a connected call does not hang up', async () => {
    const answered = await select('1');
    const agentLeg = `agent-${answered._id}`;
    await CallLog.updateOne({ _id: answered._id }, { $set: { status: 'in-progress', agentLegCallControlId: agentLeg, answeredAt: new Date() } });
    await comm.handleSpeakEnded({ call_control_id: agentLeg, call_session_id: answered.providerCallSessionId, client_state: tag('agent-leg', answered), status: 'completed' });
    await comm.handleSpeakEnded({ call_control_id: `browser-${answered._id}`, call_session_id: answered.providerCallSessionId, status: 'completed' });
    const outbound = await CallLog.create({ orgId, direction: 'outbound', from: config.inboundNumber, to: '+18015559901', status: 'in-progress',
      providerCallControlId: `out-${now}-${++serial}`, providerCallSessionId: `out-session-${now}-${serial}` });
    const outboundTag = Buffer.from(JSON.stringify({ kind: 'recording-outbound', callLogId: String(outbound._id) })).toString('base64');
    await comm.handleSpeakEnded({ call_control_id: `out-browser-${serial}`, call_session_id: outbound.providerCallSessionId, client_state: outboundTag, status: 'completed' });
    await comm.handleSpeakEnded({ call_control_id: `out-browser-plain-${serial}`, call_session_id: outbound.providerCallSessionId, status: 'completed' });
    await comm.handleSpeakEnded({ call_control_id: outbound.providerCallControlId, call_session_id: outbound.providerCallSessionId, status: 'completed' });
    await comm.handleSpeakEnded({ call_control_id: agentLeg, client_state: tag('agent-leg', answered), status: 'completed' });
    await comm.handleSpeakEnded({ call_control_id: `out-browser-nosession-${serial}`, client_state: outboundTag, status: 'completed' });
    await comm.handleSpeakEnded({ call_control_id: outbound.providerCallControlId, status: 'completed' });
    expect(telnyx.hangupCall).not.toHaveBeenCalled();
    expect((await CallLog.findById(answered._id)).status).toBe('in-progress');
  });

  it('the missed-call message and a call with no dealership still hang up after speaking', async () => {
    const missedCall = await CallLog.create({ orgId, direction: 'inbound', from: '+18015559902', to: config.inboundNumber, status: 'missed',
      providerCallControlId: `missed-${now}-${++serial}`, providerCallSessionId: `missed-session-${now}-${serial}` });
    await comm.handleSpeakEnded({ call_control_id: missedCall.providerCallControlId, call_session_id: missedCall.providerCallSessionId, status: 'completed' });
    expect(telnyx.hangupCall).toHaveBeenCalledWith(missedCall.providerCallControlId);
    (telnyx.hangupCall as jest.Mock).mockClear();
    await comm.handleSpeakEnded({ call_control_id: missedCall.providerCallControlId, call_session_id: missedCall.providerCallSessionId, client_state: tag('agent-leg', missedCall), status: 'completed' });
    expect(telnyx.hangupCall).toHaveBeenCalledWith(missedCall.providerCallControlId);
    const refused = `refused-${now}-${++serial}`;
    await comm.handleSpeakEnded({ call_control_id: refused, call_session_id: `refused-session-${now}-${serial}`, status: 'completed' });
    expect(telnyx.hangupCall).toHaveBeenCalledWith(refused);
    const ended = await CallLog.create({ orgId, direction: 'outbound', from: config.inboundNumber, to: '+18015559903', status: 'completed',
      providerCallControlId: `ended-${now}-${++serial}`, providerCallSessionId: `ended-session-${now}-${serial}` });
    await comm.handleSpeakEnded({ call_control_id: `ended-other-${serial}`, call_session_id: ended.providerCallSessionId, status: 'completed' });
    expect(telnyx.hangupCall).toHaveBeenCalledWith(`ended-other-${serial}`);
  });
});

describe('Phase 88: answering a call can no longer be cut off by the ring timer, and each tab gets its own phone line', () => {
  it('pressing Answer starts a new answer window, so the old ring timer and the sweep cannot cut the call', async () => {
    const call = await select('1');
    const before = call.routing.revision;
    const claimedAt = Date.now();
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    expect(claimed.status).toBe('answering');
    expect(claimed.routing.revision).toBe(before + 1);
    expect(claimed.routing.stage).toBe('selected');
    expect(new Date(claimed.routing.deadline).getTime()).toBeGreaterThanOrEqual(claimedAt + 20_000);
    expect(claimed.routing.history[claimed.routing.history.length - 1]).toMatchObject({ stage: 'selected', reason: 'agent-answering' });
    expect((telnyx.transferToAgent as jest.Mock).mock.calls[0][2]).toMatchObject({ kind: 'agent-leg', revision: before + 1 });
    await expireIvr(String(call._id), before, callbacks);
    await recoverIvrCalls(callbacks, orgId);
    expect((await CallLog.findById(call._id)).status).toBe('answering');
    expect(telnyx.hangupCall).not.toHaveBeenCalled();
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent-new', client_state: tag('agent-leg', claimed) });
    expect((await CallLog.findById(call._id)).status).toBe('in-progress');
  });

  it('if the employee line never picks up, the call moves on when the answer window ends, and says why', async () => {
    const call = await select('1');
    await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await CallLog.updateOne({ _id: call._id }, { $set: { 'routing.deadline': new Date(Date.now() - 1000) } });
    await recoverIvrCalls(callbacks, orgId);
    const moved = await CallLog.findById(call._id);
    expect(moved.status).toBe('ringing');
    expect(moved.routing.stage).toBe('reception');
    expect(moved.routing.history.some((entry: any) => entry.reason === 'answer-timeout')).toBe(true);
  });

  it('when the employee line is declined before it connects, the call moves on and the reason is saved', async () => {
    const call = await select('1');
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await comm.handleCallHangup({ call_session_id: `agent-session-${now}`, call_control_id: 'agent-busy', client_state: tag('agent-leg', claimed), hangup_cause: 'user_busy' });
    const moved = await CallLog.findById(call._id);
    expect(moved.routing.stage).toBe('reception');
    expect(moved.routing.history.some((entry: any) => entry.reason === 'agent-failed:user_busy')).toBe(true);
  });

  it('the browser can confirm the pick-up once, only for its own claim and the current round', async () => {
    const call = await select('1');
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    const round = claimed.routing.revision;
    expect(await comm.confirmBrowserAnswered({ callId: String(call._id), orgId, user: { userId: crmIds[2] }, revision: round })).toBeNull();
    expect(await comm.confirmBrowserAnswered({ callId: String(call._id), orgId, user: { userId: crmIds[1] }, revision: round - 1 })).toBeNull();
    expect((await CallLog.findById(call._id)).status).toBe('answering');
    const live = await comm.confirmBrowserAnswered({ callId: String(call._id), orgId, user: { userId: crmIds[1] }, revision: round });
    expect(live?.status).toBe('in-progress');
    expect(live?.routing.deadline).toBeNull();
    expect(await comm.confirmBrowserAnswered({ callId: String(call._id), orgId, user: { userId: crmIds[1] }, revision: round })).toBeNull();
    await expireIvr(String(call._id), round, callbacks);
    expect((await CallLog.findById(call._id)).status).toBe('in-progress');
  });

  it('each browser tab gets its own phone line, reused on its next login, and the call goes to the tab that answered', async () => {
    const created = telnyx.createTelephonyCredential as jest.Mock;
    created.mockImplementation(async () => ({ id: `cred-${now}-${++serial}`, sip_username: `tabsip${serial}` }));
    const browser = `b${now}tabs`;
    const first = await comm.getRtcToken({ userId: crmIds[1] }, `${browser}:0`);
    const second = await comm.getRtcToken({ userId: crmIds[1] }, `${browser}:1`);
    const again = await comm.getRtcToken({ userId: crmIds[1] }, `${browser}:0`);
    expect(first.tabKey).toBe(`${browser}:0`);
    expect(second.sipUsername).not.toBe(first.sipUsername);
    expect(again.sipUsername).toBe(first.sipUsername);
    expect(created).toHaveBeenCalledTimes(2);
    expect(await TelephonyTabCredential.countDocuments({ userId: crmIds[1], browserId: browser })).toBe(2);
    const call = await select('1');
    await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] }, tabKey: `${browser}:1` });
    expect((telnyx.transferToAgent as jest.Mock).mock.calls[0][1]).toBe(second.sipUsername);
  });

  it('a tab whose phone line is gone is told to reconnect without taking the call, and older pages still use the shared line', async () => {
    const call = await select('1');
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] }, tabKey: `g${now}gone:3` })).rejects.toMatchObject({ statusCode: 428 });
    const still = await CallLog.findById(call._id);
    expect(still.status).toBe('ringing');
    expect(still.routing.revision).toBe(call.routing.revision);
    expect(telnyx.transferToAgent).not.toHaveBeenCalled();
    await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    expect((telnyx.transferToAgent as jest.Mock).mock.calls[0][1]).toBe('test-1');
  });

  it('two logins racing for the same tab keep one phone line and delete the extra one', async () => {
    await TelephonyTabCredential.init();
    const created = telnyx.createTelephonyCredential as jest.Mock;
    created.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { id: `race-${now}-${++serial}`, sip_username: `racesip${serial}` };
    });
    const key = `r${now}race:2`;
    const [a, b] = await Promise.all([comm.getRtcToken({ userId: crmIds[2] }, key), comm.getRtcToken({ userId: crmIds[2] }, key)]);
    expect(a.sipUsername).toBe(b.sipUsername);
    expect(a.tabKey).toBe(key);
    expect(await TelephonyTabCredential.countDocuments({ userId: crmIds[2], browserId: key.split(':')[0] })).toBe(1);
    expect(created).toHaveBeenCalledTimes(2);
    expect(telnyx.deleteTelephonyCredential).toHaveBeenCalledTimes(1);
  });

  it('if a tab phone line cannot be made, the login falls back to the shared line', async () => {
    (telnyx.createTelephonyCredential as jest.Mock).mockRejectedValueOnce(new Error('phone service down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await comm.getRtcToken({ userId: crmIds[3] }, `f${now}fall:0`);
    expect(result.tabKey).toBeNull();
    expect(result.sipUsername).toBe('test-3');
  });

  it('cleanup removes only tab phone lines unused for two days, keeps one it could not remove, and never touches shared lines', async () => {
    const browser = `c${now}clean`;
    const old = new Date(Date.now() - 49 * 60 * 60 * 1000);
    await TelephonyTabCredential.create([
      { userId: crmIds[4], browserId: browser, slot: 0, credentialId: `old-${now}`, sipUsername: 'oldsip', lastTokenAt: old },
      { userId: crmIds[4], browserId: browser, slot: 1, credentialId: `new-${now}`, sipUsername: 'newsip', lastTokenAt: new Date() },
      { userId: crmIds[4], browserId: browser, slot: 2, credentialId: `stuck-${now}`, sipUsername: 'stucksip', lastTokenAt: old },
    ]);
    const rowGoneFirst: boolean[] = [];
    (telnyx.deleteTelephonyCredential as jest.Mock).mockImplementation(async (id: string) => {
      rowGoneFirst.push(!(await TelephonyTabCredential.exists({ credentialId: id })));
      if (id === `stuck-${now}`) throw new Error('phone service down');
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await comm.cleanupIdleTabCredentials()).toBeGreaterThanOrEqual(1);
    expect(rowGoneFirst.length).toBeGreaterThanOrEqual(2);
    expect(rowGoneFirst.every(Boolean)).toBe(true);
    expect(await TelephonyTabCredential.exists({ credentialId: `old-${now}` })).toBeNull();
    expect(await TelephonyTabCredential.exists({ credentialId: `new-${now}` })).toBeTruthy();
    expect(await TelephonyTabCredential.exists({ credentialId: `stuck-${now}` })).toBeTruthy();
    expect(telnyx.deleteTelephonyCredential).not.toHaveBeenCalledWith(`new-${now}`);
    expect(await TelephonyCredential.countDocuments({ userId: crmIds[4] })).toBe(1);
  });

  it('a late Telnyx message for the rep line after the browser said "connected" records the line instead of hanging up', async () => {
    const call = await select('1');
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await comm.confirmBrowserAnswered({ callId: String(call._id), orgId, user: { userId: crmIds[1] }, revision: claimed.routing.revision });
    await comm.handleCallInitiated({ direction: 'outgoing', call_session_id: call.providerCallSessionId, call_control_id: 'agent-late', client_state: tag('agent-leg', claimed) });
    expect(telnyx.hangupCall).not.toHaveBeenCalled();
    const live = await CallLog.findById(call._id);
    expect(live.status).toBe('in-progress');
    expect(live.agentLegCallControlId).toBe('agent-late');
    await comm.handleCallInitiated({ direction: 'outgoing', call_session_id: call.providerCallSessionId, call_control_id: 'agent-stray', client_state: tag('agent-leg', claimed) });
    expect(telnyx.hangupCall).toHaveBeenCalledWith('agent-stray');

    const second = await select('1');
    const taken = await comm.claimInboundCall({ callId: String(second._id), orgId, user: { userId: crmIds[1] } });
    await comm.confirmBrowserAnswered({ callId: String(second._id), orgId, user: { userId: crmIds[1] }, revision: taken.routing.revision });
    await comm.handleCallAnswered({ call_session_id: second.providerCallSessionId, call_control_id: 'agent-answered-late', client_state: tag('agent-leg', taken) });
    const after = await CallLog.findById(second._id);
    expect(after.status).toBe('in-progress');
    expect(after.agentLegCallControlId).toBe('agent-answered-late');
  });

  it('at the last stage, a failed answer is saved with its reason', async () => {
    const call = await select('0');
    expect(call.routing.stage).toBe('reception');
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[0] } });
    await comm.handleCallHangup({ call_session_id: `busy-${now}`, call_control_id: 'agent-busy-last', client_state: tag('agent-leg', claimed), hangup_cause: 'user_busy' });
    const ended = await CallLog.findById(call._id);
    expect(ended.status).toBe('missed');
    expect(ended.routing.history.some((entry: any) => entry.reason === 'agent-failed:user_busy')).toBe(true);
  });

  it('the Answer response says which tab line the call went to', async () => {
    (telnyx.createTelephonyCredential as jest.Mock).mockImplementation(async () => ({ id: `echo-${now}-${++serial}`, sip_username: `echosip${serial}` }));
    const key = `e${now}echo:4`;
    await comm.getRtcToken({ userId: crmIds[1] }, key);
    const call = await select('1');
    const res = await request(app).post(`/claim/${call._id}`).set('x-user', crmIds[1]).send({ tabKey: key });
    expect(res.status).toBe(200);
    expect(res.body.data.tabKey).toBe(key);
    const shared = await select('1');
    const plain = await request(app).post(`/claim/${shared._id}`).set('x-user', crmIds[1]).send({});
    expect(plain.status).toBe(200);
    expect(plain.body.data.tabKey).toBeNull();
  });

  it('a rep keeps at most 12 tab phone lines; the oldest one is removed to make room', async () => {
    const browser = `k${now}cap`;
    const base = Date.now() - 60 * 60 * 1000;
    await TelephonyTabCredential.create(Array.from({ length: 12 }, (_, i) => ({
      userId: crmIds[5], browserId: `${browser}${String(i).padStart(2, '0')}`, slot: 0, credentialId: `cap-${now}-${i}`, sipUsername: `capsip${i}`, lastTokenAt: new Date(base + i * 1000),
    })));
    (telnyx.createTelephonyCredential as jest.Mock).mockImplementation(async () => ({ id: `capnew-${now}`, sip_username: 'capnewsip' }));
    (telnyx.deleteTelephonyCredential as jest.Mock).mockReset().mockResolvedValue(undefined);
    const result = await comm.getRtcToken({ userId: crmIds[5] }, `${browser}new:0`);
    expect(result.tabKey).toBe(`${browser}new:0`);
    expect(await TelephonyTabCredential.countDocuments({ userId: crmIds[5] })).toBe(12);
    expect(telnyx.deleteTelephonyCredential).toHaveBeenCalledTimes(1);
    expect(telnyx.deleteTelephonyCredential).toHaveBeenCalledWith(`cap-${now}-0`);
  });

  it('when a tab line cannot give a login, it is removed from Telnyx too and the shared line is used', async () => {
    (telnyx.createTelephonyCredential as jest.Mock).mockImplementation(async () => ({ id: `tok-${now}`, sip_username: 'toksip' }));
    (telnyx.deleteTelephonyCredential as jest.Mock).mockReset().mockResolvedValue(undefined);
    (telnyx.createRtcLoginToken as jest.Mock).mockRejectedValueOnce(new Error('token service down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await comm.getRtcToken({ userId: crmIds[3] }, `t${now}tok:1`);
    expect(result.tabKey).toBeNull();
    expect(result.sipUsername).toBe('test-3');
    expect(telnyx.deleteTelephonyCredential).toHaveBeenCalledWith(`tok-${now}`);
    expect(await TelephonyTabCredential.exists({ credentialId: `tok-${now}` })).toBeNull();
  });

  it('answering in the browser after a failed phone answer marks it as a browser answer, so the call can still be recorded', async () => {
    const call = await select('1');
    await CallLog.updateOne({ _id: call._id }, { $set: { answeredVia: 'phone' } });
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    expect(claimed.answeredVia).toBe('browser');
  });
});

describe('Phase 92: calls that are already talking stay connected, and a caller who is gone does not ring anyone', () => {
  async function claimWithLeg(leg: string) {
    const call = await select('1');
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await comm.handleCallInitiated({ direction: 'outgoing', call_control_id: leg, call_session_id: `agent-${leg}`, client_state: tag('agent-leg', claimed) });
    return { call, claimed };
  }

  it('when both "answered" messages are lost, the server sees the rep line answered and keeps the call instead of moving it on', async () => {
    const { call } = await claimWithLeg('agent-live');
    const pickedUpAt = new Date(Date.now() - 25_000);
    await CallLog.updateOne(
      { _id: call._id },
      { $set: { 'recordingCorrelation.answerControlId': 'agent-live', 'routing.deadline': new Date(Date.now() - 1000), 'routing.history.$[picked].at': pickedUpAt } },
      { arrayFilters: [{ 'picked.reason': 'agent-answering' }] },
    );
    await comm.recoverPendingIvrCalls(orgId);
    const kept = await CallLog.findById(call._id);
    expect(kept.status).toBe('in-progress');
    expect(kept.answeredAt.getTime()).toBe(pickedUpAt.getTime());
    expect(kept.routing.deadline).toBeNull();
    expect(kept.routing.stage).toBe('selected');
    expect(kept.routing.history.some((entry: any) => entry.reason === 'answer-confirmed-late')).toBe(true);
    expect(kept.routing.history.some((entry: any) => entry.reason === 'answer-timeout')).toBe(false);
    expect(telnyx.hangupCall).not.toHaveBeenCalledWith('agent-live');
    expect(telnyx.sendSms).not.toHaveBeenCalled();
  });

  it('without proof from the current rep line, the call still moves on when the answer window ends', async () => {
    const { call } = await claimWithLeg('agent-now');
    await CallLog.updateOne({ _id: call._id }, { $set: { 'recordingCorrelation.answerControlId': 'agent-from-an-older-round', 'routing.deadline': new Date(Date.now() - 1000) } });
    await comm.recoverPendingIvrCalls(orgId);
    const moved = await CallLog.findById(call._id);
    expect(moved.status).toBe('ringing');
    expect(moved.routing.stage).toBe('reception');
    expect(moved.routing.history.some((entry: any) => entry.reason === 'answer-timeout')).toBe(true);
    expect(telnyx.hangupCall).toHaveBeenCalledWith('agent-now');
  });

  it('a slow transfer reply does not drop the rep or move the call on; the rep line can still connect', async () => {
    const call = await select('1');
    (telnyx.transferToAgent as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    expect(claimed.status).toBe('answering');
    const waiting = await CallLog.findById(call._id);
    expect(waiting.status).toBe('answering');
    expect(waiting.routing.stage).toBe('selected');
    expect(waiting.routing.history.some((entry: any) => String(entry.reason).startsWith('agent-failed'))).toBe(false);
    expect((telnyx.transferToAgent as jest.Mock).mock.calls[0][2]).toMatchObject({ kind: 'agent-leg', revision: claimed.routing.revision });
    await comm.handleCallAnswered({ call_session_id: call.providerCallSessionId, call_control_id: 'agent-slow', client_state: tag('agent-leg', claimed) });
    expect((await CallLog.findById(call._id)).status).toBe('in-progress');
  });

  it('a hang-up from a different rep line does not move or end the call; only the line in use counts', async () => {
    const { call, claimed } = await claimWithLeg('agent-real');
    await comm.handleCallHangup({ call_session_id: 'agent-x', call_control_id: 'agent-stray', client_state: tag('agent-leg', claimed), hangup_cause: 'user_busy' });
    let current = await CallLog.findById(call._id);
    expect(current.status).toBe('answering');
    expect(current.routing.stage).toBe('selected');
    await comm.handleCallAnswered({ call_session_id: 'agent-x', call_control_id: 'agent-real', client_state: tag('agent-leg', claimed) });
    await comm.handleCallHangup({ call_session_id: 'agent-x', call_control_id: 'agent-stray', client_state: tag('agent-leg', claimed), hangup_cause: 'normal_clearing' });
    current = await CallLog.findById(call._id);
    expect(current.status).toBe('in-progress');
    await comm.handleCallHangup({ call_session_id: 'agent-x', call_control_id: 'agent-real', client_state: tag('agent-leg', claimed), hangup_cause: 'normal_clearing' });
    expect((await CallLog.findById(call._id)).status).toBe('completed');
  });

  it('a caller who hangs up before the call is saved ends quietly: no ringing and no text', async () => {
    await CallRoutingConfig.create({ ...config, organizationId: orgId, updatedBy: crmIds[0] });
    try {
      const control = `early-${now}`;
      const session = `early-session-${now}`;
      const hangup = comm.handleCallHangup({ call_control_id: control, call_session_id: session, hangup_cause: 'normal_clearing' });
      await comm.handleCallInitiated({ direction: 'incoming', call_control_id: control, call_session_id: session, from: '+18015550666', to: config.inboundNumber });
      await hangup;
      const call = await CallLog.findOne({ orgId, providerCallControlId: control });
      expect(call.status).toBe('canceled');
      expect(call.routing.stage).toBe('terminal');
      expect(mockGlobalEmit.mock.calls.some(([event]: any[]) => event === 'comm:call:incoming')).toBe(false);
      expect(mockEmit.mock.calls.some(([event]: any[]) => event === 'comm:call:incoming')).toBe(false);
      expect(telnyx.sendSms).not.toHaveBeenCalled();
    } finally {
      await CallRoutingConfig.deleteMany({ organizationId: orgId });
    }
  });

  it('when the caller is already gone as the menu answers, the call ends instead of ringing every employee', async () => {
    await CallRoutingConfig.create({ ...config, organizationId: orgId, updatedBy: crmIds[0] });
    try {
      const control = `gone-${now}`;
      (telnyx.answerCall as jest.Mock).mockRejectedValueOnce(new TelnyxError(422, [{ title: 'Call has already ended' }]));
      await comm.handleCallInitiated({ direction: 'incoming', call_control_id: control, call_session_id: `gone-session-${now}`, from: '+18015550665', to: config.inboundNumber });
      const call = await CallLog.findOne({ orgId, providerCallControlId: control });
      expect(call.status).toBe('canceled');
      expect(call.routing.allOrg).toBe(false);
      expect(call.routing.history.some((entry: any) => entry.reason === 'caller-gone')).toBe(true);
      expect(call.routing.history.some((entry: any) => entry.reason === 'legacy-initialization-fallback')).toBe(false);
      expect(telnyx.sendSms).not.toHaveBeenCalled();
    } finally {
      await CallRoutingConfig.deleteMany({ organizationId: orgId });
    }
  });

  it('a rep who tries to answer a call that moved on or ended is told what really happened', async () => {
    const call = await select('1');
    await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[2] } }))
      .rejects.toMatchObject({ statusCode: 409, message: 'Another teammate answered this call.' });
    await CallLog.updateOne({ _id: call._id }, { $set: { status: 'ivr' } });
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[2] } }))
      .rejects.toMatchObject({ statusCode: 409, message: 'This call moved to another group.' });
    await CallLog.updateOne({ _id: call._id }, { $set: { status: 'missed' } });
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[2] } }))
      .rejects.toMatchObject({ statusCode: 409, message: 'This call already ended.' });
  });

  it('the store the caller picks in the menu is saved on the call', async () => {
    const location = { _id: new mongoose.Types.ObjectId(), organizationId: orgId, code: `orem${String(now).slice(-5)}`, name: 'Orem', aliasKeys: ['orem'], status: 'active' };
    await CrmLocation.collection.insertOne(location as any);
    try {
      const call = await select('1');
      let saved: any = null;
      for (let i = 0; i < 50 && !saved?.locationCode; i += 1) {
        saved = await CallLog.findById(call._id).lean();
        if (!saved?.locationCode) await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(saved.locationCode).toBe(location.code);
      expect(saved.locationSource).toBe('menu');
      const other = await select('4');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await CallLog.findById(other._id).lean() as any).locationCode ?? null).toBeNull();
    } finally {
      await CrmLocation.deleteMany({ _id: location._id });
    }
  });

  it('if the caller hangs up while the answer is being confirmed but the rep line did answer, the call is completed with no missed-call text', async () => {
    const { call } = await claimWithLeg('agent-talked');
    await CallLog.updateOne({ _id: call._id }, { $set: { 'recordingCorrelation.answerControlId': 'agent-talked', startedAt: new Date(Date.now() - 20_000) } });
    await comm.handleCallHangup({ call_session_id: call.providerCallSessionId, call_control_id: call.providerCallControlId, hangup_cause: 'normal_clearing' });
    const done = await CallLog.findById(call._id);
    expect(done.status).toBe('completed');
    expect(done.abandonedAt ?? null).toBeNull();
    expect(done.answeredAt).toBeTruthy();
    expect(telnyx.sendSms).not.toHaveBeenCalled();
  });

  it('if the ring round changes just as a rep presses Answer, the answer is tried once more on the new round', async () => {
    const call = await select('1');
    jest.spyOn(CallLog, 'findOneAndUpdate').mockImplementationOnce((() => Promise.resolve(null)) as any);
    const claimed = await comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } });
    expect(claimed.status).toBe('answering');
    expect(claimed.routing.history.filter((entry: any) => entry.reason === 'agent-answering')).toHaveLength(1);
  });

  it('if the second try also misses while the call still rings, the rep is asked to try again instead of being told it ended', async () => {
    const call = await select('1');
    jest.spyOn(CallLog, 'findOneAndUpdate')
      .mockImplementationOnce((() => Promise.resolve(null)) as any)
      .mockImplementationOnce((() => Promise.resolve(null)) as any);
    await expect(comm.claimInboundCall({ callId: String(call._id), orgId, user: { userId: crmIds[1] } }))
      .rejects.toMatchObject({ statusCode: 425, message: 'This call just moved. Please try answering again.' });
  });
});
