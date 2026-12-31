const mockSendNotification = jest.fn();
const mockCrmFind = jest.fn();
const mockCrmFindById = jest.fn();
const mockCrmUpdateOne = jest.fn();
const mockUserFind = jest.fn();
const mockUserUpdateOne = jest.fn();
const mockMsgFind = jest.fn();
const mockMsgCount = jest.fn();
const mockNotifCreate = jest.fn();
const mockEmitNotif = jest.fn();
const mockCreateNotification = jest.fn();
const mockMentionGroupFind = jest.fn();

jest.mock('web-push', () => ({
  __esModule: true,
  default: {
    setVapidDetails: jest.fn(),
    sendNotification: (...args: unknown[]) => mockSendNotification(...args),
  },
}));
jest.mock('../../src/config', () => ({
  __esModule: true,
  default: {
    push: { vapidSubject: 'mailto:test@example.com', vapidPublicKey: 'pub', vapidPrivateKey: 'priv' },
    jwt: { secret: 'test-secret' },
    aws: {},
    r2: {},
    redis: { enabled: false },
  },
}));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: {
    findById: async () => null,
  },
}));
jest.mock('../../src/models/SupraSpaceMessage.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockMsgFind(...args),
    countDocuments: (...args: unknown[]) => mockMsgCount(...args),
    create: jest.fn(),
  },
}));
jest.mock('../../src/models/SupraSpaceMentionGroup.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockMentionGroupFind(...args),
  },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockCrmFind(...args),
    findById: (...args: unknown[]) => mockCrmFindById(...args),
    updateOne: (...args: unknown[]) => mockCrmUpdateOne(...args),
  },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockUserFind(...args),
    updateOne: (...args: unknown[]) => mockUserUpdateOne(...args),
  },
}));
jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  NOTIFICATION_CATEGORIES: ['crm', 'system'],
  default: {
    create: (...args: unknown[]) => mockNotifCreate(...args),
  },
}));
jest.mock('../../src/services/notification.service', () => ({
  __esModule: true,
  default: {
    createNotification: (...args: unknown[]) => mockCreateNotification(...args),
  },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../src/utils/socketEmitter', () => ({
  emitToUser: mockEmitNotif,
  emitToCrmUser: mockEmitNotif,
  emitToOrg: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../../src/socket/supraspace.socket', () => ({
  getIO: () => ({ to: () => ({ emit: jest.fn() }) }),
}));
jest.mock('sharp', () => jest.fn());

import CrmPushService from '../../src/services/crmPush.service';
import { notifyMentionedMembers, pushToConversationMembers } from '../../src/controllers/supraspace.controller';

function chainLean<T>(value: T) {
  return {
    select: () => ({
      lean: async () => value,
    }),
    sort: () => ({
      limit: () => ({
        populate: () => ({
          lean: async () => value,
        }),
      }),
    }),
  };
}

const mainBrowser = {
  endpoint: 'https://push.example.test/main-browser',
  keys: { p256dh: 'k', auth: 'a' },
  deviceHint: 'desktop',
};

