const userUpdateMany = jest.fn();
const userUpdateOne = jest.fn();
const userFindById = jest.fn();
const userFindOne = jest.fn();
const crmUpdateMany = jest.fn();
const crmUpdateOne = jest.fn();
const crmFindById = jest.fn();
const crmFindOne = jest.fn();

jest.mock('../../src/middleware/auth.middleware', () => ({
  __esModule: true,
  default: () => (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
}));
jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
}));
jest.mock('../../src/utils/asyncHandler', () => ({
  asyncHandler: (fn: unknown) => fn,
}));
jest.mock('../../src/services/push.service', () => ({
  __esModule: true,
  default: { send: jest.fn(), broadcast: jest.fn(), dismiss: jest.fn() },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    updateMany: (...args: unknown[]) => userUpdateMany(...args),
    updateOne: (...args: unknown[]) => userUpdateOne(...args),
    findById: (...args: unknown[]) => userFindById(...args),
    findOne: (...args: unknown[]) => userFindOne(...args),
  },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    updateMany: (...args: unknown[]) => crmUpdateMany(...args),
    updateOne: (...args: unknown[]) => crmUpdateOne(...args),
    findById: (...args: unknown[]) => crmFindById(...args),
    findOne: (...args: unknown[]) => crmFindOne(...args),
  },
}));

import PushController from '../../src/controllers/push.controller';
import { registerCrmNativePush, unregisterCrmNativePush } from '../../src/controllers/crmNativePush.controller';
import pushRoute from '../../src/routes/push.route';
import crmPushRoute from '../../src/routes/crmPush.route';
import {
  collectNativeDevicesForUser,
  registerNativePushDevice,
  unregisterNativePushDevice,
} from '../../src/services/nativePushRegistry.service';

const token = (char: string) => char.repeat(64);
const chain = (value: unknown) => ({ select: () => ({ lean: async () => value }) });
const response = () => {
  const res = { statusCode: 200, body: undefined as unknown, status: jest.fn(), json: jest.fn() };
  res.status.mockImplementation((code: number) => { res.statusCode = code; return res; });
  res.json.mockImplementation((body: unknown) => { res.body = body; return res; });
  return res;
};
const routesOf = (router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }) =>
  router.stack.filter((layer) => layer.route).map((layer) => ({
    path: layer.route!.path,
    methods: Object.keys(layer.route!.methods).sort(),
  }));

beforeEach(() => {
  userUpdateMany.mockReset().mockResolvedValue({});
  userUpdateOne.mockReset().mockResolvedValue({});
  crmUpdateMany.mockReset().mockResolvedValue({});
  crmUpdateOne.mockReset().mockResolvedValue({});
  userFindById.mockReset().mockImplementation(() => chain(null));
  userFindOne.mockReset().mockImplementation(() => chain(null));
  crmFindById.mockReset().mockImplementation(() => chain(null));
  crmFindOne.mockReset().mockImplementation(() => chain(null));
});

