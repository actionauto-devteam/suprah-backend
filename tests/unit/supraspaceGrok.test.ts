const mockFindOne = jest.fn();
const mockCrmFindOne = jest.fn();
const mockConfigFindOne = jest.fn();
const mockOrgFindById = jest.fn();
const mockUserFindOne = jest.fn();
const mockAuditCreate = jest.fn();
const mockMessageCreate = jest.fn();

jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockFindOne(...args) },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockCrmFindOne(...args) },
}));
jest.mock('../../src/models/SupraSpaceAgentConfig.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockConfigFindOne(...args),
  },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockOrgFindById(...args) },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockUserFindOne(...args) },
}));
jest.mock('../../src/models/AuditLog.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockAuditCreate(...args) },
}));
jest.mock('../../src/models/SupraSpaceMessage.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockMessageCreate(...args) },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ApiError } from '../../src/utils/ApiError';
import {
  canToggleChannelGrok,
  presentChannelGrok,
  setSupraSpaceChannelGrok,
} from '../../src/services/supraspaceGrok.service';

const CHANNEL_ID = '665f0c0b0b0b0b0b0b0b0b0b';
const ACTOR_ID = '665f0c0c0c0c0c0c0c0c0c0c';
const ORG_ID = '665f0c0d0d0d0d0d0d0d0d0d';

function actor(role: string, overrides: Record<string, unknown> = {}) {
  return {
    _id: ACTOR_ID,
    role,
    fullName: 'Ada Lovelace',
    organizationId: ORG_ID,
    ...overrides,
  };
}

function channel(overrides: Record<string, unknown> = {}) {
  const doc: any = {
    _id: CHANNEL_ID,
    name: 'Deal Desk Feedback',
    type: 'group',
    members: ['member-1'],
    admins: ['channel-admin'],
    createdBy: 'channel-owner',
    grokEnabled: false,
    isActive: true,
    deletedAt: null,
    save: jest.fn(async () => doc),
    ...overrides,
  };
  return doc;
}

describe('SupraSpace Grok toggle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuditCreate.mockResolvedValue({});
    mockCrmFindOne.mockReturnValue({ select: () => ({ lean: async () => ({ organizationId: ORG_ID }) }) });
    mockConfigFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ grokToggleUserIds: [] }) }),
      lean: async () => ({ grokToggleUserIds: [] }),
    });
    mockOrgFindById.mockReturnValue({ select: () => ({ lean: async () => ({ ownerId: 'owner-user' }) }) });
    mockUserFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    mockMessageCreate.mockImplementation(async (data: Record<string, unknown>) => ({
      ...data,
      _id: 'system-message',
      createdAt: new Date('2026-12-19T02:00:00.000Z'),
      populate: jest.fn(async () => undefined),
      toObject() { return { ...this, populate: undefined }; },
    }));
  });

  it('lets billing admins toggle when the org list is empty, and only listed users once it is set', async () => {
    const conversation = channel();
    await expect(canToggleChannelGrok(conversation, actor('admin'))).resolves.toBe(true);
    await expect(canToggleChannelGrok(conversation, actor('employee', { _id: 'member-1' }))).resolves.toBe(false);
    await expect(canToggleChannelGrok(conversation, actor('employee', { _id: 'channel-admin' }))).resolves.toBe(false);

    mockConfigFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ grokToggleUserIds: ['member-1'] }) }),
    });
    await expect(canToggleChannelGrok(conversation, actor('employee', { _id: 'member-1' }))).resolves.toBe(true);
    await expect(canToggleChannelGrok(conversation, actor('admin'))).resolves.toBe(false);
  });

  it('does not let a user toggle a channel that belongs to another organization', async () => {
    mockCrmFindOne.mockReturnValue({ select: () => ({ lean: async () => ({ organizationId: 'other-org' }) }) });
    mockConfigFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ grokToggleUserIds: [ACTOR_ID] }) }),
    });
    await expect(canToggleChannelGrok(channel(), actor('admin'))).resolves.toBe(false);
    mockFindOne.mockResolvedValue(channel());
    await expect(setSupraSpaceChannelGrok({
      channelId: CHANNEL_ID,
      enabled: true,
      actor: actor('admin'),
    })).rejects.toMatchObject({ statusCode: 403, message: "You can't turn Grok on or off for this dealership." });
  });

  it('writes an audit entry and a system message when Grok is turned on', async () => {
    const conversation = channel();
    mockFindOne.mockResolvedValue(conversation);

    const result = await setSupraSpaceChannelGrok({
      channelId: CHANNEL_ID,
      enabled: true,
      actor: actor('admin', { _id: 'channel-admin' }),
    });

    expect(result.changed).toBe(true);
    expect(conversation.grokEnabled).toBe(true);
    expect(String(conversation.grokEnabledBy)).toBe('channel-admin');
    expect(conversation.grokEnabledAt).toBeInstanceOf(Date);
    expect(mockAuditCreate).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'Conversation',
      entityId: CHANNEL_ID,
      action: 'UPDATE',
      reason: 'Grok was turned on for this channel by Ada Lovelace.',
      changes: { grokEnabled: true },
    }));
    expect(mockMessageCreate).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: CHANNEL_ID,
      type: 'system',
      content: 'Grok was turned on for this channel by Ada Lovelace.',
    }));
    expect(result.activityMessage.content).toBe('Grok was turned on for this channel by Ada Lovelace.');
    expect(JSON.stringify(mockAuditCreate.mock.calls[0][0])).not.toMatch(/@/);
  });

  it('posts the off message when Grok is turned off', async () => {
    const conversation = channel({ grokEnabled: true });
    mockFindOne.mockResolvedValue(conversation);
    const result = await setSupraSpaceChannelGrok({
      channelId: CHANNEL_ID,
      enabled: false,
      actor: actor('admin'),
    });
    expect(result.changed).toBe(true);
    expect(conversation.grokEnabled).toBe(false);
    expect(mockMessageCreate).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Grok was turned off for this channel by Ada Lovelace.',
    }));
  });

  it('refuses someone who is not on the list and cannot manage billing', async () => {
    mockFindOne.mockResolvedValue(channel());
    await expect(setSupraSpaceChannelGrok({
      channelId: CHANNEL_ID,
      enabled: true,
      actor: actor('employee', { _id: 'member-1' }),
    })).rejects.toBeInstanceOf(ApiError);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(mockMessageCreate).not.toHaveBeenCalled();
  });

  it('includes grokEnabled and canToggleGrok on channel payloads', () => {
    expect(presentChannelGrok({ _id: CHANNEL_ID, name: 'Shop Notes' }, true)).toEqual({
      _id: CHANNEL_ID,
      name: 'Shop Notes',
      grokEnabled: false,
      canToggleGrok: true,
    });
    expect(presentChannelGrok({ _id: CHANNEL_ID, grokEnabled: true }).canToggleGrok).toBe(false);
  });
});
