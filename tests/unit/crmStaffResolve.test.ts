const mockExists = jest.fn();
const mockFindOne = jest.fn();

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    exists: (...args: unknown[]) => mockExists(...args),
    findOne: (...args: unknown[]) => mockFindOne(...args),
    find: jest.fn(),
  },
}));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import mongoose from 'mongoose';
import { resolveCrmStaff } from '../../src/utils/crmStaff';
import { inboxScopeCondition, plainSalesRepLeadCondition } from '../../src/utils/leadRepAccess';

jest.mock('../../src/utils/leadRepSlot', () => ({ repSlotForUser: jest.fn().mockResolvedValue('sales') }));

const orgId = new mongoose.Types.ObjectId().toHexString();
const crmId = new mongoose.Types.ObjectId().toHexString();
const staffId = new mongoose.Types.ObjectId().toHexString();
const now = new Date('2026-12-22T16:03:00.000Z');

beforeEach(() => {
  mockExists.mockReset();
  mockFindOne.mockReset();
  mockExists.mockResolvedValue(null);
  mockFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
});

describe('resolveCrmStaff', () => {
  it('matches a staff User by the CRM user id when those ids are the same', async () => {
    mockExists.mockImplementation(async (query: any) => (String(query._id) === crmId ? { _id: crmId } : null));
    await expect(resolveCrmStaff(orgId, { _id: crmId, role: 'employee', email: 'rep@example.com', fullName: 'Riley' })).resolves.toMatchObject({
      userId: crmId,
      actorId: crmId,
    });
  });

  it('falls back to CrmUser.userId when the CRM id is not a staff User id', async () => {
    mockExists.mockImplementation(async (query: any) => (String(query._id) === staffId ? { _id: staffId } : null));
    await expect(resolveCrmStaff(orgId, { _id: crmId, userId: staffId, role: 'employee', email: 'rep@example.com' })).resolves.toMatchObject({
      userId: staffId,
      actorId: crmId,
    });
  });

  it('matches email case-insensitively after trimming', async () => {
    mockFindOne.mockReturnValue({ select: () => ({ lean: async () => ({ _id: staffId }) }) });
    const staff = await resolveCrmStaff(orgId, { _id: crmId, role: 'employee', email: '  Riley.Rep@Example.COM  ', fullName: 'Riley' });
    expect(staff.userId).toBe(staffId);
    expect(mockFindOne).toHaveBeenCalledWith(expect.objectContaining({
      email: { $regex: '^Riley\\.Rep@Example\\.COM$', $options: 'i' },
    }));
  });

  it('leaves userId empty when no staff User can be mapped', async () => {
    await expect(resolveCrmStaff(orgId, { _id: crmId, role: 'employee', email: 'missing@example.com' })).resolves.toMatchObject({
      userId: null,
      actorId: crmId,
    });
  });
});

describe('inbox access after a failed staff match', () => {
  it('does not hide a sales rep own leads when resolveCrmStaff cannot map a User id', async () => {
    const staff = await resolveCrmStaff(orgId, { _id: crmId, role: 'employee', email: 'missing@example.com' });
    expect(staff.userId).toBeNull();
    const condition = await inboxScopeCondition(orgId, { userId: staff.userId, actorId: staff.actorId, canManage: false, role: 'employee' }, now);
    expect(condition).toEqual(plainSalesRepLeadCondition(null, now, crmId, { ids: [crmId], names: [] }));
    expect(JSON.stringify(condition)).toContain(crmId);
  });
});
