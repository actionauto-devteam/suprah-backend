/**
 * Stale "sold on another deal" hold: deal #485 stayed flagged "sold on deal #252"
 * after #252 was moved back and cancelled. The stored flag must be re-checked.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

const mockFind = jest.fn();
const mockFindById = jest.fn();
const mockUpdateOne = jest.fn();
const mockVehicleFindOne = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockFind(...args),
    findOne: jest.fn(),
    findById: (...args: unknown[]) => mockFindById(...args),
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
  },
}));
jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: {
    find: () => ({ select: () => ({ lean: async () => [] }) }),
    findOne: (...args: unknown[]) => mockVehicleFindOne(...args),
  },
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({ attachStoredEligibilityRules: async (_o: unknown, r: unknown) => r }));
jest.mock('../../src/services/dealDesk/queue', () => ({ postSystemMessage: jest.fn(), logEvent: jest.fn() }));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { findById: () => ({ select: () => ({ lean: async () => null }) }) } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findById: () => ({ select: () => ({ lean: async () => null }) }) } }));
jest.mock('../../src/models/Notification.model', () => ({ __esModule: true, NOTIFICATION_CATEGORIES: ['crm'], default: { create: jest.fn() } }));
jest.mock('../../src/services/crmPush.service', () => ({ __esModule: true, default: { sendToUsers: jest.fn() } }));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToCrmUser: jest.fn(), emitToUser: jest.fn() }));
jest.mock('../../src/services/dealDesk/realtime', () => ({ emitDealChanged: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), error: jest.fn() } }));

import {
  dealCountsAsSold,
  refreshStaleVehicleSold,
  releaseSoldFlagsFromDeal,
  resetVehicleSoldSweepThrottle,
  sweepVehicleSold,
} from '../../src/services/dealDesk/vehicleSoldGuard';
import { evaluateAutoAdvanceHolds } from '../../src/services/dealDesk/autoAdvanceHolds';

const CAMRY = { stockNumber: 'L23374', vin: '4T1T11AK5PU755272' };

function chain(rows: unknown[]) {
  const c: any = { lean: async () => rows, select: () => c, limit: () => c, sort: () => c };
  return c;
}

function held485(extra: Record<string, unknown> = {}) {
  return {
    _id: 'deal485',
    organizationId: 'org1',
    dealNumber: 485,
    stage: 'picked_up',
    vehicle: { ...CAMRY },
    vehicleSold: {
      at: new Date('2026-12-28T20:00:00Z'),
      source: 'deal',
      soldOnDealId: 'deal252',
      soldOnDealNumber: 252,
      stockNumber: 'L23374',
      vin: CAMRY.vin,
      resolvedAt: null,
    },
    autoAdvanceHold: {
      at: new Date(),
      reasons: [
        { code: 'stock_conflict', label: 'Stock or VIN sold on deal #252' },
        { code: 'vehicle_unavailable', label: 'Stock L23374 sold on Deal #252' },
      ],
    },
    ...extra,
  };
}

/** db state: deals by id, sold deals returned by canonical lookup, flagged rows for release/sweep. */
function setup(opts: { byId: Record<string, any>; soldDeals?: any[]; flagged?: any[]; inventory?: any }) {
  const state = { ...opts.byId };
  mockFindById.mockImplementation((id: unknown) => {
    const row = state[String(id)] || null;
    const p: any = Promise.resolve(row);
    p.select = () => ({ lean: async () => row });
    p.lean = async () => row;
    return p;
  });
  mockFind.mockImplementation((filter: any) => {
    if (filter?.['vehicleSold.soldOnDealId'] || filter?.['vehicleSold.source'] === 'deal') return chain(opts.flagged || []);
    const stages: string[] = filter?.stage?.$in || [];
    if (stages.includes('signed')) return chain(opts.soldDeals || []);
    return chain([]);
  });
  mockVehicleFindOne.mockReturnValue({
    select: () => ({ lean: async () => opts.inventory ?? { _id: 'v1', ...CAMRY, status: 'Ready for Sale', isDeleted: false, isArchived: false } }),
  });
  mockUpdateOne.mockImplementation(async (filter: any, update: any) => {
    const row = state[String(filter._id)];
    if (row && update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (k.startsWith('vehicleSold.')) row.vehicleSold = { ...(row.vehicleSold || {}), [k.slice('vehicleSold.'.length)]: v };
        else if (k === 'autoAdvanceHold') row.autoAdvanceHold = v;
      }
    }
    if (row && update.$unset && 'autoAdvanceHold' in update.$unset) row.autoAdvanceHold = undefined;
    return { modifiedCount: 1 };
  });
  return state;
}

