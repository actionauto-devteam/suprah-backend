import crypto from 'crypto';

const mockMessageCreate = jest.fn();
const mockConvFindById = jest.fn();
const mockCrmFindById = jest.fn();

jest.mock('../../src/models/SupraSpaceMessage.model', () => ({
  __esModule: true,
  default: {
    create: (...args: unknown[]) => mockMessageCreate(...args),
  },
}));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockConvFindById(...args),
  },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockCrmFindById(...args),
  },
}));
jest.mock('../../src/models/SupraSpaceAgentConfig.model', () => ({
  __esModule: true,
  default: {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
    findOne: () => ({ lean: async () => null }),
    findOneAndUpdate: () => ({ lean: async () => null }),
    updateOne: async () => ({}),
  },
}));
jest.mock('../../src/models/SystemConfig.model', () => ({
  __esModule: true,
  default: {
    findOne: () => ({ select: () => ({ lean: async () => null }) }),
    findOneAndUpdate: async () => ({}),
    updateOne: async () => ({}),
  },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { createSupraSpaceMessageOnce } from '../../src/services/supraspaceDelivery.service';
import { requireSupraSpaceAgentBot } from '../../src/middleware/supraspaceAgentAuth.middleware';
import {
  agentWebhookSettled,
  deliverSignedWebhook,
  queueAgentWebhookForMessage,
  resetSupraSpaceAgentWebhookStateForTests,
  setSupraSpaceAgentWebhookTransportForTests,
} from '../../src/services/supraspaceAgentWebhook.service';
import {
  channelIsWatched,
  derivedAgentBotToken,
  getSupraSpaceAgentConfig,
  isAgentWebhookEnabled,
  signSupraSpaceAgentBody,
} from '../../src/services/supraspaceAgentProtocol';

const CHANNEL_ID = '665f0c0b0b0b0b0b0b0b0b0b';
const MESSAGE_ID = '665f0c0a0a0a0a0a0a0a0a0a';
const SENDER_ID = '665f0c0c0c0c0c0c0c0c0c0c';
const ENV_KEYS = [
  'SUPRASPACE_AGENT_WEBHOOK',
  'SUPRASPACE_AGENT_WEBHOOK_URL',
  'SUPRASPACE_AGENT_WEBHOOK_SECRET',
  'SUPRASPACE_AGENT_WEBHOOK_CHANNELS',
  'SUPRASPACE_AGENT_BOT_NAME',
  'SUPRASPACE_AGENT_BOT_TOKEN',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function leanOf<T>(value: T) {
  return { select: () => ({ lean: async () => value }) };
}

function savedMessage(overrides: Record<string, unknown> = {}) {
  return {
    _id: MESSAGE_ID,
    conversationId: CHANNEL_ID,
    sender: SENDER_ID,
    content: 'Please review the desk note',
    attachments: [{
      originalName: 'note.txt',
      url: 'https://cdn.example.test/note.txt',
      mimeType: 'text/plain',
    }],
    replyTo: null,
    createdAt: new Date('2026-12-19T01:02:03.000Z'),
    scheduledStatus: null,
    isDeleted: false,
    metadata: { customerEmail: 'not-a-contact', customerName: 'Pat Example' },
    ...overrides,
  };
}

describe('SupraSpace agent webhook', () => {
  const fetchImpl = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    resetSupraSpaceAgentWebhookStateForTests();
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.SUPRASPACE_AGENT_WEBHOOK_URL = 'http://127.0.0.1:9/hook';
    process.env.SUPRASPACE_AGENT_WEBHOOK_SECRET = 'test-secret';
    process.env.SUPRASPACE_AGENT_WEBHOOK_CHANNELS = 'Deal Desk Feedback';
    fetchImpl.mockImplementation(async () => {
      throw new Error('down');
    });
    setSupraSpaceAgentWebhookTransportForTests({
      fetchImpl,
      sleep: async () => undefined,
    });
    mockCrmFindById.mockImplementation(() => leanOf({ _id: SENDER_ID, isBot: false, fullName: 'Ada Lovelace' }));
    mockConvFindById.mockImplementation(() => leanOf({ _id: CHANNEL_ID, name: 'Deal Desk Feedback' }));
  });

  afterAll(() => {
    resetSupraSpaceAgentWebhookStateForTests();
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it('signs the raw JSON body with the GitHub X-Hub-Signature-256 header', async () => {
    const raw = JSON.stringify({ event: 'message.created', text: 'hello' });
    const expected = `sha256=${crypto.createHmac('sha256', 'test-secret').update(raw, 'utf8').digest('hex')}`;
    expect(signSupraSpaceAgentBody(raw, 'test-secret')).toBe(expected);
    expect(signSupraSpaceAgentBody(`${raw} `, 'test-secret')).not.toBe(expected);

    let header = '';
    let contentType = '';
    let sent = '';
    await deliverSignedWebhook(raw, {
      url: 'http://127.0.0.1:9/hook',
      secret: 'test-secret',
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        header = headers['X-Hub-Signature-256'];
        contentType = headers['Content-Type'];
        sent = String(init?.body);
        return { ok: true, status: 200 } as Response;
      },
    });

    expect(sent).toBe(raw);
    expect(contentType).toBe('application/json');
    expect(header).toBe(expected);
    expect(header).toMatch(/^sha256=[a-f0-9]{64}$/);
  });

  it('matches a watched channel by id or exact name, ignoring case', () => {
    const watch = [' 665F0C0B0B0B0B0B0B0B0B0B ', 'Deal Desk Feedback'];
    expect(channelIsWatched({ id: '665f0c0b0b0b0b0b0b0b0b0b', name: 'Other' }, watch)).toBe(true);
    expect(channelIsWatched({ id: 'other', name: 'deal desk feedback' }, watch)).toBe(true);
    expect(channelIsWatched({ id: 'other', name: 'Deal Desk' }, watch)).toBe(false);
    expect(channelIsWatched({ id: 'other', name: 'Deal Desk Feedback Room' }, watch)).toBe(false);
    expect(channelIsWatched({ id: CHANNEL_ID, name: 'Deal Desk Feedback' }, [])).toBe(false);
    expect(channelIsWatched({ id: 'other', name: 'Shop Notes', grokEnabled: true }, [])).toBe(true);
    expect(channelIsWatched({ id: 'other', name: 'Shop Notes', grokEnabled: false }, [])).toBe(false);
  });

  it('keeps the webhook flag on unless it is explicitly disabled, and idle without a url and secret', () => {
    expect(isAgentWebhookEnabled(undefined)).toBe(true);
    expect(isAgentWebhookEnabled('')).toBe(true);
    expect(isAgentWebhookEnabled('yes')).toBe(true);
    for (const value of ['false', '0', 'off', 'no', ' FALSE ']) {
      expect(isAgentWebhookEnabled(value)).toBe(false);
    }
    expect(getSupraSpaceAgentConfig({
      SUPRASPACE_AGENT_WEBHOOK_URL: 'http://127.0.0.1:9/hook',
      SUPRASPACE_AGENT_WEBHOOK_SECRET: 'test-secret',
    }).webhookActive).toBe(true);
    expect(getSupraSpaceAgentConfig({
      SUPRASPACE_AGENT_WEBHOOK_SECRET: 'test-secret',
    }).webhookActive).toBe(false);
    expect(getSupraSpaceAgentConfig({
      SUPRASPACE_AGENT_WEBHOOK: 'off',
      SUPRASPACE_AGENT_WEBHOOK_URL: 'http://127.0.0.1:9/hook',
      SUPRASPACE_AGENT_WEBHOOK_SECRET: 'test-secret',
    }).webhookActive).toBe(false);
    expect(getSupraSpaceAgentConfig({}).botName).toBe('Suprah Web Dev');
  });

  it('does not deliver a message written by the agent bot', async () => {
    queueAgentWebhookForMessage(savedMessage({
      _id: 'bot-message',
      sender: { _id: SENDER_ID, isBot: true, fullName: 'Suprah Web Dev' },
    }));
    await agentWebhookSettled();
    expect(fetchImpl).not.toHaveBeenCalled();

    mockCrmFindById.mockImplementation(() => leanOf({ _id: SENDER_ID, isBot: true, fullName: 'Suprah Web Dev' }));
    queueAgentWebhookForMessage(savedMessage({ _id: 'bot-message-2', sender: SENDER_ID }));
    await agentWebhookSettled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('still returns the saved message when webhook delivery fails', async () => {
    const bodies: string[] = [];
    fetchImpl.mockImplementation(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      const headers = init?.headers as Record<string, string>;
      expect(headers['Content-Type']).toBe('application/json');
      expect(headers['X-Hub-Signature-256']).toBe(signSupraSpaceAgentBody(String(init?.body), 'test-secret'));
      throw new Error('down');
    });
    mockMessageCreate.mockImplementation(async (data: Record<string, unknown>) => savedMessage(data));

    const result = await createSupraSpaceMessageOnce({
      conversationId: CHANNEL_ID,
      sender: SENDER_ID,
      content: 'Please review the desk note',
      type: 'text',
    });

    expect(result.created).toBe(true);
    expect(result.message.content).toBe('Please review the desk note');
    await agentWebhookSettled();
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const payload = JSON.parse(bodies[0]);
    expect(payload).toMatchObject({
      event: 'message.created',
      messageId: MESSAGE_ID,
      channelId: CHANNEL_ID,
      channelName: 'Deal Desk Feedback',
      threadId: null,
      parentMessageId: null,
      author: { id: SENDER_ID, name: 'Ada Lovelace' },
      grokEnabled: false,
      purpose: 'feedback',
      text: 'Please review the desk note',
      attachments: [{ name: 'note.txt', url: 'https://cdn.example.test/note.txt', mimeType: 'text/plain' }],
      createdAt: '2026-12-19T01:02:03.000Z',
      permalink: `https://space.suprah-app.com/?conversationId=${CHANNEL_ID}&messageId=${MESSAGE_ID}`,
    });
    expect(JSON.stringify(payload)).not.toContain('not-a-contact');
    expect(payload.author.email).toBeUndefined();
    expect(payload.metadata).toBeUndefined();
  });

  it('does not call the webhook for an unwatched channel or a message that is still scheduled', async () => {
    mockConvFindById.mockImplementation(() => leanOf({ _id: CHANNEL_ID, name: 'Other Room' }));
    queueAgentWebhookForMessage(savedMessage({ _id: 'other-room-message' }));
    mockMessageCreate.mockImplementation(async () => savedMessage({ _id: 'scheduled-message', scheduledStatus: 'pending' }));
    const scheduled = await createSupraSpaceMessageOnce({
      conversationId: CHANNEL_ID,
      sender: SENDER_ID,
      content: 'later',
      type: 'text',
      scheduledStatus: 'pending',
    });
    expect(scheduled.created).toBe(true);
    await agentWebhookSettled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('delivers for a channel with Grok on even when it is not on the allowlist', async () => {
    delete process.env.SUPRASPACE_AGENT_WEBHOOK_CHANNELS;
    mockConvFindById.mockImplementation(() => leanOf({
      _id: CHANNEL_ID,
      name: 'Shop Notes',
      grokEnabled: true,
    }));
    fetchImpl.mockImplementation(async () => ({ ok: true, status: 200 } as Response));
    queueAgentWebhookForMessage(savedMessage({ _id: 'grok-on-message', content: 'hello shop' }));
    await agentWebhookSettled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(fetchImpl.mock.calls[0][1].body));
    expect(payload.grokEnabled).toBe(true);
    expect(payload.channelName).toBe('Shop Notes');
    expect(payload.purpose).toBe('learn');
  });

  it('does not deliver when Grok is off and the channel is not allowlisted', async () => {
    delete process.env.SUPRASPACE_AGENT_WEBHOOK_CHANNELS;
    mockConvFindById.mockImplementation(() => leanOf({
      _id: CHANNEL_ID,
      name: 'Shop Notes',
      grokEnabled: false,
    }));
    queueAgentWebhookForMessage(savedMessage({ _id: 'grok-off-message' }));
    await agentWebhookSettled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('SupraSpace agent bot token', () => {
  const original = process.env.SUPRASPACE_AGENT_BOT_TOKEN;

  afterAll(() => {
    if (original === undefined) delete process.env.SUPRASPACE_AGENT_BOT_TOKEN;
    else process.env.SUPRASPACE_AGENT_BOT_TOKEN = original;
  });

  async function invoke(authorization?: string) {
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
    };
    const next = jest.fn();
    await requireSupraSpaceAgentBot({ headers: { authorization } } as any, res as any, next);
    return { res, next };
  }

  it('returns 503 when the token is unset and 401 when it does not match', async () => {
    delete process.env.SUPRASPACE_AGENT_BOT_TOKEN;
    delete process.env.SUPRASPACE_AGENT_WEBHOOK_SECRET;
    const missing = await invoke('Bearer test-bot-token');
    expect(missing.res.statusCode).toBe(503);
    expect(missing.next).not.toHaveBeenCalled();

    process.env.SUPRASPACE_AGENT_BOT_TOKEN = 'test-bot-token';
    const wrong = await invoke('Bearer wrong-token');
    expect(wrong.res.statusCode).toBe(401);
    expect(wrong.next).not.toHaveBeenCalled();

    const differentLength = await invoke('Bearer x');
    expect(differentLength.res.statusCode).toBe(401);
    expect(differentLength.next).not.toHaveBeenCalled();

    const missingHeader = await invoke(undefined);
    expect(missingHeader.res.statusCode).toBe(401);
  });

  it('accepts the configured bearer token', async () => {
    process.env.SUPRASPACE_AGENT_BOT_TOKEN = 'test-bot-token';
    const accepted = await invoke('Bearer test-bot-token');
    expect(accepted.next).toHaveBeenCalledTimes(1);
    expect(accepted.res.statusCode).toBe(200);
  });

  it('accepts the token derived from the webhook secret and rejects a different one', async () => {
    delete process.env.SUPRASPACE_AGENT_BOT_TOKEN;
    process.env.SUPRASPACE_AGENT_WEBHOOK_SECRET = 'env-webhook-secret';
    const derived = derivedAgentBotToken('env-webhook-secret');
    const accepted = await invoke(`Bearer ${derived}`);
    expect(accepted.next).toHaveBeenCalledTimes(1);

    const rejected = await invoke('Bearer not-the-derived-token');
    expect(rejected.res.statusCode).toBe(401);
    expect(rejected.next).not.toHaveBeenCalled();
  });
});
