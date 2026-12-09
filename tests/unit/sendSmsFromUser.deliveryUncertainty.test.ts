jest.mock('../../src/services/contactRestriction.service', () => ({
  ...jest.requireActual('../../src/services/contactRestriction.service'),
  resolveContactRestriction: jest.fn(async () => ({ status: 'allowed' })),
  checkContactForSend: jest.fn(async () => ({ status: 'allowed' })),
  assertContactAllowed: jest.fn(async () => undefined),
  authorizeWebchatReply: jest.fn(async () => ({ allowed: true, basis: 'not_restricted' })),
  assertWebchatReplyAllowed: jest.fn(async () => ({ allowed: true, basis: 'not_restricted' })),
  recordWebchatExceptionReply: jest.fn(async () => undefined),
  recordContactRestrictionAudit: jest.fn(async () => true),
  describeWebchatContactPolicy: jest.fn(async () => ({ restricted: false, lookupUnavailable: false, restrictedSince: null, windowMinutes: 30 })),
  isOrganizationAdmin: jest.fn(async () => false),
  protectPreviousContact: jest.fn(async () => ({})),
  releaseProtectedContacts: jest.fn(async () => undefined),
}));
const mockConvFindOneAndUpdate = jest.fn();
const mockConvUpdateOne = jest.fn().mockResolvedValue({});
const mockMessageCreate = jest.fn();
const mockMessageUpdateOne = jest.fn().mockResolvedValue({});
const mockMessageFindOneAndUpdate = jest.fn().mockResolvedValue(null);
const mockSendSms = jest.fn();
const mockGetSocketIO = jest.fn().mockReturnValue(null);
const mockFindUniqueCustomerByPhone = jest.fn().mockResolvedValue(null);

function makeMessageDoc(overrides: Partial<{ _id: any; status: string }> = {}) {
  const doc: any = {
    _id: overrides._id ?? 'msg-1',
    status: overrides.status ?? 'queued',
    providerMessageId: undefined,
    sentAt: undefined,
    errorDetail: undefined,
    toObject() {
      return { ...this };
    },
    save: jest.fn().mockImplementation(async function (this: any) {
      return this;
    }),
  };
  return doc;
}

jest.mock('../../src/models/communication.model', () => ({
  __esModule: true,
  Conversation: {
    findOneAndUpdate: mockConvFindOneAndUpdate,
    updateOne: mockConvUpdateOne,
  },
  CommunicationMessage: {
    create: mockMessageCreate,
    updateOne: mockMessageUpdateOne,
    findOneAndUpdate: mockMessageFindOneAndUpdate,
  },
  CallLog: { findOne: jest.fn(), findOneAndUpdate: jest.fn(), create: jest.fn() },
  TelephonyCredential: {},
}));
jest.mock('../../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550000',
  sendSms: mockSendSms,
}));
jest.mock('../../src/services/customerIdentity.service', () => ({
  findUniqueCustomerByPhone: mockFindUniqueCustomerByPhone,
}));
jest.mock('../../src/services/callRoutingConfig.service', () => ({
  getInboundRoutingConfig: jest.fn().mockResolvedValue(null),
  getConfiguredInboundOrganization: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../src/utils/socketEmitter', () => ({ getSocketIO: mockGetSocketIO }));
jest.mock('../../src/models/Organization.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/Appointment.model', () => ({ __esModule: true, default: { findOne: jest.fn(), updateOne: jest.fn() } }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyOrgAdmins: jest.fn() }));
jest.mock('../../src/utils/aiAgentTask', () => ({ createAiAgentTaskAndNotify: jest.fn() }));
jest.mock('../../src/utils/leadNote', () => ({ addLeadNoteAndNotify: jest.fn(), shouldSuppressHandoffNoteNotification: jest.fn() }));
jest.mock('../../src/utils/smsFailure', () => ({ describeSmsFailure: jest.fn() }));
jest.mock('../../src/utils/notificationTemplates', () => ({ notificationTemplates: {} }));
jest.mock('../../src/models/SmsOptOut.model', () => ({ __esModule: true, default: { findOne: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }) }) } }));
jest.mock('../../src/models/Vehicle.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/aiAgent.service', () => ({
  resolveAiAgentSettings: jest.fn(),
  processAlexTurn: jest.fn(),
  HISTORY_LIMIT: 12,
}));
jest.mock('../../src/utils/orgSystemUser', () => ({ resolveOrgSystemUserId: jest.fn() }));
jest.mock('../../src/services/aiHumanAttention.service', () => ({
  beginAiAttentionCheck: jest.fn(),
  finishAiAttentionCheck: jest.fn(),
  screenAiHumanAttention: jest.fn(),
  canSendAiReply: jest.fn(),
  assertAiReplyAllowed: jest.fn(),
  AiReplySuppressedError: class AiReplySuppressedError extends Error {},
  claimAiGeneration: jest.fn(),
  claimAiReplyDispatch: jest.fn(),
  attentionOrgIds: (id: string) => [id],
  recoverAiHumanAttention: jest.fn(),
}));
jest.mock('../../src/services/ivr.service', () => ({
  initializeIvr: jest.fn(),
  handleIvrGather: jest.fn(),
  emitIvrCall: jest.fn(),
  clearIvrTimer: jest.fn(),
  canReceiveIvrCall: jest.fn(),
  ivrAgentFailed: jest.fn(),
  recoverIvrCalls: jest.fn(),
}));

