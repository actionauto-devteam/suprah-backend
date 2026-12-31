const mockLeadFind = jest.fn();
const mockLeadFindOne = jest.fn();
const mockLeadUpdate = jest.fn();
const mockDealFindOne = jest.fn();
const mockDealFindOneAndUpdate = jest.fn();
const mockResolveCrmStaff = jest.fn();
const mockLogEvent = jest.fn();
const mockEmit = jest.fn();

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockLeadFind(...args),
    findOne: (...args: unknown[]) => mockLeadFindOne(...args),
    updateOne: (...args: unknown[]) => mockLeadUpdate(...args),
  },
}));

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockDealFindOne(...args),
    findOneAndUpdate: (...args: unknown[]) => mockDealFindOneAndUpdate(...args),
  },
}));

jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskSettings: { findOneAndUpdate: jest.fn() },
}));

jest.mock('../../src/utils/crmStaff', () => ({
  orgIdVariants: (orgId: string) => [orgId],
  resolveCrmStaff: (...args: unknown[]) => mockResolveCrmStaff(...args),
}));

jest.mock('../../src/services/dealDesk/queue', () => ({
  logEvent: (...args: unknown[]) => mockLogEvent(...args),
  postSystemMessage: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/realtime', () => ({
  emitDealChanged: (...args: unknown[]) => mockEmit(...args),
}));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import mongoose from 'mongoose';
import {
  canOpenOnDealDesk,
  canViewDeal,
  rolesFor,
  salespersonDraftListOr,
  type Actor,
} from '../../src/services/dealDesk/access';
import { takeDealSalesperson, TAKE_SALESPERSON_CLAIMED_MESSAGE } from '../../src/services/dealDesk/takeSalesperson';
import { ApiError } from '../../src/utils/ApiError';

const orgId = new mongoose.Types.ObjectId().toHexString();
const salesId = new mongoose.Types.ObjectId().toHexString();
const otherId = new mongoose.Types.ObjectId().toHexString();
const staffUserId = new mongoose.Types.ObjectId().toHexString();
const dealId = new mongoose.Types.ObjectId().toHexString();
const leadId = new mongoose.Types.ObjectId().toHexString();

const sales: Actor = { id: salesId, name: 'Sam Sales', email: 'sam@example.com', role: 'employee', orgId };
const other: Actor = { id: otherId, name: 'Toni Sales', email: 'toni@example.com', role: 'employee', orgId };
const salesRoles = rolesFor(sales, { managerIds: [], reviewerIds: [], financeManagerIds: [] } as any);
const fmRoles = rolesFor(sales, { managerIds: [], reviewerIds: [], financeManagerIds: [salesId] } as any);

beforeEach(() => {
  jest.clearAllMocks();
  mockResolveCrmStaff.mockResolvedValue({ userId: staffUserId, actorId: salesId, name: sales.name, role: 'employee' });
  mockLeadUpdate.mockResolvedValue({ modifiedCount: 1 });
  mockLogEvent.mockResolvedValue(undefined);
});

describe('canOpenOnDealDesk unassigned drafts', () => {
  it('lets a salesperson open an unassigned draft', () => {
    expect(canOpenOnDealDesk(sales, salesRoles, { stage: 'draft' })).toBe(true);
    expect(canViewDeal(sales, salesRoles, { stage: 'draft' } as any)).toBe(false);
  });

  it('lets a salesperson open a draft whose linked lead is theirs or unassigned', () => {
    const assignedDraft = { stage: 'draft', salesperson: { id: otherId } };
    expect(canOpenOnDealDesk(sales, salesRoles, assignedDraft)).toBe(false);
    expect(canOpenOnDealDesk(sales, salesRoles, assignedDraft, { lead: { assignedTo: staffUserId }, staffUserId })).toBe(true);
    expect(canOpenOnDealDesk(sales, salesRoles, assignedDraft, { lead: { assignedTo: null }, staffUserId })).toBe(true);
    expect(canOpenOnDealDesk(sales, salesRoles, assignedDraft, { lead: { assignedTo: otherId }, staffUserId })).toBe(false);
  });

  it('still hides someone else\'s assigned draft from a salesperson', () => {
    expect(canOpenOnDealDesk(sales, salesRoles, { stage: 'draft', salesperson: { id: otherId }, createdBy: { id: otherId } })).toBe(false);
    expect(canOpenOnDealDesk(other, salesRoles, { stage: 'draft', salesperson: { id: salesId } })).toBe(false);
  });
});