describe('CrmPushService linked User fallback', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSendNotification.mockResolvedValue({});
    mockCrmUpdateOne.mockResolvedValue({ modifiedCount: 1 });
    mockUserUpdateOne.mockResolvedValue({ modifiedCount: 1 });
    mockUserFind.mockReturnValue(chainLean([]));
  });

  it('delivers to linked User.pushSubscriptions when CrmUser has no subscriptions and main app is allowed', async () => {
    mockCrmFind.mockReturnValueOnce(chainLean([
      { _id: 'crm1', email: 'alice@dealership.com', organizationId: 'org1', pushSubscriptions: [] },
    ]));
    mockUserFind.mockReturnValueOnce(chainLean([
      {
        _id: 'user1',
        email: 'alice@dealership.com',
        organizationId: 'org1',
        pushSubscriptions: [mainBrowser],
      },
    ]));

    const result = await CrmPushService.sendToUsers(
      ['crm1'],
      { title: 'General', body: 'Hello channel' },
      { appSources: ['main', 'supraspace'] },
    );

    expect(result.sent).toBe(1);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe('https://push.example.test/main-browser');
  });

  it('does not deliver to linked User.pushSubscriptions when restricted to supraspace app only', async () => {
    mockCrmFind.mockReturnValueOnce(chainLean([
      { _id: 'crm1', email: 'alice@dealership.com', organizationId: 'org1', pushSubscriptions: [] },
    ]));

    const result = await CrmPushService.sendToUsers(
      ['crm1'],
      { title: 'General', body: 'Hello channel' },
      { appSources: ['supraspace'] },
    );

    expect(result.sent).toBe(0);
    expect(mockUserFind).not.toHaveBeenCalled();
  });

  it('prunes 410 endpoints from User when the subscription came from User.pushSubscriptions', async () => {
    mockCrmFind.mockReturnValueOnce(chainLean([
      { _id: 'crm1', email: 'alice@dealership.com', organizationId: 'org1', pushSubscriptions: [] },
    ]));
    mockUserFind.mockReturnValueOnce(chainLean([
      {
        _id: 'user1',
        email: 'alice@dealership.com',
        organizationId: 'org1',
        pushSubscriptions: [
          { endpoint: 'https://push.example.test/expired', keys: { p256dh: 'k', auth: 'a' }, deviceHint: 'desktop' },
        ],
      },
    ]));
    mockSendNotification.mockRejectedValueOnce({ statusCode: 410 });

    const result = await CrmPushService.sendToUsers(
      ['crm1'],
      { title: 'General', body: 'Hello channel' },
      { appSources: ['main', 'supraspace'] },
    );

    expect(result.pruned).toBe(1);
    expect(result.sent).toBe(0);
    expect(mockUserUpdateOne).toHaveBeenCalledWith(
      { _id: 'user1' },
      { $pull: { pushSubscriptions: { endpoint: { $in: ['https://push.example.test/expired'] } } } },
    );
    expect(mockCrmUpdateOne).not.toHaveBeenCalled();
  });

  it('does not send the same endpoint twice when it is stored on both CrmUser and the linked User', async () => {
    mockCrmFind
      .mockReturnValueOnce(chainLean([
        {
          _id: 'crm1',
          email: 'alice@dealership.com',
          organizationId: 'org1',
          pushSubscriptions: [
            { ...mainBrowser, appSource: 'main', createdAt: new Date() },
          ],
        },
      ]))
      .mockReturnValueOnce(chainLean([
        {
          _id: 'crm1',
          pushSubscriptions: [
            { ...mainBrowser, appSource: 'main', createdAt: new Date() },
          ],
        },
      ]));
    mockUserFind.mockReturnValueOnce(chainLean([
      {
        _id: 'user1',
        email: 'alice@dealership.com',
        organizationId: 'org1',
        pushSubscriptions: [mainBrowser],
      },
    ]));

    const result = await CrmPushService.sendToUsers(
      ['crm1'],
      { title: 'General', body: 'Hello channel' },
      { appSources: ['main', 'supraspace'] },
    );

    expect(result.sent).toBe(1);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe(mainBrowser.endpoint);
  });
});

