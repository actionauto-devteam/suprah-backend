/**
 * Moving a deal back must keep the assigned Finance Manager.
 */
const mockFindOne = jest.fn();
const mockContext = jest.fn();
const mockTransition = jest.fn();

jest.mock('../../src/services/dealDesk/access', () => {
  const actual = jest.requireActual('../../src/services/dealDesk/access');
  return {
    ...actual,
    contextFromRequest: (...args: unknown[]) => mockContext(...args),
  };
});

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockFindOne(...args),
    findById: jest.fn(),
    find: jest.fn(),
    aggregate: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../../src/services/dealDesk/queue', () => ({
  transition: (...args: unknown[]) => mockTransition(...args),
  logEvent: jest.fn(),
  postSystemMessage: jest.fn(),
}));

jest.mock('../../src/services/dealDesk/serialize', () => ({
  toDealDetail: (deal: unknown) => deal,
  toDealSummary: (deal: unknown) => deal,
  toMessageDTO: (row: unknown) => row,
}));

jest.mock('../../src/services/dealDesk/assignment', () => ({
  claimDeal: jest.fn(),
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
}));

jest.mock('../../src/services/dealDesk/flags', () => ({
  vehicleSoldGuardEnabled: () => false,
  duplicateStockWarningEnabled: () => false,
  dealBuilderRankingV2Enabled: () => false,
  multiTradeEnabled: () => false,
  purchaseContractEnabled: () => false,
}));

import mongoose from 'mongoose';
import { rolesFor, type Actor } from '../../src/services/dealDesk/access';
import { backStepHandler, moveStageBack } from '../../src/controllers/dealDesk.controller';

const orgId = new mongoose.Types.ObjectId().toHexString();
const dealId = new mongoose.Types.ObjectId().toHexString();
const managerId = new mongoose.Types.ObjectId().toHexString();
const fmId = new mongoose.Types.ObjectId().toHexString();
const actor: Actor = { id: managerId, name: 'Desk Manager', email: 'desk@example.com', role: 'manager', orgId };
const roles = rolesFor(actor, { managerIds: [managerId], reviewerIds: [managerId], financeManagerIds: [] } as any);
const enteredAt = new Date('2026-12-30T17:40:00.000Z');

function workingDeal() {
  return {
    _id: dealId,
    organizationId: new mongoose.Types.ObjectId(orgId),
    dealNumber: 440,
    stage: 'working',
    stageEnteredAt: enteredAt,
    stageHistory: [
      { stage: 'structured', enteredAt: new Date('2026-12-30T16:00:00.000Z') },
      { stage: 'working', enteredAt },
    ],
    financeManager: { id: fmId, name: 'Dakota' },
    customer: { firstName: 'Test', lastName: 'Customer' },
  };
}

function invoke(handler: Function, req: any) {
  const res: any = {};
  res.status = jest.fn(() => res);
  return new Promise<{ body: any; err: any }>((resolve) => {
    const next = (err?: unknown) => resolve({ body: null, err: err ?? null });
    res.json = jest.fn((body: unknown) => {
      resolve({ body, err: null });
      return res;
    });
    handler(req, res, next);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockContext.mockResolvedValue({ actor, roles, settings: {} });
});

describe('stage move keeps the Finance Manager', () => {
  it('move back from Working to Structured does not clear the FM', async () => {
    const deal = workingDeal();
    mockFindOne.mockResolvedValue(deal);
    mockTransition.mockImplementation(async (_deal: unknown, to: string) => ({
      ...deal,
      stage: to,
      financeManager: deal.financeManager,
    }));

    const { err } = await invoke(moveStageBack, {
      params: { id: dealId },
      body: { reason: 'Needs another look', to: 'structured' },
    });

    expect(err).toBeNull();
    expect(mockTransition).toHaveBeenCalledTimes(1);
    const opts = mockTransition.mock.calls[0][3];
    expect(opts.unset || []).not.toContain('financeManager');
    expect(opts.set?.financeManager).toBeUndefined();
    expect(mockTransition.mock.calls[0][1]).toBe('structured');
  });

  it('back a step from Working to Structured does not clear the FM', async () => {
    const deal = workingDeal();
    mockFindOne.mockResolvedValue(deal);
    mockTransition.mockImplementation(async (_deal: unknown, to: string) => ({
      ...deal,
      stage: to,
      financeManager: deal.financeManager,
    }));

    const { err, body } = await invoke(backStepHandler, {
      params: { id: dealId },
      body: { reason: 'Sale price needs a fix' },
    });

    expect(err).toBeNull();
    const opts = mockTransition.mock.calls[0][3];
    expect(opts.unset || []).not.toContain('financeManager');
    expect(body.data.deal.financeManager.name).toBe('Dakota');
  });
});
