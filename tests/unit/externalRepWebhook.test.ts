import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

const mockConfigFindOne = jest.fn();
const mockConfigFindOneAndUpdate = jest.fn();
const mockConfigUpdateOne = jest.fn();
const mockKeyFindOne = jest.fn();
const mockKeyFind = jest.fn();
const mockKeyCreate = jest.fn();
const mockKeyFindOneAndUpdate = jest.fn();
const mockKeyUpdateOne = jest.fn();
const mockDedupeCreate = jest.fn();
const mockLeadFindOne = jest.fn();
const mockOrgFindById = jest.fn();
const mockDealFindOne = jest.fn();
const mockConvFindOne = jest.fn();
const mockSessionFindOne = jest.fn();
const mockAuditCreate = jest.fn();
const mockIsSmsOptedOut = jest.fn();
const mockSendSmsFromUser = jest.fn();
const mockMessageFind = jest.fn();
const mockMessageExists = jest.fn();
const mockChatFind = jest.fn();
const mockChatExists = jest.fn();
const mockCallExists = jest.fn();
const mockHasActiveSmsConsent = jest.fn();

jest.mock('../../src/models/ExternalRepWebhookConfig.model', () => ({
  __esModule: true,
  EXTERNAL_REP_WEBHOOK_EVENTS: ['new_lead', 'customer_reply', 'handoff', 'test'],
  default: {
    findOne: (...args: unknown[]) => mockConfigFindOne(...args),
    findOneAndUpdate: (...args: unknown[]) => mockConfigFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mockConfigUpdateOne(...args),
  },
}));
jest.mock('../../src/models/ExternalRepApiKey.model', () => ({
  __esModule: true,
  EXTERNAL_REP_SCOPES: ['rep:messages'],
  default: {
    findOne: (...args: unknown[]) => mockKeyFindOne(...args),
    find: (...args: unknown[]) => mockKeyFind(...args),
    create: (...args: unknown[]) => mockKeyCreate(...args),
    findOneAndUpdate: (...args: unknown[]) => mockKeyFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mockKeyUpdateOne(...args),
  },
}));
jest.mock('../../src/models/ExternalRepWebhookDedupe.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockDedupeCreate(...args) },
}));
jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockLeadFindOne(...args) },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockOrgFindById(...args) },
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockDealFindOne(...args) },
}));
jest.mock('../../src/models/communication.model', () => ({
  __esModule: true,
  Conversation: { findOne: (...args: unknown[]) => mockConvFindOne(...args), exists: jest.fn() },
  CommunicationMessage: {
    find: (...args: unknown[]) => mockMessageFind(...args),
    exists: (...args: unknown[]) => mockMessageExists(...args),
  },
  CallLog: { exists: (...args: unknown[]) => mockCallExists(...args) },
}));
jest.mock('../../src/models/WebChatSession.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockSessionFindOne(...args) },
}));
jest.mock('../../src/models/WebChatMessage.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockChatFind(...args),
    exists: (...args: unknown[]) => mockChatExists(...args),
  },
}));
jest.mock('../../src/services/smsConsent', () => ({
  __esModule: true,
  hasActiveSmsConsent: (...args: unknown[]) => mockHasActiveSmsConsent(...args),
}));
jest.mock('../../src/models/AuditLog.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockAuditCreate(...args) },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/services/communication.service', () => ({
  __esModule: true,
  isSmsOptedOut: (...args: unknown[]) => mockIsSmsOptedOut(...args),
  sendSmsFromUser: (...args: unknown[]) => mockSendSmsFromUser(...args),
}));
jest.mock('../../src/services/contactRestriction.service', () => ({
  __esModule: true,
  isContactRestrictedError: () => false,
}));

import { encryptPii } from '../../src/services/dealDesk/pii';
import {
  getPublicExternalRepWebhookConfig,
  saveExternalRepWebhookConfig,
  toPublicExternalRepWebhookConfig,
} from '../../src/services/externalRepWebhookSettings.service';
import {
  builtinRepHandling,
  deliverExternalRepWebhook,
  notifyExternalRep,
  resetExternalRepWebhookStateForTests,
  setExternalRepWebhookTransportForTests,
  signExternalRepBody,
} from '../../src/services/externalRepWebhook.service';
import {
  authenticateExternalRepApiKey,
  hashExternalRepApiKey,
} from '../../src/services/externalRepApiKey.service';
import {
  asksForSsnOrDob,
  resetExternalRepReplyLimitsForTests,
  sendExternalRepSms,
} from '../../src/services/externalRepReply.service';
import { requireExternalRepKey } from '../../src/middleware/externalRepAuth.middleware';
import externalRepController from '../../src/controllers/externalRep.controller';