describe('native push registration', () => {
  it('mounts the shared register routes on the main and CRM routers', () => {
    expect(routesOf(pushRoute as any)).toEqual(expect.arrayContaining([
      { path: '/native/register', methods: ['post'] },
      { path: '/native/register', methods: ['delete'] },
    ]));
    expect(routesOf(crmPushRoute as any)).toEqual(expect.arrayContaining([
      { path: '/native/register', methods: ['post'] },
      { path: '/native/register', methods: ['delete'] },
    ]));
  });

  it('upserts a normalized token and removes it from every other account', async () => {
    const pretty = `<${token('a').toUpperCase().replace(/(.{8})/g, '$1 ').trim()}>`;
    await registerNativePushDevice({
      model: 'User',
      userId: 'user-1',
      email: 'ada@example.com',
      input: {
        token: pretty,
        platform: 'ios',
        environment: 'sandbox',
        appSource: 'main',
        bundleId: 'com.suprah.app',
      },
    });

    expect(userUpdateMany).toHaveBeenCalledWith(
      { _id: { $ne: 'user-1' }, 'nativePushDevices.token': token('a') },
      { $pull: { nativePushDevices: { token: token('a') } } },
    );
    expect(crmUpdateMany).toHaveBeenCalledWith(
      { 'nativePushDevices.token': token('a'), email: { $ne: 'ada@example.com' } },
      { $pull: { nativePushDevices: { token: token('a') } } },
    );
    expect(userUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      { $pull: { nativePushDevices: { token: token('a') } } },
    );
    expect(userUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      {
        $push: {
          nativePushDevices: expect.objectContaining({
            token: token('a'),
            platform: 'ios',
            environment: 'sandbox',
            appSource: 'main',
            bundleId: 'com.suprah.app',
          }),
        },
      },
    );
  });

  it('keeps createdAt and omitted fields when the same device registers again', async () => {
    const createdAt = new Date('2024-01-01T00:00:00.000Z');
    userFindById.mockImplementation(() => chain({
      nativePushDevices: [{
        token: token('b'),
        platform: 'ios',
        environment: 'production',
        appSource: 'supraspace',
        bundleId: 'com.suprah.space',
        createdAt,
      }],
    }));

    await registerNativePushDevice({
      model: 'User',
      userId: 'user-1',
      email: 'ada@example.com',
      input: { token: token('b'), platform: 'ios' },
    });

    const pushed = userUpdateOne.mock.calls.map((call) => call[1].$push?.nativePushDevices).find(Boolean);
    expect(pushed.createdAt).toEqual(createdAt);
    expect(pushed.updatedAt).not.toEqual(createdAt);
    expect(pushed).toMatchObject({
      environment: 'production',
      appSource: 'supraspace',
      bundleId: 'com.suprah.space',
    });
  });

  it('rejects tokens and platforms that are not an iOS APNs device', async () => {
    await expect(registerNativePushDevice({
      model: 'User', userId: 'user-1', input: { token: 'not-a-token', platform: 'ios' },
    })).rejects.toMatchObject({ statusCode: 400 });
    await expect(registerNativePushDevice({
      model: 'User', userId: 'user-1', input: { token: token('a'), platform: 'android' },
    })).rejects.toMatchObject({ statusCode: 400 });
    await expect(registerNativePushDevice({
      model: 'User', userId: 'user-1', input: { token: token('a'), platform: 'ios', environment: 'debug' },
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(userUpdateMany).not.toHaveBeenCalled();
  });

  it('removes one token from the signed-in CRM user and from other people', async () => {
    await registerNativePushDevice({
      model: 'CrmUser',
      userId: 'crm-1',
      email: 'ada@example.com',
      input: { token: token('c'), platform: 'ios', appSource: 'supraspace' },
    });
    expect(crmUpdateMany).toHaveBeenCalledWith(
      { _id: { $ne: 'crm-1' }, 'nativePushDevices.token': token('c') },
      { $pull: { nativePushDevices: { token: token('c') } } },
    );
    expect(userUpdateMany).toHaveBeenCalledWith(
      { 'nativePushDevices.token': token('c'), email: { $ne: 'ada@example.com' } },
      { $pull: { nativePushDevices: { token: token('c') } } },
    );

    await unregisterNativePushDevice({ model: 'CrmUser', userId: 'crm-1', token: token('c').toUpperCase() });
    expect(crmUpdateOne).toHaveBeenCalledWith(
      { _id: 'crm-1' },
      { $pull: { nativePushDevices: { token: token('c') } } },
    );
    await expect(unregisterNativePushDevice({ model: 'User', userId: 'user-1' }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it('returns { ok: true } for main-app register and unregister, including the query token', async () => {
    const res = response();
    const next = jest.fn();
    await (PushController.registerNative as any)({
      user: { _id: 'user-1', email: 'ada@example.com' },
      body: { token: token('d'), platform: 'ios', appSource: 'main' },
      query: {},
    }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
    expect(userUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      { $push: { nativePushDevices: expect.objectContaining({ token: token('d'), appSource: 'main' }) } },
    );

    const unregister = response();
    await (PushController.unregisterNative as any)({
      user: { _id: 'user-1', email: 'ada@example.com' },
      body: {},
      query: { token: token('d') },
    }, unregister, next);
    expect(userUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      { $pull: { nativePushDevices: { token: token('d') } } },
    );
    expect(unregister.json).toHaveBeenCalledWith({ ok: true });
  });

  it('prefers the body token and requires a signed-in user', async () => {
    const res = response();
    const next = jest.fn();
    await (PushController.unregisterNative as any)({
      user: { _id: 'user-1' },
      body: { token: token('d') },
      query: { token: token('e') },
    }, res, next);
    expect(userUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      { $pull: { nativePushDevices: { token: token('d') } } },
    );

    await expect((PushController.registerNative as any)({
      body: { token: token('d'), platform: 'ios' },
      query: {},
    }, response(), next)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('returns { ok: true } for CRM register and unregister', async () => {
    const res = response();
    const next = jest.fn();
    await (registerCrmNativePush as any)({
      crmUser: { _id: 'crm-9', email: 'ada@example.com' },
      body: { token: token('f'), platform: 'ios', environment: 'production', appSource: 'supraspace' },
      query: {},
    }, res, next);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
    expect(crmUpdateOne).toHaveBeenCalledWith(
      { _id: 'crm-9' },
      { $push: { nativePushDevices: expect.objectContaining({ token: token('f'), appSource: 'supraspace' }) } },
    );

    await (unregisterCrmNativePush as any)({
      crmUser: { _id: 'crm-9', email: 'ada@example.com' },
      body: {},
      query: { token: token('f') },
    }, response(), next);
    expect(crmUpdateOne).toHaveBeenCalledWith(
      { _id: 'crm-9' },
      { $pull: { nativePushDevices: { token: token('f') } } },
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('dedupes linked User and CrmUser devices and skips SupraSpace unless asked', async () => {
    userFindById.mockImplementation((id: string) => chain(id === 'main' ? {
      email: 'ada@example.com',
      organizationId: 'org',
      nativePushDevices: [
        { token: token('a'), platform: 'ios', appSource: 'main' },
        { token: token('c'), platform: 'ios', appSource: 'supraspace' },
      ],
    } : null));
    crmFindOne.mockImplementation(() => chain({
      nativePushDevices: [
        { token: token('a'), platform: 'ios', appSource: 'main' },
        { token: token('b'), platform: 'ios', appSource: 'main', bundleId: 'com.suprah.app' },
      ],
    }));

    expect((await collectNativeDevicesForUser('main')).map((device) => device.token)).toEqual([token('a'), token('b')]);
    expect((await collectNativeDevicesForUser('main', { includeSupraSpaceApp: true })).map((device) => device.token))
      .toEqual([token('a'), token('c'), token('b')]);
  });
});
