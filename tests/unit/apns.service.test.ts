import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const connect = jest.fn();
const userUpdateMany = jest.fn();
const crmUpdateMany = jest.fn();
const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };

jest.mock('http2', () => ({
  __esModule: true,
  default: { connect: (...args: unknown[]) => connect(...args) },
}));
jest.mock('../../src/config', () => ({ __esModule: true, default: { apns: {}, push: {} } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { updateMany: (...args: unknown[]) => userUpdateMany(...args) } }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { updateMany: (...args: unknown[]) => crmUpdateMany(...args) } }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: logger }));

import {
  apnsCollapseId,
  apnsHost,
  buildApnsHeaders,
  formatApnsPayload,
  getApnsProviderToken,
  resetApnsForTests,
  sendApnsToDevices,
} from '../../src/services/apns.service';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const token = (char: string) => char.repeat(64);
const APNS_ENV_KEYS = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID', 'APNS_PRIVATE_KEY', 'APNS_PRIVATE_KEY_PATH', 'APNS_ENV'];

function sessionFor(statusFor: () => { status: number; body: string }) {
  return {
    closed: false,
    destroyed: false,
    on() { return this; },
    once() { return this; },
    close() { this.closed = true; },
    request(headers: Record<string, string>) {
      const handlers: Record<string, (value?: unknown) => void> = {};
      return {
        setEncoding() {},
        setTimeout() {},
        close() {},
        on(event: string, cb: (value?: unknown) => void) {
          handlers[event] = cb;
          return this;
        },
        end(body: string) {
          captured.push({ headers, body: JSON.parse(body), origin: lastOrigin });
          const response = statusFor();
          handlers.response?.({ ':status': response.status });
          if (response.body) handlers.data?.(response.body);
          handlers.end?.();
        },
      };
    },
  };
}

let lastOrigin = '';
let captured: Array<{ headers: Record<string, string>; body: any; origin: string }> = [];
let responses: Array<{ status: number; body: string }> = [];

function configureApns(extra: Record<string, string> = {}) {
  process.env.APNS_KEY_ID = 'KEY1234567';
  process.env.APNS_TEAM_ID = 'TEAM123456';
  process.env.APNS_BUNDLE_ID = 'com.suprah.app';
  process.env.APNS_PRIVATE_KEY = pem;
  process.env.APNS_ENV = 'production';
  Object.assign(process.env, extra);
}

beforeEach(() => {
  for (const key of APNS_ENV_KEYS) delete process.env[key];
  resetApnsForTests();
  connect.mockReset();
  userUpdateMany.mockReset().mockResolvedValue({ modifiedCount: 1 });
  crmUpdateMany.mockReset().mockResolvedValue({ modifiedCount: 1 });
  logger.info.mockReset();
  logger.warn.mockReset();
  captured = [];
  responses = [];
  lastOrigin = '';
  connect.mockImplementation((origin: string) => {
    lastOrigin = origin;
    return sessionFor(() => responses.shift() || { status: 200, body: '' });
  });
});