const ORG_ID = '665f0c0d0d0d0d0d0d0d0d0d';
const LEAD_ID = '665f0c0a0a0a0a0a0a0a0a0a';
const KEY_ID = '665f0c0b0b0b0b0b0b0b0b0b';
const SECRET = 'unit-test-webhook-secret';
const PLAIN_KEY = 'srk_unit_test_key_value_not_real';

function leanOf<T>(value: T) {
  return { select: () => ({ lean: async () => value }), lean: async () => value, sort: () => ({ lean: async () => value }) };
}

function leadDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: LEAD_ID,
    organizationId: ORG_ID,
    firstName: 'Pat',
    lastName: 'Lee',
    phone: '+18015550199',
    channel: 'sms',
    source: 'Inbound SMS',
    vehicle: { year: '2018', make: 'Honda', model: 'Civic', stock: 'A100' },
    ...overrides,
  };
}

describe('external rep webhook and reply API', () => {
  const fetchMock = jest.fn();

  beforeAll(() => {
    process.env.DEAL_PII_KEY = 'ab'.repeat(32);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resetExternalRepWebhookStateForTests();
    resetExternalRepReplyLimitsForTests();
    delete process.env.EXTERNAL_REP_WEBHOOK_ENABLED;
    mockAuditCreate.mockResolvedValue({});
    mockDedupeCreate.mockResolvedValue({});
    mockDealFindOne.mockReturnValue(leanOf(null));
    mockConvFindOne.mockReturnValue(leanOf(null));
    mockSessionFindOne.mockReturnValue(leanOf(null));
    mockOrgFindById.mockReturnValue(leanOf({ metadata: {} }));
    mockLeadFindOne.mockReturnValue(leanOf(leadDoc()));
    mockMessageExists.mockResolvedValue({ _id: 'inbound-1' });
    mockChatExists.mockResolvedValue(null);
    mockCallExists.mockResolvedValue(null);
    mockHasActiveSmsConsent.mockResolvedValue(false);
    mockKeyUpdateOne.mockResolvedValue({});
    mockConfigUpdateOne.mockResolvedValue({});
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    setExternalRepWebhookTransportForTests({
      fetchImpl: fetchMock,
      sleep: async () => undefined,
    });
    const ciphertext = encryptPii(SECRET);
    mockConfigFindOne.mockReturnValue(leanOf({
      enabled: true,
      url: 'https://example.test/anna',
      secretCiphertext: ciphertext,
      events: ['new_lead', 'customer_reply', 'handoff'],
    }));
  });

  afterEach(() => {
    setExternalRepWebhookTransportForTests(null);
  });

  it('signs the raw body with HMAC SHA-256', () => {
    const body = '{"source":"suprah"}';
    const expected = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
    expect(signExternalRepBody(body, SECRET)).toBe(expected);
  });

  it('sends Authorization and X-Hub-Signature-256', async () => {
    const raw = '{"event":"test"}';
    await deliverExternalRepWebhook(raw, { url: 'https://example.test/anna', secret: SECRET, fetchImpl: fetchMock, sleep: async () => undefined });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(init.headers['X-Hub-Signature-256']).toBe(signExternalRepBody(raw, SECRET));
    expect(init.body).toBe(raw);
  });

  it('fires on inbound customer reply when the built-in sales rep is off', async () => {
    const result = await notifyExternalRep({
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'msg-1',
      event: 'customer_reply',
      channel: 'sms',
      message: 'Is this still available?',
      direction: 'inbound',
      authorType: 'customer',
    });
    expect(result.sent).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload.event).toBe('customer_reply');
    expect(payload.reason).toBe('ai_off');
    expect(payload.suprah_lead_id).toBe(LEAD_ID);
  });

  it('fires on a new lead and on a handoff', async () => {
    await notifyExternalRep({
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'lead-new-1',
      event: 'new_lead',
      channel: 'sms',
      message: 'Interested in the Civic',
      direction: 'inbound',
      authorType: 'customer',
    });
    await notifyExternalRep({
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'handoff-1',
      event: 'handoff',
      channel: 'sms',
      message: 'Needs a person',
      direction: 'inbound',
      authorType: 'customer',
      reasonHint: 'handoff',
    });
    const events = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body).event);
    expect(events).toEqual(['new_lead', 'handoff']);
  });

  it('does not fire on outbound or staff messages', async () => {
    await expect(notifyExternalRep({
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'out-1',
      event: 'customer_reply',
      channel: 'sms',
      message: 'Staff reply',
      direction: 'outbound',
      authorType: 'staff',
    })).resolves.toEqual({ sent: false, skipped: 'not_inbound' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips when the built-in sales rep is handling the lead', async () => {
    process.env.AI_SALES_REP_ENABLED = 'true';
    mockOrgFindById.mockReturnValue(leanOf({ metadata: { salesRep: { enabled: true, mode: 'live' } } }));
    const result = await notifyExternalRep({
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'msg-handled',
      event: 'customer_reply',
      channel: 'sms',
      message: 'Hello',
      direction: 'inbound',
      authorType: 'customer',
    });
    expect(result).toEqual({ sent: false, skipped: 'builtin_handling' });
    expect(fetchMock).not.toHaveBeenCalled();
    delete process.env.AI_SALES_REP_ENABLED;
  });

  it('fires no_consent for a DealersCloud lead without granted SMS consent', async () => {
    mockLeadFindOne.mockReturnValue(leanOf(leadDoc({
      channel: 'adf',
      sourceProvider: 'DealersCloud',
      externalRefs: { dealersCloud: { id: 'dc-1' } },
    })));
    mockHasActiveSmsConsent.mockResolvedValue(false);
    const result = await notifyExternalRep({
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'adf-1',
      event: 'new_lead',
      channel: 'email',
      message: 'Interested',
      direction: 'inbound',
      authorType: 'customer',
    });
    expect(result.sent).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reason).toBe('no_consent');
  });

  it('still fires for a paused lead even if the built-in sales rep is on', async () => {
    mockOrgFindById.mockReturnValue(leanOf({ metadata: { salesRep: { enabled: true } } }));
    mockLeadFindOne.mockReturnValue(leanOf(leadDoc({ aiPausedAt: new Date() })));
    const decision = await builtinRepHandling({
      organizationId: ORG_ID,
      lead: leadDoc({ aiPausedAt: new Date() }),
      channel: 'sms',
      event: 'customer_reply',
    });
    expect(decision).toEqual({ handling: false, reason: 'handoff' });
  });

  it('dedupes one webhook per lead per inbound message id', async () => {
    mockDedupeCreate
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    const input = {
      organizationId: ORG_ID,
      leadId: LEAD_ID,
      inboundMessageId: 'msg-dup',
      event: 'customer_reply' as const,
      channel: 'sms' as const,
      message: 'Hi',
      direction: 'inbound' as const,
      authorType: 'customer' as const,
    };
    await expect(notifyExternalRep(input)).resolves.toEqual({ sent: true });
    await expect(notifyExternalRep(input)).resolves.toEqual({ sent: false, skipped: 'duplicate' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never returns the webhook secret from GET', async () => {
    const ciphertext = encryptPii(SECRET) || '';
    mockConfigFindOne.mockReturnValue(leanOf({
      enabled: true,
      url: 'https://example.test/anna',
      secretCiphertext: ciphertext,
      events: ['new_lead'],
    }));
    const view = await getPublicExternalRepWebhookConfig(ORG_ID);
    expect(view.hasSecret).toBe(true);
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(JSON.stringify(view)).not.toContain(ciphertext);
    expect((view as { secret?: string }).secret).toBeUndefined();
    const saved = toPublicExternalRepWebhookConfig({
      enabled: false,
      url: '',
      secretCiphertext: ciphertext,
    });
    expect(saved.hasSecret).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(SECRET);
  });

  it('saves a secret without echoing it', async () => {
    mockConfigFindOne.mockResolvedValue(null);
    mockConfigFindOneAndUpdate.mockReturnValue(leanOf({
      enabled: true,
      url: 'https://example.test/anna',
      secretCiphertext: encryptPii(SECRET),
      events: ['new_lead', 'customer_reply', 'handoff'],
    }));
    const view = await saveExternalRepWebhookConfig({
      organizationId: ORG_ID,
      actorId: KEY_ID,
      actorName: 'Admin',
      enabled: true,
      url: 'https://example.test/anna',
      secret: SECRET,
    });
    expect(view.hasSecret).toBe(true);
    expect(JSON.stringify(view)).not.toContain(SECRET);
  });

  it('rejects missing, invalid, and revoked API keys with 401, and wrong scope with 403', async () => {
    await expect(authenticateExternalRepApiKey(undefined)).rejects.toMatchObject({ statusCode: 401 });
    mockKeyFindOne.mockReturnValue(leanOf(null));
    await expect(authenticateExternalRepApiKey('Bearer nope')).rejects.toMatchObject({ statusCode: 401 });
    mockKeyFindOne.mockReturnValue(leanOf({
      _id: KEY_ID,
      organizationId: ORG_ID,
      scopes: ['rep:messages'],
      revokedAt: new Date(),
    }));
    await expect(authenticateExternalRepApiKey(`Bearer ${PLAIN_KEY}`)).rejects.toMatchObject({ statusCode: 401 });
    mockKeyFindOne.mockReturnValue(leanOf({
      _id: KEY_ID,
      organizationId: ORG_ID,
      scopes: [],
      revokedAt: null,
    }));
    await expect(authenticateExternalRepApiKey(`Bearer ${PLAIN_KEY}`)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('returns 401/403 from the reply middleware', async () => {
    const app = express();
    app.use(express.json());
    app.post('/api/external-rep/messages', requireExternalRepKey, externalRepController.postMessage);
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.statusCode || 500).json({ success: false, message: err.message });
    });

    await request(app).post('/api/external-rep/messages').send({ body: 'Hi' }).expect(401);

    mockKeyFindOne.mockReturnValue(leanOf(null));
    await request(app).post('/api/external-rep/messages').set('Authorization', 'Bearer bad').send({ body: 'Hi' }).expect(401);

    mockKeyFindOne.mockReturnValue(leanOf({
      _id: KEY_ID,
      organizationId: ORG_ID,
      scopes: ['rep:messages'],
      revokedAt: new Date(),
    }));
    await request(app).post('/api/external-rep/messages').set('Authorization', `Bearer ${PLAIN_KEY}`).send({ body: 'Hi' }).expect(401);

    mockKeyFindOne.mockReturnValue(leanOf({
      _id: KEY_ID,
      organizationId: ORG_ID,
      scopes: ['other'],
      revokedAt: null,
    }));
    await request(app).post('/api/external-rep/messages').set('Authorization', `Bearer ${PLAIN_KEY}`).send({ body: 'Hi' }).expect(403);
  });

  it('refuses a reply after STOP', async () => {
    mockIsSmsOptedOut.mockResolvedValue(true);
    await expect(sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      channel: 'sms',
      body: 'Are you still looking?',
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(mockSendSmsFromUser).not.toHaveBeenCalled();
  });

  it('allows a reply without consent when the customer already started the conversation', async () => {
    mockIsSmsOptedOut.mockResolvedValue(false);
    mockMessageExists.mockResolvedValue({ _id: 'inbound-1' });
    mockHasActiveSmsConsent.mockResolvedValue(false);
    mockSendSmsFromUser.mockResolvedValue({ message: { _id: 'm1', status: 'sent' } });
    await expect(sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      channel: 'sms',
      body: 'Thanks for writing in.',
    })).resolves.toMatchObject({ messageId: 'm1', status: 'sent' });
  });

  it('requires granted consent for proactive outreach when the lead has not messaged', async () => {
    mockIsSmsOptedOut.mockResolvedValue(false);
    mockMessageExists.mockResolvedValue(null);
    mockChatExists.mockResolvedValue(null);
    mockCallExists.mockResolvedValue(null);
    mockLeadFindOne.mockReturnValue(leanOf(leadDoc({ firstContactBy: null, channel: 'adf' })));
    mockHasActiveSmsConsent.mockResolvedValue(false);
    await expect(sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      channel: 'sms',
      body: 'Checking in on the Civic.',
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(mockSendSmsFromUser).not.toHaveBeenCalled();
  });

  it('rate limits a second message to the same lead within 10 seconds', async () => {
    mockIsSmsOptedOut.mockResolvedValue(false);
    mockSendSmsFromUser.mockResolvedValue({ message: { _id: 'm1', status: 'sent' } });
    await sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      channel: 'sms',
      body: 'First reply',
    });
    await expect(sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      channel: 'sms',
      body: 'Second reply',
    })).rejects.toMatchObject({ statusCode: 429 });
  });

  it('refuses SSN or date of birth requests and bodies over 480 characters', async () => {
    expect(asksForSsnOrDob('Please send your SSN')).toBe(true);
    await expect(sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      body: 'What is your date of birth?',
    })).rejects.toMatchObject({ statusCode: 400 });
    await expect(sendExternalRepSms({
      organizationId: ORG_ID,
      keyId: KEY_ID,
      suprah_lead_id: LEAD_ID,
      body: 'x'.repeat(481),
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('hashes API keys and never needs the plaintext after create', () => {
    expect(hashExternalRepApiKey(PLAIN_KEY)).toHaveLength(64);
    expect(hashExternalRepApiKey(PLAIN_KEY)).not.toBe(PLAIN_KEY);
  });
});
