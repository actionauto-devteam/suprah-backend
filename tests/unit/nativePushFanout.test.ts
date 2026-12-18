const webSend = jest.fn();
const apnsSend = jest.fn();
const mainById = jest.fn();
const mainLinked = jest.fn();
const mainFind = jest.fn();
const crmById = jest.fn();
const crmLinked = jest.fn();
const crmFind = jest.fn();
const crmUpdate = jest.fn();

jest.mock('web-push', () => ({ __esModule: true, default: { setVapidDetails: jest.fn(), sendNotification: (...args: unknown[]) => webSend(...args) } }));
jest.mock('../../src/config', () => ({ __esModule: true, default: { push: {} } }));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mainById(...args),
    findOne: (...args: unknown[]) => mainLinked(...args),
    find: (...args: unknown[]) => mainFind(...args),
  },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => crmById(...args),
    findOne: (...args: unknown[]) => crmLinked(...args),
    find: (...args: unknown[]) => crmFind(...args),
    updateOne: (...args: unknown[]) => crmUpdate(...args),
  },
}));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToUser: jest.fn(), emitToCrmUser: jest.fn() }));
jest.mock('../../src/utils/pushPayload', () => ({ normalizePushPayload: (payload: unknown) => ({ payload }) }));
jest.mock('../../src/services/apns.service', () => ({
  sendApnsToDevices: (...args: unknown[]) => apnsSend(...args),
}));

import UnifiedPushService from '../../src/services/unifiedPush.service';
import CrmPushService from '../../src/services/crmPush.service';

const token = (char: string) => char.repeat(64);
const query = (value: unknown) => ({ select: () => ({ lean: async () => value }) });
const TOKEN_A = token('a');
const TOKEN_B = token('b');
const TOKEN_C = token('c');

const mainUser = {
  _id: 'main',
  email: 'person@example.test',
  organizationId: 'org',
  pushSubscriptions: [{ endpoint: 'https://push.example.test/main', keys: { p256dh: 'k', auth: 'a' } }],
  nativePushDevices: [
    { token: TOKEN_A, platform: 'ios', appSource: 'main' },
  ],
};
const linkedCrm = {
  _id: 'crm',
  email: 'person@example.test',
  organizationId: 'org',
  pushSubscriptions: [{ endpoint: 'https://push.example.test/crm', keys: { p256dh: 'k', auth: 'a' }, appSource: 'main', createdAt: new Date() }],
  nativePushDevices: [
    { token: TOKEN_A, platform: 'ios', appSource: 'main' },
    { token: TOKEN_B, platform: 'ios', appSource: 'main', bundleId: 'com.suprah.app' },
    { token: TOKEN_C, platform: 'ios', appSource: 'supraspace' },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  webSend.mockResolvedValue({ statusCode: 201 });
  apnsSend.mockResolvedValue({ sent: 1, failed: 0, pruned: 0, skipped: 0, prunedTokens: [] });
  crmUpdate.mockResolvedValue({ modifiedCount: 1 });
  mainById.mockImplementation((id: string) => query(id === 'main' ? mainUser : null));
  mainLinked.mockImplementation(() => query(mainUser));
  crmById.mockImplementation((id: string) => query(id === 'crm' ? linkedCrm : null));
  crmLinked.mockImplementation(() => query(linkedCrm));
  mainFind.mockImplementation(() => query([mainUser]));
  crmFind.mockImplementation((filter: { 'pushSubscriptions.endpoint'?: unknown }) => query(
    filter?.['pushSubscriptions.endpoint'] ? [] : [linkedCrm],
  ));
});

describe('native push fan-out', () => {
  it('sends each APNs token once from UnifiedPushService, including the linked account', async () => {
    const payload = { title: 'Load assigned', body: 'VIN 123', tag: 'load-1' };
    await UnifiedPushService.sendToUser('main', payload);

    expect(webSend).toHaveBeenCalled();
    expect(apnsSend).toHaveBeenCalledTimes(1);
    expect(apnsSend.mock.calls[0][0].map((device: { token: string }) => device.token)).toEqual([TOKEN_A, TOKEN_B]);
    expect(apnsSend.mock.calls[0][1]).toBe(payload);

    apnsSend.mockClear();
    await UnifiedPushService.sendToUser('main', payload, true);
    expect(apnsSend.mock.calls[0][0].map((device: { token: string }) => device.token)).toEqual([TOKEN_A, TOKEN_B, TOKEN_C]);
  });

  it('still delivers web push when APNs throws', async () => {
    apnsSend.mockRejectedValue(new Error('apns down'));
    const result = await UnifiedPushService.sendToUser('main', { title: 'Alert', body: 'Hi', tag: 'alert-1' });
    expect(webSend).toHaveBeenCalled();
    expect(result.sent).toBeGreaterThan(0);
    expect(result.failed).toBe(0);
  });

  it('fans the same deduped tokens out of CrmPushService and honors app source', async () => {
    const payload = { title: 'Sales Floor', body: '@you', tag: 'conv-1' };
    const open = await CrmPushService.sendToUsers(['crm'], payload, { appSources: ['main', 'supraspace'] });

    expect(webSend).toHaveBeenCalled();
    expect(apnsSend).toHaveBeenCalledTimes(1);
    expect(apnsSend.mock.calls[0][0]).toEqual([
      expect.objectContaining({ token: TOKEN_A, platform: 'ios', appSource: 'main' }),
      expect.objectContaining({ token: TOKEN_B, platform: 'ios', bundleId: 'com.suprah.app' }),
      expect.objectContaining({ token: TOKEN_C, platform: 'ios', appSource: 'supraspace' }),
    ]);
    expect(open.sent).toBeGreaterThan(0);

    apnsSend.mockClear();
    mainFind.mockClear();
    await CrmPushService.sendToUsers(['crm'], payload, { appSources: ['supraspace'] });
    expect(mainFind).not.toHaveBeenCalled();
    expect(apnsSend.mock.calls[0][0].map((device: { token: string }) => device.token)).toEqual([TOKEN_C]);
  });

  it('does not let an APNs failure fail the CRM web push', async () => {
    apnsSend.mockRejectedValue(new Error('apns down'));
    const result = await CrmPushService.sendToUsers(
      ['crm'],
      { title: 'Sales Floor', body: 'Hello' },
      { appSources: ['main', 'supraspace'] },
    );
    expect(webSend).toHaveBeenCalled();
    expect(result.failed).toBe(0);
    expect(result.sent).toBeGreaterThan(0);
  });
});