describe('salesperson draft list visibility', () => {
  it('includes unassigned drafts in a salesperson list filter', () => {
    const ors = salespersonDraftListOr(salesId, [leadId]);
    expect(ors).toEqual(expect.arrayContaining([
      { salesperson: { $exists: false } },
      { salesperson: null },
      { 'salesperson.id': { $exists: false } },
      { 'salesperson.id': null },
      { 'customer.leadId': { $in: [leadId] } },
    ]));
    expect(ors.some((clause) => String((clause as any)['salesperson.id']) === salesId)).toBe(true);
  });
});

describe('takeDealSalesperson', () => {
  const unassigned = {
    _id: dealId,
    stage: 'draft',
    dealNumber: 12,
    customer: { leadId },
    salesperson: undefined,
  };

  it('atomically claims an unassigned deal and syncs an unassigned linked lead', async () => {
    const claimed = { ...unassigned, salesperson: { id: salesId, name: sales.name } };
    mockDealFindOne.mockResolvedValue(unassigned);
    mockDealFindOneAndUpdate.mockResolvedValue(claimed);

    await expect(takeDealSalesperson(sales, dealId)).resolves.toBe(claimed);
    expect(mockDealFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: unassigned._id,
        $or: expect.arrayContaining([{ 'salesperson.id': { $exists: false } }, { salesperson: null }]),
      }),
      { $set: { salesperson: { id: expect.anything(), name: sales.name }, lastActivityAt: expect.any(Date), financeManager: { id: expect.anything(), name: sales.name } } },
      { new: true },
    );
    expect(mockLeadUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: leadId,
        $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }],
      }),
      { $set: { assignedTo: expect.anything(), assignedAt: expect.any(Date) } },
    );
    expect(String(mockLeadUpdate.mock.calls[0][1].$set.assignedTo)).toBe(staffUserId);
  });

  it('returns 200-equivalent success when the caller already owns the deal', async () => {
    const mine = { ...unassigned, salesperson: { id: salesId, name: sales.name } };
    mockDealFindOne.mockResolvedValue(mine);
    await expect(takeDealSalesperson(sales, dealId)).resolves.toBe(mine);
    expect(mockDealFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns 409 when another salesperson already claimed the deal', async () => {
    mockDealFindOne.mockResolvedValue({ ...unassigned, salesperson: { id: otherId, name: other.name } });
    await expect(takeDealSalesperson(sales, dealId)).rejects.toMatchObject({
      statusCode: 409,
      message: TAKE_SALESPERSON_CLAIMED_MESSAGE,
    });
    expect(mockDealFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns 409 when a concurrent claim wins the atomic update', async () => {
    mockDealFindOne
      .mockResolvedValueOnce(unassigned)
      .mockResolvedValueOnce({ ...unassigned, salesperson: { id: otherId, name: other.name } });
    mockDealFindOneAndUpdate.mockResolvedValue(null);
    await expect(takeDealSalesperson(sales, dealId)).rejects.toMatchObject({
      statusCode: 409,
      message: TAKE_SALESPERSON_CLAIMED_MESSAGE,
    });
  });
});

describe('Finance Manager claim stays separate', () => {
  it('does not treat a plain salesperson as a Finance Manager', () => {
    expect(salesRoles.isFm).toBe(false);
    expect(fmRoles.isFm).toBe(true);
    expect(salesRoles.isStaff).toBe(false);
  });
});
