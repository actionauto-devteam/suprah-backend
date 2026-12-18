const mockPush = jest.fn();
const mockMention = jest.fn();
const mockMsgFind = jest.fn();
const mockMsgFindById = jest.fn();
const mockMsgFindOneAndUpdate = jest.fn();
const mockConvFindById = jest.fn();

jest.mock('node-cron', () => ({
  __esModule: true,
  default: { schedule: jest.fn() },
}));
jest.mock('../../src/controllers/supraspace.controller', () => ({
  pushToConversationMembers: (...args: unknown[]) => mockPush(...args),
  notifyMentionedMembers: (...args: unknown[]) => mockMention(...args),
}));
jest.mock('../../src/socket/supraspace.socket', () => ({
  getIO: () => ({ to: () => ({ emit: jest.fn() }) }),
}));
jest.mock('../../src/models/SupraSpaceMessage.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockMsgFind(...args),
    findById: (...args: unknown[]) => mockMsgFindById(...args),
    findOneAndUpdate: (...args: unknown[]) => mockMsgFindOneAndUpdate(...args),
  },
}));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockConvFindById(...args),
  },
}));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { releaseDueSupraSpaceMessages } from '../../src/schedulers/supraspaceScheduledMessage.scheduler';

function thenable<T>(value: T) {
  const query: any = {
    populate: () => query,
    select: () => query,
    sort: () => query,
    limit: () => query,
    lean: async () => value,
    then(resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) {
      return Promise.resolve(value).then(resolve, reject);
    },
  };
  return query;
}

describe('scheduled SupraSpace channel messages', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockPush.mockResolvedValue(undefined);
    mockMention.mockResolvedValue(undefined);
  });

  it('pushes the channel and notifies @mentions when a scheduled message is released', async () => {
    const conversation = {
      _id: 'conv1',
      name: 'Sales Floor',
      members: ['sender1', 'member1'],
      archivedBy: [],
      deletedFor: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const message = {
      _id: 'msg1',
      conversationId: 'conv1',
      sender: { _id: 'sender1', fullName: 'Jason Berry', organizationId: 'org1' },
      content: 'Hey @all the lot is open',
      gif: null,
      toObject: () => ({ _id: 'msg1' }),
    };

    mockMsgFind.mockReturnValue(thenable([{ _id: 'msg1' }]));
    mockMsgFindOneAndUpdate.mockReturnValue(thenable({ _id: 'msg1' }));
    mockMsgFindById.mockReturnValue(thenable(message));
    mockConvFindById.mockResolvedValue(conversation);

    await releaseDueSupraSpaceMessages();

    expect(mockPush).toHaveBeenCalledWith(
      conversation,
      'sender1',
      'Sales Floor',
      expect.stringContaining('Jason Berry:'),
      'Hey @all the lot is open',
      'msg1',
    );
    expect(mockMention).toHaveBeenCalledWith({
      text: 'Hey @all the lot is open',
      conversation,
      senderId: 'sender1',
      organizationId: 'org1',
      messageId: 'msg1',
    });
  });

  it('does not run mention delivery for a scheduled message with no text', async () => {
    const conversation = {
      _id: 'conv1',
      name: 'Sales Floor',
      members: ['sender1', 'member1'],
      archivedBy: [],
      deletedFor: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const message = {
      _id: 'msg2',
      conversationId: 'conv1',
      sender: { _id: 'sender1', fullName: 'Jason Berry', organizationId: 'org1' },
      content: '   ',
      gif: { url: 'https://example.test/gif.gif' },
      toObject: () => ({ _id: 'msg2' }),
    };

    mockMsgFind.mockReturnValue(thenable([{ _id: 'msg2' }]));
    mockMsgFindOneAndUpdate.mockReturnValue(thenable({ _id: 'msg2' }));
    mockMsgFindById.mockReturnValue(thenable(message));
    mockConvFindById.mockResolvedValue(conversation);

    await releaseDueSupraSpaceMessages();

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockMention).not.toHaveBeenCalled();
  });
});
