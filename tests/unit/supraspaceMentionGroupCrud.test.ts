const mockGroupFind = jest.fn();
const mockGroupFindOne = jest.fn();
const mockGroupCreate = jest.fn();
const mockUserFind = jest.fn();
const mockUserCount = jest.fn();
const mockLocationFindOne = jest.fn();
const mockConversationFindOne = jest.fn();

jest.mock('../../src/models/SupraSpaceMentionGroup.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockGroupFind(...args),
    findOne: (...args: unknown[]) => mockGroupFindOne(...args),
    create: (...args: unknown[]) => mockGroupCreate(...args),
  },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockUserFind(...args),
    countDocuments: (...args: unknown[]) => mockUserCount(...args),
  },
}));
jest.mock('../../src/models/CrmLocation.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockLocationFindOne(...args),
  },
}));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockConversationFindOne(...args),
  },
}));

import {
  createMentionGroup,
  listMentionGroups,
  searchMentionTargets,
} from '../../src/services/supraspaceMentionGroups.service';

function chainLean<T>(value: T) {
  return {
    select: () => ({ lean: async () => value, sort: () => ({ lean: async () => value }) }),
    sort: () => ({ lean: async () => value }),
    lean: async () => value,
  };
}

const organizationId = '665f0a0a0a0a0a0a0a0a0a0a';
const actorId = '665f0d0d0d0d0d0d0d0d0d0d';
const memberId = '665f0b0b0b0b0b0b0b0b0b0b';

describe('SupraSpace mention group CRUD', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('creates a tenant-scoped group for valid members', async () => {
    mockUserFind.mockReturnValue(chainLean([{ _id: memberId, fullName: 'Example Person', username: 'example', avatar: null, role: 'employee' }]));
    mockGroupFindOne.mockReturnValue(chainLean(null));
    mockGroupCreate.mockResolvedValue({
      toObject: () => ({
        _id: '665f0c0c0c0c0c0c0c0c0c0c',
        organizationId,
        name: 'Lehi FMs',
        handle: 'lehi-fms',
        members: [memberId],
        locationId: null,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: new Date('2026-12-31T00:00:00.000Z'),
        updatedAt: new Date('2026-12-31T00:00:00.000Z'),
      }),
    });

    const created = await createMentionGroup({
      organizationId,
      actorId,
      body: { name: 'Lehi FMs', memberIds: [memberId] },
    });

    expect(created.handle).toBe('lehi-fms');
    expect(created.token).toBe('@[Lehi FMs](group:665f0c0c0c0c0c0c0c0c0c0c)');
    expect(mockGroupCreate).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Lehi FMs',
      handle: 'lehi-fms',
    }));
  });

  it('rejects a duplicate handle in the same tenant', async () => {
    mockUserFind.mockReturnValue(chainLean([{ _id: memberId }]));
    mockGroupFindOne.mockReturnValue(chainLean({ _id: 'existing' }));

    await expect(createMentionGroup({
      organizationId,
      actorId,
      body: { name: 'Lehi FMs', memberIds: [memberId] },
    })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('lists groups with a name search', async () => {
    mockGroupFind.mockReturnValue(chainLean([{
      _id: '665f0c0c0c0c0c0c0c0c0c0c',
      organizationId,
      name: 'Lehi FMs',
      handle: 'lehi-fms',
      members: [memberId],
    }]));
    mockUserFind.mockReturnValue(chainLean([{ _id: memberId, fullName: 'Example Person', username: 'example' }]));

    const groups = await listMentionGroups(organizationId, 'lehi');
    expect(groups).toHaveLength(1);
    expect(mockGroupFind).toHaveBeenCalledWith(expect.objectContaining({
      isActive: true,
      $or: expect.any(Array),
    }));
  });

  it('returns groups alongside people for mention autocomplete', async () => {
    mockGroupFind.mockReturnValue(chainLean([{
      _id: '665f0c0c0c0c0c0c0c0c0c0c',
      organizationId,
      name: 'Lehi FMs',
      handle: 'lehi-fms',
      members: [memberId],
    }]));
    mockUserFind.mockReturnValue(chainLean([{ _id: memberId, fullName: 'Example Person', username: 'example', avatar: null, role: 'employee' }]));

    const result = await searchMentionTargets({
      organizationId,
      actorId,
      query: 'lehi',
    });

    expect(result.groups[0]).toMatchObject({ type: 'group', handle: 'lehi-fms' });
    expect(result.people).toEqual([]);
  });
});
