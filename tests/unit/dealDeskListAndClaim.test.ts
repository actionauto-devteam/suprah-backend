const mockFind = jest.fn();
const mockCount = jest.fn();
const mockFindOne = jest.fn();
const mockContext = jest.fn();
const mockLeadIds = jest.fn();
const mockClaimDeal = jest.fn();
const mockTake = jest.fn();
const mockSummarize = jest.fn();

jest.mock('../../src/services/dealDesk/access', () => {
  const actual = jest.requireActual('../../src/services/dealDesk/access');
  return {
    ...actual,
    contextFromRequest: (...args: unknown[]) => mockContext(...args),
    leadIdsVisibleToSalesperson: (...args: unknown[]) => mockLeadIds(...args),
  };
});

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockFind(...args),
    countDocuments: (...args: unknown[]) => mockCount(...args),
    findOne: (...args: unknown[]) => mockFindOne(...args),
    findById: jest.fn(),
    aggregate: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../../src/services/dealDesk/duplicateStockQuery', () => ({
  findOpenDuplicateStock: jest.fn(),
  summarizeDeals: (...args: unknown[]) => mockSummarize(...args),
}));

jest.mock('../../src/services/dealDesk/flags', () => ({
  vehicleSoldGuardEnabled: () => false,
  duplicateStockWarningEnabled: () => false,
  dealBuilderRankingV2Enabled: () => false,
  multiTradeEnabled: () => false,
  purchaseContractEnabled: () => false,
}));

jest.mock('../../src/services/dealDesk/vehicleSoldGuard', () => ({
  vehicleSoldListFilter: () => null,
  sweepVehicleSold: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/assignment', () => ({
  claimDeal: (...args: unknown[]) => mockClaimDeal(...args),
  acceptOffer: jest.fn(),
  declineOffer: jest.fn(),
  emitPresence: jest.fn(),
  listPresence: jest.fn(),
  offerNext: jest.fn(),
  onLeaveFi: jest.fn(),
  releaseDeal: jest.fn(),
  setAvailability: jest.fn(),
  assignDeal: jest.fn(),
  announceReadyForFi: jest.fn(),
  reattachFm: jest.fn(),
  decrementFm: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/takeSalesperson', () => ({
  takeDealSalesperson: (...args: unknown[]) => mockTake(...args),
}));

jest.mock('../../src/services/dealDesk/serialize', () => ({
  toDealDetail: (deal: unknown) => deal,
  toDealSummary: (deal: unknown) => deal,
  toMessageDTO: (row: unknown) => row,
}));

import mongoose from 'mongoose';
import { rolesFor, type Actor } from '../../src/services/dealDesk/access';
import { claimHandler, listDeals, takeSalespersonHandler } from '../../src/controllers/dealDesk.controller';

const orgId = new mongoose.Types.ObjectId().toHexString();
const salesId = new mongoose.Types.ObjectId().toHexString();
const actor: Actor = { id: salesId, name: 'Sam Sales', email: 'sam@example.com', role: 'employee', orgId };
const salesRoles = rolesFor(actor, { managerIds: [], reviewerIds: [], financeManagerIds: [] } as any);
const fmRoles = rolesFor(actor, { managerIds: [], reviewerIds: [], financeManagerIds: [salesId] } as any);

function mockRes() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function invoke(handler: Function, req: any) {
  const res = mockRes();
  return new Promise<{ res: any; err: any }>((resolve) => {
    const next = (err?: unknown) => resolve({ res, err: err ?? null });
    res.json = jest.fn(() => {
      resolve({ res, err: null });
      return res;
    });
    handler(req, res, next);
  });
}

