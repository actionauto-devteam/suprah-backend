const mockCrmFind = jest.fn();
const mockUserFindOne = jest.fn();

jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { find: (...args: unknown[]) => mockCrmFind(...args) },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockUserFindOne(...args) },
}));
jest.mock('../../src/utils/crmStaff', () => ({ orgIdVariants: (orgId: string) => [orgId] }));

import mongoose from 'mongoose';
import { ownerForLeadDeal } from '../../src/services/dealDesk/ownerFallback';

const orgId = new mongoose.Types.ObjectId().toHexString();
const repId = new mongoose.Types.ObjectId().toHexString();
const onlineId = new mongoose.Types.ObjectId().toHexString();
const jasonId = new mongoose.Types.ObjectId().toHexString();

beforeEach(() => {
  jest.clearAllMocks();
  mockCrmFind.mockReturnValue({
    select: () => ({
      limit: () => ({
        lean: async () => [
          { _id: repId, fullName: 'Toni Sales', email: 'toni@example.com' },
          { _id: onlineId, fullName: 'Online Rep', email: 'online@example.com' },
          { _id: jasonId, fullName: 'Jason Berry', email: 'jason@example.com' },
        ],
      }),
    }),
  });
  mockUserFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
});

describe('ownerForLeadDeal', () => {
  it('uses the lead sales rep even when a manager started the deal', async () => {
    await expect(ownerForLeadDeal(orgId, { assignedTo: repId, onlineRep: onlineId }, { id: jasonId, name: 'Jason Berry', role: 'manager' }))
      .resolves.toEqual({ id: repId, name: 'Toni Sales' });
  });

  it('uses the online rep when the lead has no sales rep', async () => {
    await expect(ownerForLeadDeal(orgId, { onlineRep: onlineId }, { id: jasonId, name: 'Jason Berry', role: 'manager' }))
      .resolves.toEqual({ id: onlineId, name: 'Online Rep' });
  });

  it('falls back to the requester only when the lead has no rep and the requester is a salesperson', async () => {
    await expect(ownerForLeadDeal(orgId, {}, { id: jasonId, name: 'Sam Sales', role: 'employee' }))
      .resolves.toEqual({ id: jasonId, name: 'Sam Sales' });
    await expect(ownerForLeadDeal(orgId, {}, { id: jasonId, name: 'Jason Berry', role: 'manager' }))
      .resolves.toBeNull();
  });
});
