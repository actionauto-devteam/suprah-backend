const mockGroupFind = jest.fn();
const mockUserFind = jest.fn();
const mockUserFindById = jest.fn();
const mockConvFindById = jest.fn();
const mockMessageCreate = jest.fn();

jest.mock('../../src/models/SupraSpaceMentionGroup.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockGroupFind(...args) },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockUserFind(...args),
    findById: (...args: unknown[]) => mockUserFindById(...args),
  },
}));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockConvFindById(...args) },
}));
jest.mock('../../src/models/SupraSpaceMessage.model', () => ({
  __esModule: true,
  default: { create: (...args: unknown[]) => mockMessageCreate(...args) },
}));
jest.mock('../../src/models/CrmLocation.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn() },
}));

import { grantGroupMentionAccess } from '../../src/services/supraspaceMentionGroups.service';

function chainLean<T>(value: T) {
  return { select: () => ({ lean: async () => value }) };
}

const organizationId = '665f0a0a0a0a0a0a0a0a0a0a';
const senderId = '665f0d0d0d0d0d0d0d0d0d0d';
const outsiderId = '665f0b0b0b0b0b0b0b0b0b0b';
const peerId = '665f0e0e0e0e0e0e0e0e0e0e';
const groupId = '665f0c0c0c0c0c0c0c0c0c0c';

function conversationDoc(overrides: Record<string, unknown> = {}) {
  const doc: any = {
    _id: '665f0f0f0f0f0f0f0f0f0f0f',
    type: 'group',
    name: 'Sales Floor',
    members: [senderId, peerId],
    admins: [senderId],
    archivedBy: [],
    leftBy: [],
    leftAt: {},
    createdBy: senderId,
    save: jest.fn(async () => doc),
    markModified: jest.fn(),
    ...overrides,
  };
  return doc;
}

describe('grantGroupMentionAccess', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGroupFind.mockReturnValue(chainLean([{
      _id: groupId,
      name: 'Lehi FMs',
      handle: 'lehi-fms',
      members: [senderId, outsiderId],
    }]));
    mockUserFind.mockReturnValue(chainLean([{ _id: outsiderId, fullName: 'Example Person' }, { _id: senderId, fullName: 'Sender' }, { _id: peerId, fullName: 'Peer' }]));
    mockUserFindById.mockReturnValue(chainLean({ _id: senderId, fullName: 'Sender' }));
    mockMessageCreate.mockResolvedValue({ _id: 'msg-activity', createdAt: new Date('2026-12-31T00:00:00.000Z') });
  });

  it('adds a mentioned group member who is not in the channel', async () => {
    const conversation = conversationDoc();
    mockConvFindById.mockResolvedValue(conversation);
    const live = { ...conversation, members: [...conversation.members] };

    const result = await grantGroupMentionAccess({
      text: 'Need @Lehi FMs',
      conversation: live,
      senderId,
      organizationId,
    });

    expect(result.addedMemberIds).toEqual([outsiderId]);
    expect(result.convertedFromDirect).toBe(false);
    expect(conversation.members.map(String)).toEqual(expect.arrayContaining([senderId, peerId, outsiderId]));
    expect(live.members.map(String)).toEqual(expect.arrayContaining([outsiderId]));
    expect(mockMessageCreate).toHaveBeenCalledWith(expect.objectContaining({ type: 'system' }));
  });

  it('converts a DM to a group chat on the same conversation when a group mention pulls someone in', async () => {
    const conversation = conversationDoc({ type: 'direct', name: null, members: [senderId, peerId] });
    mockConvFindById.mockResolvedValue(conversation);

    const result = await grantGroupMentionAccess({
      text: '@lehi-fms please look',
      conversation,
      senderId,
      organizationId,
    });

    expect(result.convertedFromDirect).toBe(true);
    expect(conversation.type).toBe('group');
    expect(conversation.name).toBe('Sender, Peer');
    expect(conversation.members.map(String)).toEqual(expect.arrayContaining([outsiderId]));
    expect(mockMessageCreate.mock.calls[0][0].content).toMatch(/now a group/);
  });

  it('does not add people to a read-only system channel', async () => {
    const conversation = conversationDoc({ name: 'DayPulse Reports' });
    const result = await grantGroupMentionAccess({
      text: '@Lehi FMs',
      conversation,
      senderId,
      organizationId,
    });
    expect(result.addedMemberIds).toEqual([]);
    expect(mockConvFindById).not.toHaveBeenCalled();
  });
});