beforeEach(() => {
  delete process.env.DEAL_DESK_VEHICLE_SOLD_GUARD;
  jest.clearAllMocks();
  resetVehicleSoldSweepThrottle();
});

describe('which deals count as sold', () => {
  test('only Signed/Funded deals that are not Dead', () => {
    expect(dealCountsAsSold({ stage: 'signed' })).toBe(true);
    expect(dealCountsAsSold({ stage: 'funded' })).toBe(true);
    expect(dealCountsAsSold({ stage: 'cancelled' })).toBe(false);
    expect(dealCountsAsSold({ stage: 'in_fi' })).toBe(false);
    expect(dealCountsAsSold({ stage: 'signed', dead: { at: new Date() } })).toBe(false);
  });
});

describe('#485 held by cancelled #252', () => {
  test('cancelled #252 releases #485 and clears the stored sold hold', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'cancelled', vehicle: { ...CAMRY } },
      },
      soldDeals: [],
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeTruthy();
    expect(after.autoAdvanceHold).toBeUndefined();
    const reasons = evaluateAutoAdvanceHolds(after, { otherDeals: [], vehicle: null } as any);
    expect(reasons.some((r) => /sold on deal #252/i.test(r.label))).toBe(false);
  });

  test('#252 moved back from Signed to In F&I (not cancelled) also releases #485', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'in_fi', vehicle: { ...CAMRY } },
      },
      soldDeals: [],
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeTruthy();
  });

  test('#252 marked Dead while still Signed releases #485', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'signed', dead: { at: new Date() }, vehicle: { ...CAMRY } },
      },
      soldDeals: [],
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeTruthy();
  });

  test('#252 still Signed keeps the hold', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'signed', vehicle: { ...CAMRY } },
      },
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeFalsy();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('another Signed deal on the same Camry takes over the flag instead of clearing it', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'cancelled', vehicle: { ...CAMRY } },
      },
      soldDeals: [{ _id: 'deal500', dealNumber: 500, stage: 'signed', vehicle: { ...CAMRY } }],
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeFalsy();
    expect(after.vehicleSold.soldOnDealNumber).toBe(500);
  });

  test('DealersCloud removed the Camry from the feed: keep the hold but say DealersCloud, not deal #252', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'cancelled', vehicle: { ...CAMRY } },
      },
      soldDeals: [],
      inventory: { _id: 'v1', ...CAMRY, status: 'Sold', isArchived: true, lastSeenInFeedAt: new Date() },
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeFalsy();
    expect(after.vehicleSold.source).toBe('dealerscloud');
    expect(after.vehicleSold.soldOnDealNumber).toBeNull();
    expect(after.autoAdvanceHold.reasons.map((r: any) => r.label)).toEqual(['Vehicle is sold in DealersCloud']);
  });

  test('inventory marks the Camry Sold: keep the hold as an inventory hold', async () => {
    const state = setup({
      byId: {
        deal485: held485(),
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'cancelled', vehicle: { ...CAMRY } },
      },
      soldDeals: [],
      inventory: { _id: 'v1', ...CAMRY, status: 'Sold', isArchived: false },
    });
    const after = await refreshStaleVehicleSold(state.deal485);
    expect(after.vehicleSold.resolvedAt).toBeFalsy();
    expect(after.vehicleSold.source).toBe('inventory');
    expect(after.vehicleSold.soldOnDealNumber).toBeNull();
  });

  test('cancelling #252 releases the deals it flagged', async () => {
    const flagged = held485();
    const state = setup({
      byId: {
        deal485: flagged,
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'cancelled', vehicle: { ...CAMRY } },
      },
      flagged: [flagged],
      soldDeals: [],
    });
    const n = await releaseSoldFlagsFromDeal({ _id: 'deal252', organizationId: 'org1', stage: 'cancelled' });
    expect(n).toBe(1);
    expect(state.deal485.vehicleSold.resolvedAt).toBeTruthy();
  });

  test('release does nothing while the deal is still Signed', async () => {
    const n = await releaseSoldFlagsFromDeal({ _id: 'deal252', organizationId: 'org1', stage: 'signed' });
    expect(n).toBe(0);
    expect(mockFind).not.toHaveBeenCalled();
  });

  test('the sold sweep clears #485 even if nobody opens it', async () => {
    const flagged = held485();
    const state = setup({
      byId: {
        deal485: flagged,
        deal252: { _id: 'deal252', dealNumber: 252, stage: 'cancelled', vehicle: { ...CAMRY } },
      },
      flagged: [flagged],
      soldDeals: [],
    });
    await sweepVehicleSold('org1');
    expect(state.deal485.vehicleSold.resolvedAt).toBeTruthy();
  });
});