function chain(rows: unknown[]) {
  const lean = async () => rows;
  const afterSort: any = {
    skip: () => ({
      limit: () => ({ lean }),
    }),
    limit: () => ({ lean }),
    lean,
  };
  return {
    select: () => ({
      sort: () => afterSort,
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockLeadIds.mockResolvedValue([]);
  mockSummarize.mockImplementation(async (_org: string, deals: unknown[]) => deals);
  mockFind.mockReturnValue(chain([]));
  mockCount.mockResolvedValue(0);
});

describe('listDeals salesperson drafts', () => {
  it('lets a salesperson see unassigned drafts', async () => {
    mockContext.mockResolvedValue({ actor, roles: salesRoles, settings: {} });
    const req: any = { query: { scope: 'drafts' }, crmUser: { _id: salesId }, orgId };
    const { err } = await invoke(listDeals, req);
    expect(err).toBeNull();
    expect(mockFind).toHaveBeenCalled();
    const filter = mockFind.mock.calls[0][0];
    expect(filter.stage).toBe('draft');
    expect(filter.$or).toEqual(expect.arrayContaining([
      { salesperson: { $exists: false } },
      { salesperson: null },
      { 'salesperson.id': { $exists: false } },
      { 'salesperson.id': null },
    ]));
  });

  it('keeps Follow Up off the All open list and still returns a follow_up count', async () => {
    mockContext.mockResolvedValue({ actor, roles: salesRoles, settings: {} });
    const DealDeskDeal = require('../../src/models/DealDeskDeal.model').default;
    DealDeskDeal.aggregate.mockResolvedValue([{ _id: 'follow_up', count: 2 }, { _id: 'submitted', count: 1 }]);
    const req: any = { query: { scope: 'open' }, crmUser: { _id: salesId }, orgId };
    const { res, err } = await invoke(listDeals, req);
    expect(err).toBeNull();
    const filter = mockFind.mock.calls[0][0];
    expect(filter.stage.$in).not.toContain('follow_up');
    expect(DealDeskDeal.aggregate.mock.calls[0][0][0].$match.stage.$in).toContain('follow_up');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        counts: expect.objectContaining({ follow_up: 2, submitted: 1 }),
      }),
    }));
  });

  it('searches closed deals by stock number and skips the newest-N cap', async () => {
    mockContext.mockResolvedValue({ actor, roles: salesRoles, settings: {} });
    mockFind.mockReturnValue(chain([{ dealNumber: 1842, stage: 'funded', vehicle: { stockNumber: 'L23374' } }]));
    mockCount.mockResolvedValue(1);
    const req: any = { query: { scope: 'closed', q: 'L23374', limit: '500' }, crmUser: { _id: salesId }, orgId };
    const { res, err } = await invoke(listDeals, req);
    expect(err).toBeNull();
    const filter = mockFind.mock.calls[0][0];
    expect(filter.stage.$in).toEqual(expect.arrayContaining(['signed', 'funded', 'cancelled']));
    const searchClause = (filter.$and || []).find((clause: any) => Array.isArray(clause.$or));
    expect(searchClause.$or).toEqual(expect.arrayContaining([
      { 'vehicle.stockNumber': expect.objectContaining({ $regex: 'L23374', $options: 'i' }) },
      { 'vehicle.vin': expect.objectContaining({ $regex: 'L23374', $options: 'i' }) },
    ]));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ total: 1, limit: 0 }),
    }));
  });

  it('filters the queue by follow_up and returns stage counts', async () => {
    mockContext.mockResolvedValue({ actor, roles: salesRoles, settings: {} });
    const DealDeskDeal = require('../../src/models/DealDeskDeal.model').default;
    DealDeskDeal.aggregate.mockResolvedValue([{ _id: 'follow_up', count: 2 }]);
    const req: any = { query: { scope: 'follow_up' }, crmUser: { _id: salesId }, orgId };
    const { res, err } = await invoke(listDeals, req);
    expect(err).toBeNull();
    const filter = mockFind.mock.calls[0][0];
    expect(filter.stage).toBe('follow_up');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        counts: expect.objectContaining({ follow_up: 2 }),
      }),
    }));
  });
});

describe('claim vs take-salesperson', () => {
  it('keeps POST claim restricted to Finance Managers', async () => {
    mockContext.mockResolvedValue({ actor, roles: salesRoles, settings: {} });
    mockFindOne.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      stage: 'ready_for_fi',
      salesperson: { id: salesId },
    });
    const req: any = { params: { id: new mongoose.Types.ObjectId().toHexString() }, crmUser: { _id: salesId }, orgId };
    const { err } = await invoke(claimHandler, req);
    expect(err).toMatchObject({
      statusCode: 403,
      message: 'Only Finance Managers can claim deals.',
    });
    expect(mockClaimDeal).not.toHaveBeenCalled();
  });

  it('lets a Finance Manager use the original claim handler', async () => {
    const deal = { _id: new mongoose.Types.ObjectId(), stage: 'ready_for_fi', salesperson: { id: salesId } };
    mockContext.mockResolvedValue({ actor, roles: fmRoles, settings: {} });
    mockFindOne.mockResolvedValue(deal);
    const DealDeskDeal = require('../../src/models/DealDeskDeal.model').default;
    DealDeskDeal.findById.mockResolvedValue(deal);
    mockClaimDeal.mockResolvedValue(deal);
    const req: any = { params: { id: String(deal._id) }, body: {}, crmUser: { _id: salesId }, orgId };
    const { res, err } = await invoke(claimHandler, req);
    expect(err).toBeNull();
    expect(mockClaimDeal).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('lets a salesperson take an unassigned deal through take-salesperson', async () => {
    const deal = { _id: new mongoose.Types.ObjectId(), stage: 'draft', salesperson: undefined };
    mockContext.mockResolvedValue({ actor, roles: salesRoles, settings: {} });
    mockFindOne.mockResolvedValue(deal);
    mockTake.mockResolvedValue({ ...deal, salesperson: { id: salesId, name: actor.name } });
    const req: any = { params: { id: String(deal._id) }, crmUser: { _id: salesId }, orgId };
    const { res, err } = await invoke(takeSalespersonHandler, req);
    expect(err).toBeNull();
    expect(mockTake).toHaveBeenCalledWith(actor, String(deal._id));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({ deal: expect.objectContaining({ salesperson: { id: salesId, name: actor.name } }) }),
    }));
  });
});