import { sendSmsFromUser, sendStaffAttributedSms, SmsDeliveryUncertainError, handleSmsStatus } from '../../src/services/communication.service';
import { describeSmsFailure } from '../../src/utils/smsFailure';
import { ApiError } from '../../src/utils/ApiError';
import { TelnyxError } from '../../src/services/telnyxErrors';

describe('sendSmsFromUser — delivery outcome vs. local recording failure', () => {
  const actor = { userId: 'ai-agent', name: 'Alex' };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindUniqueCustomerByPhone.mockResolvedValue(null);
    mockConvFindOneAndUpdate.mockResolvedValue({ _id: 'conv-1', toObject() { return { _id: 'conv-1' }; } });
    mockConvUpdateOne.mockResolvedValue({});
  });

  it('on a successful send and a successful local save, records providerMessageId/status=sent and returns normally', async () => {
    mockMessageCreate.mockResolvedValue(makeMessageDoc());
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-1', to: [{ phone_number: '+18015550123' }] });

    const result = await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' });

    expect(result.message.status).toBe('sent');
    expect(result.message.providerMessageId).toBe('telnyx-msg-1');
    expect(mockMessageUpdateOne).not.toHaveBeenCalled();
  });

  it('on a confirmed provider rejection (sendSms itself throws), marks the message failed and throws a normal rejection error — safe to retry', async () => {
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockRejectedValue(new Error('Telnyx rejected: invalid destination'));

    await expect(
      sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }),
    ).rejects.toMatchObject({
      statusCode: 502,
      message: "The text couldn't be sent to this number. Check the number or contact the customer another way.",
    });

    expect(doc.status).toBe('failed');
    expect(doc.errorDetail).toContain('Telnyx rejected');
    expect(mockMessageUpdateOne).not.toHaveBeenCalled();
  });

  it('on a confirmed provider rejection, shows the plain reason for the number instead of a generic server error', async () => {
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockRejectedValue(new Error('Telnyx rejected: invalid destination'));
    jest.mocked(describeSmsFailure).mockReturnValueOnce({
      friendlyMessage: "This number couldn't be reached — it may be invalid.",
      category: 'invalid_number',
    });

    const err = await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }).catch((e) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ statusCode: 502, message: "This number couldn't be reached — it may be invalid." });
    expect(jest.mocked(describeSmsFailure)).toHaveBeenCalledWith(expect.stringContaining('Telnyx rejected'));
  });

  it('saves a send-time Telnyx rejection in the same short form as a delivery failure', async () => {
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    const detail = "The 'from' address should be string containing a valid phone number or alphanumeric sender ID associated with the sending messaging profile.";
    mockSendSms.mockRejectedValue(new TelnyxError(400, [{
      code: '40305',
      title: "Invalid 'from' address",
      detail,
      source: { pointer: '/from' },
      meta: { url: 'https://example.com/errors/40305' },
    }]));

    const err = await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }).catch((e) => e);

    expect(err).toMatchObject({ statusCode: 502 });
    expect(doc.status).toBe('failed');
    expect(JSON.parse(doc.errorDetail)).toEqual([{ code: '40305', title: "Invalid 'from' address", detail }]);
    expect(jest.mocked(describeSmsFailure)).toHaveBeenCalledWith(doc.errorDetail);
  });

  it('keeps the error text when a Telnyx rejection has no error list', async () => {
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockRejectedValue(new TelnyxError(503, { raw: '<html>Service Unavailable</html>' }));

    await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }).catch(() => undefined);

    expect(doc.status).toBe('failed');
    expect(doc.errorDetail).toBe('Telnyx API error 503: {"raw":"<html>Service Unavailable</html>"}');
  });

  it('on an ambiguous outcome (provider accepts, local save throws), throws SmsDeliveryUncertainError with the real provider id instead of marking the message failed', async () => {
    const doc = makeMessageDoc();
    doc.save = jest.fn().mockRejectedValue(new Error('DB connection lost mid-save'));
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-ambiguous', to: [{ phone_number: '+18015550123' }] });

    let caught: any;
    try {
      await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SmsDeliveryUncertainError);
    expect(caught.providerMessageId).toBe('telnyx-msg-ambiguous');
    expect(caught.messageId).toBe('msg-1');
    expect(doc.status).not.toBe('failed');
  });

  it('on an ambiguous outcome, makes a best-effort raw update recording providerMessageId and status=pending_reconciliation so the existing Telnyx delivery-status webhook can still reconcile it later', async () => {
    const doc = makeMessageDoc();
    doc.save = jest.fn().mockRejectedValue(new Error('DB connection lost mid-save'));
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-ambiguous-2', to: [{ phone_number: '+18015550123' }] });

    await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }).catch(() => undefined);

    expect(mockMessageUpdateOne).toHaveBeenCalledWith(
      { _id: 'msg-1' },
      { $set: expect.objectContaining({ providerMessageId: 'telnyx-msg-ambiguous-2', status: 'pending_reconciliation' }) },
    );
  });

  it('still throws SmsDeliveryUncertainError (never a silently-swallowed success) even if the best-effort raw update itself also fails', async () => {
    const doc = makeMessageDoc();
    doc.save = jest.fn().mockRejectedValue(new Error('DB connection lost mid-save'));
    mockMessageCreate.mockResolvedValue(doc);
    mockMessageUpdateOne.mockRejectedValueOnce(new Error('DB still down'));
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-ambiguous-3', to: [{ phone_number: '+18015550123' }] });

    await expect(
      sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }),
    ).rejects.toBeInstanceOf(SmsDeliveryUncertainError);
  });

  it('retries the fallback reconciliation write on a transient failure and succeeds on the second attempt — a brief blip no longer loses the providerMessageId', async () => {
    const doc = makeMessageDoc();
    doc.save = jest.fn().mockRejectedValue(new Error('DB connection lost mid-save'));
    mockMessageCreate.mockResolvedValue(doc);
    mockMessageUpdateOne.mockRejectedValueOnce(new Error('transient blip')).mockResolvedValueOnce({});
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-retry-1', to: [{ phone_number: '+18015550123' }] });

    await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' }).catch(() => undefined);

    expect(mockMessageUpdateOne).toHaveBeenCalledTimes(2);
    expect(mockMessageUpdateOne).toHaveBeenLastCalledWith(
      { _id: 'msg-1' },
      { $set: expect.objectContaining({ providerMessageId: 'telnyx-msg-retry-1', status: 'pending_reconciliation' }) },
    );
  });

  it('confirms handleSmsStatus (the Telnyx delivery-receipt webhook) CANNOT reconcile a message whose providerMessageId was never persisted — it matches strictly on providerMessageId and finds nothing if that field was never written to any local record', async () => {
    mockMessageFindOneAndUpdate.mockResolvedValue(null);

    const result = await handleSmsStatus({ id: 'telnyx-msg-never-persisted', to: [{ status: 'delivered' }] });

    expect(mockMessageFindOneAndUpdate).toHaveBeenCalledWith(
      { providerMessageId: 'telnyx-msg-never-persisted', status: { $in: ['queued', 'sent', 'pending_reconciliation'] } },
      { $set: expect.objectContaining({ status: 'delivered' }) },
      { new: true },
    );
    expect(result).toBeUndefined();
  });

  it('by contrast, once providerMessageId IS persisted (even only via the best-effort fallback write), handleSmsStatus successfully reconciles it to the carrier-reported status', async () => {
    mockMessageFindOneAndUpdate.mockResolvedValue({
      _id: 'msg-1',
      orgId: 'org-1',
      conversationId: 'conv-1',
      status: 'delivered',
    });

    await handleSmsStatus({ id: 'telnyx-msg-persisted', to: [{ status: 'delivered' }] });

    expect(mockMessageFindOneAndUpdate).toHaveBeenCalledWith(
      { providerMessageId: 'telnyx-msg-persisted', status: { $in: ['queued', 'sent', 'pending_reconciliation'] } },
      { $set: expect.objectContaining({ status: 'delivered' }) },
      { new: true },
    );
  });

  it('sendStaffAttributedSms (used by the AI follow-up scheduler) propagates SmsDeliveryUncertainError unchanged rather than swallowing it as a plain false/failure', async () => {
    const doc = makeMessageDoc();
    doc.save = jest.fn().mockRejectedValue(new Error('DB connection lost mid-save'));
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-ambiguous-4', to: [{ phone_number: '+18015550123' }] });

    await expect(
      sendStaffAttributedSms({ orgId: 'org-1', toPhone: '+18015550123', body: 'hello', actor }),
    ).rejects.toBeInstanceOf(SmsDeliveryUncertainError);
  });

  const failSummaryUpdate = () => mockConvUpdateOne.mockImplementation(async (_filter: any, update: any) => {
    if (update?.$inc?.messageCount) throw new Error('db blip');
    return {};
  });

  it('still reports a sent text as sent when only the conversation summary update fails afterwards', async () => {
    failSummaryUpdate();
    mockMessageCreate.mockResolvedValue(makeMessageDoc());
    mockSendSms.mockResolvedValue({ id: 'telnyx-msg-5', to: [{ phone_number: '+18015550123' }] });

    const result = await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello' });

    expect(result.message.status).toBe('sent');
    expect(result.message.providerMessageId).toBe('telnyx-msg-5');
    expect(mockConvUpdateOne).toHaveBeenCalledWith({ _id: 'conv-1' }, expect.objectContaining({ $inc: { messageCount: 1 } }));
  });

  it('keeps the "could not confirm" answer for the composer when the conversation summary update also fails', async () => {
    failSummaryUpdate();
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockRejectedValue(new Error('socket hang up'));

    await expect(
      sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello', uncertainOnTransportError: true }),
    ).rejects.toBeInstanceOf(SmsDeliveryUncertainError);
    expect(doc.status).toBe('pending_reconciliation');
  });

  const networkFailure = (code: string) =>
    Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ${code} api.telnyx.com`), { code }) });

  it.each(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])(
    'marks the text failed, not "could not confirm", when the texting service could not be reached at all (%s)',
    async (code) => {
      const doc = makeMessageDoc();
      mockMessageCreate.mockResolvedValue(doc);
      mockSendSms.mockRejectedValue(networkFailure(code));

      const err = await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello', uncertainOnTransportError: true }).catch((e) => e);

      expect(err).toBeInstanceOf(ApiError);
      expect(err).not.toBeInstanceOf(SmsDeliveryUncertainError);
      expect(err).toMatchObject({ statusCode: 502 });
      expect(doc.status).toBe('failed');
    },
  );

  it('marks the text failed when the texting service answers 503 (it did not take the text)', async () => {
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockRejectedValue(Object.assign(new Error('Telnyx API error 503'), { status: 503 }));

    const err = await sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello', uncertainOnTransportError: true }).catch((e) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(doc.status).toBe('failed');
  });

  it.each([
    ['a timeout', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })],
    ['a reset after the request went out', networkFailure('ECONNRESET')],
    ['a 500 answer', Object.assign(new Error('Telnyx API error 500'), { status: 500 })],
    ['a 504 answer', Object.assign(new Error('Telnyx API error 504'), { status: 504 })],
  ])('still says "could not confirm" after %s, because the text may have gone out', async (_label, failure) => {
    const doc = makeMessageDoc();
    mockMessageCreate.mockResolvedValue(doc);
    mockSendSms.mockRejectedValue(failure);

    await expect(
      sendSmsFromUser({ orgId: 'org-1', user: actor, toPhone: '+18015550123', body: 'hello', uncertainOnTransportError: true }),
    ).rejects.toBeInstanceOf(SmsDeliveryUncertainError);
    expect(doc.status).toBe('pending_reconciliation');
  });
});
