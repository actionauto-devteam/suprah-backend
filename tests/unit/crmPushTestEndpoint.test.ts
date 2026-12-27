const send = jest.fn();
const findById = jest.fn();
const updateOne = jest.fn();

jest.mock('web-push', () => ({
  __esModule: true,
  default: { setVapidDetails: jest.fn(), sendNotification: (...args: unknown[]) => send(...args) },
}));
jest.mock('../../src/config', () => ({
  __esModule: true,
  default: {
    push: {
      vapidSubject: 'mailto:test@example.com',
      vapidPublicKey: 'PUBLICKEYVALUE1234567890abcdef',
      vapidPrivateKey: 'PRIVATE_SHOULD_NEVER_APPEAR',
    },
    r2: { accessKeyId: '', secretAccessKey: '', endpoint: '', buckets: { public: '', private: '' } },
    jwt: { crmJwtSecret: 'test' },
    redis: { enabled: false },
    apns: {},
  },
}));
jest.mock('../../src/services/storage.service', () => ({
  storageService: {},
  BucketType: { PUBLIC: 'public', PRIVATE: 'private' },
}));
jest.mock('../../src/utils/socketEmitter', () => ({
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  emitToShiftBoard: jest.fn(),
  isCrmUserOnline: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn() } }));
jest.mock('../../src/services/notification.service', () => ({ __esModule: true, default: { createNotification: jest.fn() } }));
jest.mock('sharp', () => jest.fn());
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => findById(...args),
    find: jest.fn(),
    updateOne: (...args: unknown[]) => updateOne(...args),
  },
}));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import CrmPushService from '../../src/services/crmPush.service';
import { getCrmPushStatus, getOrgPushHealth, sendCrmTestPush } from '../../src/controllers/crmTimeproof.controller';

function leanQuery(value: unknown) {
  return { select: () => ({ lean: async () => value }) };
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res;
}

async function invoke(handler: Function, req: any) {
  const res = mockRes();
  await new Promise<void>((resolve, reject) => {
    const originalJson = res.json.bind(res);
    res.json = (payload: unknown) => {
      originalJson(payload);
      resolve();
      return res;
    };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });
  return res;
}

const appleSub = {
  endpoint: 'https://web.push.apple.com/QH/device-1',
  keys: { p256dh: 'p256dh-secret', auth: 'auth-secret' },
  deviceHint: 'ios-pwa-mobile',
  appSource: 'supraspace',
  createdAt: new Date(),
};