describe('APNs provider token and payload', () => {
  it('signs an ES256 provider JWT and reuses it for 50 minutes', () => {
    configureApns();
    const now = 1_700_000_000_000;
    const first = getApnsProviderToken(now)!;
    const [headerPart, payloadPart, signaturePart] = first.split('.');
    expect(JSON.parse(Buffer.from(headerPart, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(JSON.parse(Buffer.from(payloadPart, 'base64url').toString())).toEqual({
      iss: 'TEAM123456',
      iat: Math.floor(now / 1000),
    });
    expect(crypto.verify(
      'SHA256',
      Buffer.from(`${headerPart}.${payloadPart}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signaturePart, 'base64url'),
    )).toBe(true);
    expect(getApnsProviderToken(now + 49 * 60 * 1000)).toBe(first);
    expect(getApnsProviderToken(now + 50 * 60 * 1000)).not.toBe(first);
  });

  it('accepts a .p8 key as escaped newlines, base64, or a file path', () => {
    const issuedAt = 1_700_000_000;
    const verify = (jwt: string | null) => {
      const [headerPart, payloadPart, signaturePart] = String(jwt).split('.');
      expect(JSON.parse(Buffer.from(headerPart, 'base64url').toString())).toMatchObject({ alg: 'ES256', kid: 'KEY1234567' });
      expect(JSON.parse(Buffer.from(payloadPart, 'base64url').toString())).toEqual({ iss: 'TEAM123456', iat: issuedAt });
      expect(crypto.verify(
        'SHA256',
        Buffer.from(`${headerPart}.${payloadPart}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signaturePart, 'base64url'),
      )).toBe(true);
    };

    configureApns({ APNS_PRIVATE_KEY: `"${pem.replace(/\n/g, '\\n')}"` });
    verify(getApnsProviderToken(issuedAt * 1000));
    resetApnsForTests();

    configureApns({ APNS_PRIVATE_KEY: Buffer.from(pem).toString('base64') });
    verify(getApnsProviderToken(issuedAt * 1000));
    resetApnsForTests();

    const file = path.join(os.tmpdir(), `apns-${process.pid}.p8`);
    fs.writeFileSync(file, pem);
    try {
      delete process.env.APNS_PRIVATE_KEY;
      process.env.APNS_PRIVATE_KEY_PATH = file;
      verify(getApnsProviderToken(issuedAt * 1000));
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('maps a Suprah push payload onto APNs alert JSON and headers', () => {
    const longTag = `channel ${'x'.repeat(80)}`;
    expect(formatApnsPayload({
      title: 'Mention',
      body: 'You were mentioned',
      tag: 'conv-1',
      badge: 4,
      sound: 'chime.caf',
      url: '/supraspace/conv-1',
      data: { url: '/ignored', conversationId: 'conv-1', aps: { alert: 'nope' } },
    })).toEqual({
      aps: {
        alert: { title: 'Mention', body: 'You were mentioned' },
        sound: 'chime.caf',
        'thread-id': 'conv-1',
        'mutable-content': 1,
        badge: 4,
      },
      conversationId: 'conv-1',
      url: '/supraspace/conv-1',
    });
    expect(formatApnsPayload({ title: 'Hi', data: { url: '/loads/1' } }).aps).toMatchObject({ sound: 'default' });
    expect((formatApnsPayload({ title: 'Hi', data: { url: '/loads/1' } }) as { url: string }).url).toBe('/loads/1');
    expect(apnsCollapseId(longTag)).toHaveLength(64);
    expect(apnsCollapseId('hello "world"\n')).toBe('hello world');
    expect(apnsHost('sandbox')).toBe('api.sandbox.push.apple.com');
    expect(buildApnsHeaders({
      token: token('a'),
      jwt: 'signed-jwt',
      topic: 'com.suprah.app',
      collapseId: 'conv-1',
    })).toEqual({
      ':method': 'POST',
      ':path': `/3/device/${token('a')}`,
      authorization: 'bearer signed-jwt',
      'apns-topic': 'com.suprah.app',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': 'conv-1',
    });
  });
});

describe('APNs delivery', () => {
  const payload = {
    source: 'SupraSpace',
    title: 'Mention',
    body: 'You were mentioned',
    tag: `conv ${'y'.repeat(80)}`,
    data: { url: '/supraspace/conv', conversationId: 'conv' },
  };

  it('posts HTTP/2 with the device environment and bundle id, and prunes dead tokens', async () => {
    configureApns();
    responses = [
      { status: 200, body: '' },
      { status: 410, body: JSON.stringify({ reason: 'Unregistered' }) },
      { status: 400, body: JSON.stringify({ reason: 'BadDeviceToken' }) },
      { status: 400, body: JSON.stringify({ reason: 'DeviceTokenNotForTopic' }) },
      { status: 400, body: JSON.stringify({ reason: 'BadTopic' }) },
    ];

    const result = await sendApnsToDevices([
      { token: token('a'), platform: 'ios', environment: 'sandbox', bundleId: 'com.suprah.space' },
      { token: token('b'), platform: 'ios' },
      { token: token('c'), platform: 'ios' },
      { token: token('d'), platform: 'ios', environment: 'production' },
      { token: token('e'), platform: 'ios' },
    ], payload);

    expect(result).toMatchObject({ sent: 1, failed: 1, pruned: 3 });
    expect(result.prunedTokens).toEqual([token('b'), token('c'), token('d')]);
    expect(connect.mock.calls.map(([origin]) => origin)).toEqual([
      'https://api.sandbox.push.apple.com',
      'https://api.push.apple.com',
    ]);
    expect(captured[0].headers).toMatchObject({
      ':method': 'POST',
      ':path': `/3/device/${token('a')}`,
      'apns-topic': 'com.suprah.space',
      'apns-push-type': 'alert',
      'apns-priority': '10',
    });
    expect(captured[0].headers.authorization.startsWith('bearer ')).toBe(true);
    expect(captured[0].headers['apns-collapse-id']).toHaveLength(64);
    expect(captured[0].body).toMatchObject({
      aps: {
        alert: { title: 'SupraSpace • Mention', body: 'You were mentioned' },
        sound: 'default',
        'mutable-content': 1,
      },
      url: '/supraspace/conv',
      conversationId: 'conv',
    });
    expect(captured[1].headers['apns-topic']).toBe('com.suprah.app');
    const pruneFilter = { 'nativePushDevices.token': { $in: [token('b'), token('c'), token('d')] } };
    const pruneUpdate = { $pull: { nativePushDevices: { token: { $in: [token('b'), token('c'), token('d')] } } } };
    expect(userUpdateMany).toHaveBeenCalledWith(pruneFilter, pruneUpdate);
    expect(crmUpdateMany).toHaveBeenCalledWith(pruneFilter, pruneUpdate);
  });

  it('does nothing and logs once when APNs env vars are unset', async () => {
    const devices = [{ token: token('a'), platform: 'ios' as const }];
    const first = await sendApnsToDevices(devices, { title: 'Hi', body: 'There' });
    const second = await sendApnsToDevices(devices, { title: 'Hi', body: 'There' });
    expect(first).toMatchObject({ sent: 0, failed: 0, pruned: 0, skipped: 1 });
    expect(second.skipped).toBe(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
    expect(userUpdateMany).not.toHaveBeenCalled();
  });
});