describe('SupraSpace channel push & @mention delivery', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockSendNotification.mockResolvedValue({});
    mockCrmUpdateOne.mockResolvedValue({ modifiedCount: 1 });
    mockUserFind.mockReturnValue(chainLean([]));
    mockMsgFind.mockReturnValue(chainLean([]));
    mockMsgCount.mockResolvedValue(1);
    mockNotifCreate.mockResolvedValue({ _id: 'notif1' });
    mockMentionGroupFind.mockReturnValue({
      select: () => ({
        lean: async () => [],
      }),
    });
  });

  function memberWithBothApps(overrides: Record<string, unknown> = {}) {
    return {
      _id: 'member1',
      fullName: 'Alice Rep',
      username: 'alice',
      email: 'alice@dealership.com',
      organizationId: 'org1',
      notificationPreferences: { crm: true, mutedTypes: ['crm_message'], prioritySenders: [] },
      pushSubscriptions: [
        { endpoint: 'https://push.example.test/main-only', keys: { p256dh: 'k1', auth: 'a1' }, deviceHint: 'desktop', appSource: 'main' },
        { endpoint: 'https://push.example.test/supraspace-pwa', keys: { p256dh: 'k2', auth: 'a2' }, deviceHint: 'ios-pwa-mobile', appSource: 'supraspace' },
      ],
      ...overrides,
    };
  }

  it('delivers @all channel mentions to the dedicated SupraSpace app even when main-app crm_message is muted', async () => {
    const recipient = memberWithBothApps();

    mockCrmFindById.mockReturnValueOnce(chainLean({ _id: 'sender1', fullName: 'Jason Berry' }));
    mockCrmFind
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]));

    await notifyMentionedMembers({
      text: 'Hey @all please check the lot',
      conversation: {
        _id: 'conv1',
        type: 'group',
        name: 'Sales Floor',
        members: [{ _id: 'sender1' }, { _id: 'member1' }],
        archivedBy: [],
        notificationPrefs: {},
      },
      senderId: 'sender1',
      organizationId: 'org1',
      messageId: 'msg1',
    });

    expect(mockCreateNotification).not.toHaveBeenCalled();
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe('https://push.example.test/supraspace-pwa');
    const sentPayload = JSON.parse(mockSendNotification.mock.calls[0][1] as string);
    expect(sentPayload.tag).toBe('conv1');
    expect(sentPayload.data.conversationId).toBe('conv1');
    expect(sentPayload.data.kind).toBe('mention');
    expect(sentPayload.data.pushPresentation).toBe('conversation');
    expect(mockNotifCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'member1',
      type: 'crm_message',
      category: 'crm',
    }));
  });

  it('delivers @mentions to the dedicated SupraSpace app when the whole CRM category is disabled', async () => {
    const recipient = memberWithBothApps({
      notificationPreferences: { crm: false, mutedTypes: [], prioritySenders: [] },
    });

    mockCrmFindById.mockReturnValueOnce(chainLean({ _id: 'sender1', fullName: 'Jason Berry' }));
    mockCrmFind
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]));

    await notifyMentionedMembers({
      text: '@alice the car is ready',
      conversation: {
        _id: 'conv1',
        type: 'group',
        name: 'Sales Floor',
        members: ['sender1', 'member1'],
        archivedBy: [],
        notificationPrefs: {},
      },
      senderId: 'sender1',
      organizationId: 'org1',
      messageId: 'msg-name',
    });

    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe('https://push.example.test/supraspace-pwa');
  });

  it('still delivers a muted mention to the main app for a priority sender', async () => {
    const recipient = memberWithBothApps({
      notificationPreferences: { crm: true, mutedTypes: ['crm_message'], prioritySenders: ['sender1'] },
    });

    mockCrmFindById.mockReturnValueOnce(chainLean({ _id: 'sender1', fullName: 'Jason Berry' }));
    mockCrmFind
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]));

    await notifyMentionedMembers({
      text: '@alice priority ping',
      conversation: {
        _id: 'conv1',
        type: 'group',
        name: 'Sales Floor',
        members: ['sender1', 'member1'],
        archivedBy: [],
        notificationPrefs: {},
      },
      senderId: 'sender1',
      organizationId: 'org1',
      messageId: 'msg-priority',
    });

    const endpoints = mockSendNotification.mock.calls.map((call) => call[0].endpoint).sort();
    expect(endpoints).toEqual([
      'https://push.example.test/main-only',
      'https://push.example.test/supraspace-pwa',
    ]);
  });

  it('expands a group mention into the same mention push as an individual @mention', async () => {
    const organizationId = '665f0a0a0a0a0a0a0a0a0a0a';
    const memberId = '665f0b0b0b0b0b0b0b0b0b0b';
    const senderId = '665f0d0d0d0d0d0d0d0d0d0d';
    const groupId = '665f0c0c0c0c0c0c0c0c0c0c';
    const recipient = memberWithBothApps({
      _id: memberId,
      organizationId,
      notificationPreferences: { crm: true, mutedTypes: [], prioritySenders: [] },
    });

    mockMentionGroupFind.mockReturnValue({
      select: () => ({
        lean: async () => [{
          _id: groupId,
          name: 'Lehi FMs',
          handle: 'lehi-fms',
          members: [memberId, senderId],
        }],
      }),
    });
    mockCrmFindById.mockReturnValue(chainLean({ _id: senderId, fullName: 'Jason Berry' }));
    mockCrmFind.mockReturnValue(chainLean([recipient]));

    await notifyMentionedMembers({
      text: 'Need eyes on this @Lehi FMs',
      conversation: {
        _id: 'conv1',
        type: 'group',
        name: 'Sales Floor',
        members: [senderId, memberId],
        archivedBy: [],
        notificationPrefs: {},
      },
      senderId,
      organizationId,
      messageId: 'msg-group',
    });

    expect(mockSendNotification).toHaveBeenCalledTimes(2);
    expect(mockNotifCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: memberId,
      type: 'crm_message',
      metadata: expect.objectContaining({ kind: 'mention' }),
    }));
    expect(mockNotifCreate.mock.calls.some((call) => call[0].userId === senderId)).toBe(false);
  });

  it('delivers channel message pushes when conv.members contains populated objects', async () => {
    const recipient = memberWithBothApps({
      notificationPreferences: { crm: true, mutedTypes: [], prioritySenders: [] },
      pushSubscriptions: [
        { endpoint: 'https://push.example.test/member1-device', keys: { p256dh: 'k1', auth: 'a1' }, deviceHint: 'ios-pwa-mobile', appSource: 'supraspace' },
      ],
    });

    mockCrmFindById.mockReturnValueOnce(chainLean({ _id: 'sender1', fullName: 'Jason Berry' }));
    mockCrmFind
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]));

    await pushToConversationMembers(
      {
        _id: 'conv1',
        type: 'group',
        name: 'Sales Floor',
        members: [{ _id: 'sender1' }, { _id: 'member1' }],
        archivedBy: [],
        notificationPrefs: {},
      },
      'sender1',
      'Sales Floor',
      'Jason Berry: Morning team',
      'Morning team',
      'msg2',
    );

    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe('https://push.example.test/member1-device');
  });

  it('delivers an ordinary channel message to a linked User subscription when the CrmUser row has none', async () => {
    const recipient = {
      _id: 'member1',
      fullName: 'Alice Rep',
      username: 'alice',
      email: 'alice@dealership.com',
      organizationId: 'org1',
      notificationPreferences: { crm: true, mutedTypes: [], prioritySenders: [] },
      pushSubscriptions: [],
    };

    mockCrmFindById.mockReturnValueOnce(chainLean({ _id: 'sender1', fullName: 'Jason Berry' }));
    mockCrmFind
      .mockReturnValueOnce(chainLean([recipient]))
      .mockReturnValueOnce(chainLean([recipient]));
    mockUserFind.mockReturnValueOnce(chainLean([
      {
        _id: 'user1',
        email: 'alice@dealership.com',
        organizationId: 'org1',
        pushSubscriptions: [mainBrowser],
      },
    ]));

    await pushToConversationMembers(
      {
        _id: 'conv1',
        type: 'group',
        name: 'Sales Floor',
        members: ['sender1', 'member1'],
        archivedBy: [],
        notificationPrefs: {},
      },
      'sender1',
      'Sales Floor',
      'Jason Berry: Morning team',
      'Morning team',
      'msg3',
    );

    expect(mockSendNotification).toHaveBeenCalledTimes(1);
    expect(mockSendNotification.mock.calls[0][0].endpoint).toBe(mainBrowser.endpoint);
    const sentPayload = JSON.parse(mockSendNotification.mock.calls[0][1] as string);
    expect(sentPayload.data.conversationId).toBe('conv1');
    expect(sentPayload.data.messageId).toBe('msg3');
    expect(sentPayload.data.url).toBe('/supraspace?conversationId=conv1&messageId=msg3');
  });
});