describe('CRM web push diagnostics and test send', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    updateOne.mockResolvedValue({ modifiedCount: 1 });
    send.mockResolvedValue({ statusCode: 201 });
  });

  it('sends a real Apple-compatible test push and returns sanitized per-endpoint results', async () => {
    findById.mockReturnValue(leanQuery({ _id: 'user-1', pushSubscriptions: [appleSub] }));

    const result = await CrmPushService.sendTestWebPushToUser('user-1', {
      title: 'Suprah Space • Test Notification',
      body: 'Push notifications are working on this device.',
      data: { url: '/' },
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({ endpoint: appleSub.endpoint, keys: appleSub.keys });
    expect(JSON.parse(send.mock.calls[0][1])).toMatchObject({
      title: 'Suprah Space • Test Notification',
      body: 'Push notifications are working on this device.',
      data: { url: '/' },
    });
    expect(send.mock.calls[0][2]).toMatchObject({ TTL: 86400, urgency: 'high' });
    expect(typeof send.mock.calls[0][2].TTL).toBe('number');
    expect(result).toMatchObject({
      ok: true,
      attempted: 1,
      sent: 1,
      failed: 0,
      pruned: 0,
      vapidPublicKeyFingerprint: 'PUBLICKE...abcdef',
      results: [{ endpointHost: 'web.push.apple.com', statusCode: 201, reason: 'accepted' }],
    });
    expect(JSON.stringify(result)).not.toContain('auth-secret');
    expect(JSON.stringify(result)).not.toContain('p256dh-secret');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SHOULD_NEVER_APPEAR');
  });

  it('reports Apple 403 VAPID mismatches without pruning the subscription', async () => {
    findById.mockReturnValue(leanQuery({ _id: 'user-1', pushSubscriptions: [appleSub] }));
    send.mockRejectedValue({ statusCode: 403, message: 'Forbidden', body: 'BadJwtToken' });

    const result = await CrmPushService.sendTestWebPushToUser('user-1', { title: 'Test' });

    expect(result.ok).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.pruned).toBe(0);
    expect(result.results[0]).toMatchObject({
      endpointHost: 'web.push.apple.com',
      statusCode: 403,
    });
    expect(result.results[0].reason).toContain('403');
    expect(updateOne.mock.calls.some(([, update]) => update.$pull)).toBe(false);
  });

  it('returns zero attempts when the user has no stored web subscriptions', async () => {
    findById.mockReturnValue(leanQuery({ _id: 'user-1', pushSubscriptions: [] }));
    const result = await CrmPushService.sendTestWebPushToUser('user-1', { title: 'Test' });
    expect(result).toMatchObject({ ok: false, attempted: 0, sent: 0, failed: 0, pruned: 0, results: [] });
    expect(send).not.toHaveBeenCalled();
  });

  it('POST /push/test uses the Space test copy and structured response', async () => {
    findById.mockReturnValue(leanQuery({ _id: 'controller-user', pushSubscriptions: [appleSub] }));
    const req: any = { crmUser: { _id: 'controller-user' } };
    const res = await invoke(sendCrmTestPush, req);

    expect(res.body.data).toMatchObject({
      ok: true,
      attempted: 1,
      sent: 1,
      failed: 0,
      pruned: 0,
      vapidPublicKeyFingerprint: 'PUBLICKE...abcdef',
    });
    expect(res.body.data.results[0].endpointHost).toBe('web.push.apple.com');
    expect(JSON.parse(send.mock.calls[0][1]).title).toBe('Suprah Space • Test Notification');
    expect(JSON.parse(send.mock.calls[0][1]).data.url).toBe('/');
  });

  it('GET /push/status includes safe VAPID diagnostics', async () => {
    findById.mockReturnValue(leanQuery({ pushSubscriptions: [appleSub] }));
    const req: any = { crmUser: { _id: 'controller-user' } };
    const res = await invoke(getCrmPushStatus, req);

    expect(res.body.data).toMatchObject({
      subscribed: true,
      vapidConfigured: true,
      vapidPublicKeyFingerprint: 'PUBLICKE...abcdef',
      vapidSubjectValid: true,
    });
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE_SHOULD_NEVER_APPEAR');
    expect(JSON.stringify(res.body)).not.toContain('auth-secret');
  });
});

describe('GET /push/org-health counts', () => {
  const find = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    const CrmUser = require('../../src/models/CrmUser.model').default;
    CrmUser.find = find;
  });

  it('returns active staff totals and SupraSpace vs main/native breakdowns', async () => {
    find.mockReturnValue({
      select: () => ({
        sort: () => ({
          lean: async () => ([
            {
              _id: 'u1',
              fullName: 'Ada Lovelace',
              username: 'ada',
              role: 'admin',
              pushSubscriptions: [
                { ...appleSub, appSource: 'supraspace' },
                { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'x', auth: 'y' }, appSource: 'main', createdAt: new Date() },
              ],
              nativePushDevices: [{ token: 'a'.repeat(64), platform: 'ios', appSource: 'main' }],
            },
            {
              _id: 'u2',
              fullName: 'No Device',
              username: 'nodevice',
              role: 'employee',
              pushSubscriptions: [],
              nativePushDevices: [],
            },
          ]),
        }),
      }),
    });

    const req: any = { crmUser: { role: 'admin', organizationId: 'org-1' } };
    const res = await invoke(getOrgPushHealth, req);

    expect(res.body.data.vapidConfigured).toBe(true);
    expect(res.body.data.vapidPublicKeyFingerprint).toBe('PUBLICKE...abcdef');
    expect(res.body.data.vapidSubjectValid).toBe(true);
    expect(res.body.data.activeStaff).toBe(2);
    expect(res.body.data.subscribedCount).toBe(1);
    expect(res.body.data.unsubscribedCount).toBe(1);
    expect(res.body.data.totals).toMatchObject({
      activeStaff: 2,
      subscribed: 1,
      unsubscribed: 1,
      webSubscriptions: 2,
      nativeDevices: 1,
      supraSpaceWeb: 1,
      mainAppWeb: 1,
      supraSpaceNative: 0,
      mainAppNative: 1,
    });
    expect(res.body.data.users[0]).toMatchObject({
      subscriptionCount: 3,
      webSubscriptionCount: 2,
      nativeDeviceCount: 1,
      supraSpaceWebCount: 1,
      mainAppWebCount: 1,
    });
    expect(JSON.stringify(res.body)).not.toContain('auth-secret');
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE_SHOULD_NEVER_APPEAR');
  });
});
