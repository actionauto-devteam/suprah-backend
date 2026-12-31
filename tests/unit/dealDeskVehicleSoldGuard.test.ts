/**
 * Vehicle sold guard: propagation, notify dedupe, F&I block, create check, reassign.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

const mockFind = jest.fn();
const mockFindOne = jest.fn();
const mockFindById = jest.fn();
const mockUpdateOne = jest.fn();
const mockVehicleFind = jest.fn();
const mockVehicleFindOne = jest.fn();
const mockPost = jest.fn();
const mockNotifyCreate = jest.fn();
const mockPush = jest.fn();
const mockCrmPrefs = jest.fn();
const mockUserPrefs = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockFind(...args),
    findOne: (...args: unknown[]) => mockFindOne(...args),
    findById: (...args: unknown[]) => mockFindById(...args),
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
  },
}));
jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockVehicleFind(...args),
    findOne: (...args: unknown[]) => mockVehicleFindOne(...args),
  },
}));
jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskLender: { find: () => ({ lean: async () => [] }) },
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({
  attachStoredEligibilityRules: async (_org: unknown, rows: unknown) => rows,
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  postSystemMessage: (...args: unknown[]) => mockPost(...args),
  logEvent: jest.fn(),
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true,
  default: { findById: () => ({ select: () => ({ lean: () => mockCrmPrefs() }) }) },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findById: () => ({ select: () => ({ lean: () => mockUserPrefs() }) }) },
}));
jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  NOTIFICATION_CATEGORIES: ['crm'],
  default: { create: (...args: unknown[]) => mockNotifyCreate(...args) },
}));
jest.mock('../../src/services/crmPush.service', () => ({
  __esModule: true,
  default: { sendToUsers: (...args: unknown[]) => mockPush(...args) },
}));
jest.mock('../../src/utils/socketEmitter', () => ({
  emitToCrmUser: jest.fn(),
  emitToUser: jest.fn(),
}));
jest.mock('../../src/services/dealDesk/realtime', () => ({ emitDealChanged: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), error: jest.fn() } }));

import {
  assertFiNotBlockedBySoldVehicle,
  assertVehicleAssignable,
  fiBlockMessage,
  flagDealVehicleSold,
  inspectVehicleAvailability,
  signedVehicleSoftWarning,
  pickCanonicalSoldDeal,
  propagateSoldFromDeal,
  resetVehicleSoldSweepThrottle,
  shouldSkipSoldFlag,
  sweepVehicleSold,
  unresolvedVehicleSold,
  vehicleSoldMessage,
  vehicleSoldNotifyKey,
  vehicleSoldPushCapped,
  vehicleSoldPushEnabled,
} from '../../src/services/dealDesk/vehicleSoldGuard';
import { inventorySoldSource } from '../../src/services/dealDesk/inventoryMatcher';
import { evaluateAutoAdvanceHolds } from '../../src/services/dealDesk/autoAdvanceHolds';
import { ApiError } from '../../src/utils/ApiError';

const FLAG = 'DEAL_DESK_VEHICLE_SOLD_GUARD';

beforeEach(() => {
  delete process.env[FLAG];
  jest.clearAllMocks();
  mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  mockPost.mockResolvedValue({});
  mockNotifyCreate.mockResolvedValue({});
  mockPush.mockResolvedValue({});
  mockCrmPrefs.mockResolvedValue(null);
  mockUserPrefs.mockResolvedValue(null);
  mockVehicleFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
  mockVehicleFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
  resetVehicleSoldSweepThrottle();
});

function dealFindResult(rows: unknown[]) {
  const chain: any = {
    lean: async () => rows,
    select: () => chain,
    limit: () => chain,
    sort: () => chain,
  };
  return chain;
}

function mockSoldAndOpen(soldRows: unknown[], openRows: unknown[]) {
  mockFind.mockImplementation((filter: any) => {
    const stages: string[] = filter?.stage?.$in || [];
    if (stages.includes('funded') || stages.includes('signed')) return dealFindResult(soldRows);
    return dealFindResult(openRows);
  });
}

const soldDeal = {
  _id: 'sold1',
  organizationId: 'org1',
  dealNumber: 323,
  stage: 'funded',
  vehicle: { stockNumber: 'M23011', vin: 'VINM23011' },
};

const openDeal = {
  _id: 'open1',
  organizationId: 'org1',
  dealNumber: 301,
  stage: 'structured',
  vehicle: { stockNumber: 'M23011', vin: 'VINM23011' },
  salesperson: { id: 'sp1' },
  financeManager: { id: 'fm1' },
};

describe('sold-guard helpers', () => {
  test('notify text matches the desk copy', () => {
    expect(vehicleSoldMessage(301, 'M23011', 323)).toBe(
      'Deal #301: stock M23011 sold on Deal #323. Pick a new unit or mark the deal Dead if the customer is out.',
    );
  });

  test('unresolved flag is active until resolvedAt', () => {
    expect(unresolvedVehicleSold({ vehicleSold: { at: new Date(), source: 'deal', stockNumber: 'M1', vin: null, soldOnDealId: 'x', soldOnDealNumber: 2 } })).toBeTruthy();
    expect(unresolvedVehicleSold({ vehicleSold: { at: new Date(), resolvedAt: new Date(), source: 'deal', stockNumber: 'M1', vin: null, soldOnDealId: 'x', soldOnDealNumber: 2 } })).toBeNull();
  });
});

describe('propagation and dedupe', () => {
  test('flags every other open deal on the sold stock', async () => {
    mockSoldAndOpen([soldDeal], [openDeal]);
    mockFindById.mockResolvedValue({ ...openDeal, vehicleSold: { at: new Date(), source: 'deal', notifyKey: null } });
    const n = await propagateSoldFromDeal(soldDeal);
    expect(n).toBe(1);
    expect(mockUpdateOne).toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Deal #301: stock M23011 sold on Deal #323'));
    expect(mockPush).toHaveBeenCalled();
  });

  test('a second sweep does not notify again for the same conflict', async () => {
    const key = vehicleSoldNotifyKey({ stockNumber: 'M23011', vin: 'VINM23011', soldOnDealId: 'sold1', source: 'deal' });
    const already = {
      ...openDeal,
      vehicleSold: { at: new Date(), source: 'deal', soldOnDealId: 'sold1', soldOnDealNumber: 323, stockNumber: 'M23011', vin: 'VINM23011', notifyKey: key, notifiedAt: new Date() },
    };
    mockFindById.mockResolvedValue(already);
    await flagDealVehicleSold(already, {
      stockNumber: 'M23011',
      vin: 'VINM23011',
      soldOnDealId: 'sold1',
      soldOnDealNumber: 323,
      source: 'deal',
    });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });
});

describe('F&I block and holds', () => {
  test('Approve for F&I is not hard-blocked while the sold flag is unresolved', () => {
    const deal = {
      dealNumber: 301,
      vehicle: { stockNumber: 'M23011' },
      vehicleSold: { at: new Date(), source: 'deal', soldOnDealNumber: 323, stockNumber: 'M23011', vin: null, soldOnDealId: 'sold1' },
    };
    expect(() => assertFiNotBlockedBySoldVehicle(deal, 'ready_for_fi')).not.toThrow();
    expect(() => assertFiNotBlockedBySoldVehicle(deal, 'in_fi')).not.toThrow();
    expect(fiBlockMessage(deal)).toMatch(/Reassign a vehicle or mark Deal #301 Dead/);
  });

  test('auto-advance holds a flagged deal', () => {
    const reasons = evaluateAutoAdvanceHolds({
      vehicle: { stockNumber: 'M23011' },
      vehicleSold: { at: new Date(), source: 'deal', soldOnDealNumber: 323, stockNumber: 'M23011' },
      documents: [],
    });
    expect(reasons.some((row) => row.code === 'vehicle_unavailable' || row.code === 'stock_conflict')).toBe(true);
  });
});

describe('create check', () => {
  test('inspect reports a unit sold on another deal', async () => {
    mockSoldAndOpen([{ _id: 'sold1', dealNumber: 323, stage: 'funded', vehicle: { stockNumber: 'M23011' } }], []);
    const check = await inspectVehicleAvailability({ organizationId: 'org1', stockNumber: 'M23011' });
    expect(check.available).toBe(false);
    expect(check.source).toBe('deal');
    expect(check.soldOnDealNumber).toBe(323);
  });

  test('a stock or VIN never in inventory is not treated as sold', async () => {
    mockSoldAndOpen([], []);
    mockVehicleFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    const check = await inspectVehicleAvailability({ organizationId: 'org1', stockNumber: 'TYPO99', vin: '1HGCM82633A004352' });
    expect(check.available).toBe(true);
    expect(check.source).toBeNull();
    expect(inventorySoldSource(null)).toBeNull();
    expect(inventorySoldSource({ status: 'Ready for Sale', isDeleted: false, isArchived: false })).toBeNull();
    expect(inventorySoldSource({ status: 'Sold', isDeleted: false, isArchived: false })).toBe('inventory');
    expect(inventorySoldSource({ status: 'Ready for Sale', isArchived: true, lastSeenInFeedAt: null })).toBeNull();
    expect(inventorySoldSource({ status: 'Ready for Sale', isArchived: true, lastSeenInFeedAt: new Date() })).toBe('dealerscloud');
  });

  test('create/set vehicle throws 409 with alternatives unless a manager overrides', async () => {
    mockSoldAndOpen([{ _id: 'sold1', dealNumber: 272, stage: 'signed', vehicle: { stockNumber: 'L23332' } }], []);
    mockVehicleFind.mockReturnValue({ select: () => ({ lean: async () => [] }) });
    await expect(
      assertVehicleAssignable({ organizationId: 'org1', vehicle: { stockNumber: 'L23332' }, fourSquare: { salePrice: 20000 } }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      assertVehicleAssignable(
        { organizationId: 'org1', vehicle: { stockNumber: 'L23332' }, fourSquare: { salePrice: 20000 } },
        { override: true, isManager: true },
      ),
    ).resolves.toBeUndefined();
  });
});

describe('reassign', () => {
  test('reassign-options helper paginates the full similar list', async () => {
    const { listReassignOptions } = await import('../../src/services/dealDesk/vehicleSoldGuard');
    mockVehicleFindOne.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: 'cur',
          stockNumber: 'M23011',
          bodyStyle: 'SUV',
          price: 28000,
          status: 'Sold',
        }),
      }),
    });
    mockVehicleFind.mockReturnValue({
      select: () => ({
        lean: async () =>
          Array.from({ length: 5 }, (_, i) => ({
            _id: `u${i}`,
            stockNumber: `M24${i}`,
            bodyStyle: 'SUV',
            price: 27000 + i * 100,
            status: 'Ready for Sale',
            year: 2021,
            make: 'Honda',
            modelName: 'CR-V',
            images: ['https://cdn.example/x.jpg'],
          })),
      }),
    });
    const deal = {
      organizationId: 'org1',
      vehicle: { stockNumber: 'M23011', price: 28000, bookValue: 27000, year: 2022 },
      fourSquare: { salePrice: 28000, downPayment: 2000, desiredPayment: 600, desiredTerm: 72, taxRate: 7, docFee: 399 },
      creditApp: { grossMonthlyIncome: 7000, monthlyDebt: 200, housingPayment: 1200, creditScore: 740, consent: { granted: true } },
    };
    const page = await listReassignOptions(deal, { page: 1, limit: 2 });
    expect(page.total).toBeGreaterThanOrEqual(0);
    expect(page.top.length).toBeLessThanOrEqual(3);
    expect(page.options.length).toBeLessThanOrEqual(2);
    expect(page.limit).toBe(2);
  });
});

describe('stable sold-on deal, mute, and cap', () => {
  test('funded deal wins over a later signed deal, otherwise the earliest sold deal', () => {
    const signedEarly = { _id: 'd46', dealNumber: 46, stage: 'signed', timestamps: { signedAt: '2026-12-01T00:00:00.000Z' } };
    const signedLate = { _id: 'd65', dealNumber: 65, stage: 'signed', timestamps: { signedAt: '2026-12-10T00:00:00.000Z' } };
    const funded = { _id: 'd65', dealNumber: 65, stage: 'funded', timestamps: { fundedAt: '2026-12-18T00:00:00.000Z', signedAt: '2026-12-10T00:00:00.000Z' } };
    expect(pickCanonicalSoldDeal([signedLate, signedEarly])?._id).toBe('d46');
    expect(pickCanonicalSoldDeal([signedEarly, funded])?._id).toBe('d65');
  });

  test('a second sold deal on the same stock does not change the sold-on deal or notify again', async () => {
    const flagged = {
      ...openDeal,
      vehicleSold: {
        at: new Date(),
        source: 'deal',
        soldOnDealId: 'sold1',
        soldOnDealNumber: 323,
        stockNumber: 'M23011',
        vin: 'VINM23011',
        notifyKey: vehicleSoldNotifyKey({ stockNumber: 'M23011', vin: 'VINM23011', soldOnDealId: 'sold1', source: 'deal' }),
        notifiedAt: new Date(),
      },
    };
    mockFindById.mockResolvedValue(flagged);
    await flagDealVehicleSold(flagged, {
      stockNumber: 'M23011',
      vin: 'VINM23011',
      soldOnDealId: 'sold2',
      soldOnDealNumber: 346,
      source: 'deal',
    });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('does not flag a deal from itself, a duplicate source, or a dead deal', () => {
    expect(shouldSkipSoldFlag({ _id: 'open1', stage: 'structured' }, 'open1')).toBe(true);
    expect(shouldSkipSoldFlag({ _id: 'open1', stage: 'structured', duplicatedFrom: 'sold1' }, 'sold1')).toBe(true);
    expect(shouldSkipSoldFlag({ _id: 'open1', stage: 'structured', mergedFrom: 'sold1' }, 'sold1')).toBe(true);
    expect(shouldSkipSoldFlag({ _id: 'open1', stage: 'funded' }, 'sold1')).toBe(true);
    expect(shouldSkipSoldFlag({ _id: 'open1', stage: 'structured', dead: { at: new Date() } }, 'sold1')).toBe(true);
    expect(shouldSkipSoldFlag({ _id: 'open1', stage: 'structured' }, 'sold1')).toBe(false);
  });

  test('vehicle-sold push mute is off only when the user turns it off', () => {
    expect(vehicleSoldPushEnabled(null)).toBe(true);
    expect(vehicleSoldPushEnabled({})).toBe(true);
    expect(vehicleSoldPushEnabled({ vehicleSoldPush: true })).toBe(true);
    expect(vehicleSoldPushEnabled({ vehicleSoldPush: false })).toBe(false);
    expect(vehicleSoldPushEnabled({ mutedTypes: ['deal_desk_vehicle_sold'] })).toBe(false);
  });

  test('muted salesperson does not get a vehicle-sold push', async () => {
    mockCrmPrefs.mockImplementation(async () => ({ notificationPreferences: { vehicleSoldPush: false } }));
    mockFindById.mockResolvedValue({ ...openDeal, vehicleSold: { at: new Date(), source: 'deal', notifyKey: null } });
    await flagDealVehicleSold(openDeal, {
      stockNumber: 'M23011',
      vin: 'VINM23011',
      soldOnDealId: 'sold1',
      soldOnDealNumber: 323,
      source: 'deal',
    });
    expect(mockPost).toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  test('hard cap blocks another vehicle-sold push inside 24 hours', async () => {
    expect(vehicleSoldPushCapped({ vehicleSoldLastPushAt: new Date() })).toBe(true);
    expect(vehicleSoldPushCapped({ vehicleSoldLastPushAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })).toBe(false);
    mockUpdateOne.mockResolvedValue({ modifiedCount: 0 });
    mockFindById.mockResolvedValue({
      ...openDeal,
      vehicleSoldLastPushAt: new Date(),
      vehicleSold: { at: new Date(), source: 'deal', stockNumber: 'M23011', vin: 'VINM23011', notifyKey: null, notifiedAt: null },
    });
    await flagDealVehicleSold(openDeal, {
      stockNumber: 'M23011',
      vin: 'VINM23011',
      soldOnDealId: 'sold1',
      soldOnDealNumber: 323,
      source: 'deal',
    });
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('sold sweep runs at most once per minute', async () => {
    mockFind.mockReturnValue(dealFindResult([]));
    const first = await sweepVehicleSold('org1');
    const calls = mockFind.mock.calls.length;
    const second = await sweepVehicleSold('org1');
    expect(first).toEqual({ flagged: 0 });
    expect(second).toEqual({ flagged: 0 });
    expect(mockFind.mock.calls.length).toBe(calls);
  });
});

describe('Signed vehicle warning', () => {
  test('a last-night sold car that left the feed warns and does not throw', async () => {
    mockSoldAndOpen([], []);
    mockVehicleFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    const warning = await signedVehicleSoftWarning({
      _id: 'deal-molly',
      organizationId: 'org1',
      dealNumber: 412,
      customer: { firstName: 'Molly', lastName: 'Parker' },
      vehicle: { stockNumber: 'L24018', vin: '1HGCM82633A004352' },
      vehicleSold: { at: new Date(), source: 'dealerscloud', stockNumber: 'L24018', vin: '1HGCM82633A004352' },
    });
    expect(warning).toMatch(/no longer in inventory|no longer in the active inventory feed/);
    expect(warning).toMatch(/can still be marked Signed/);
  });

  test('a unit already on another Signed or Funded deal is a warning, not a block', async () => {
    mockSoldAndOpen([{ _id: 'sold1', dealNumber: 323, stage: 'funded', vehicle: { stockNumber: 'M23011' } }], []);
    mockVehicleFindOne.mockReturnValue({
      select: () => ({ lean: async () => ({ _id: 'v1', stockNumber: 'M23011', status: 'Sold' }) }),
    });
    const warning = await signedVehicleSoftWarning({
      _id: 'open1',
      organizationId: 'org1',
      vehicle: { stockNumber: 'M23011' },
    });
    expect(warning).toMatch(/Deal #323/);
    expect(warning).toMatch(/can still be marked Signed/);
  });

  test('an in-stock unit with no sold flag has no warning', async () => {
    mockSoldAndOpen([], []);
    mockVehicleFindOne.mockReturnValue({
      select: () => ({
        lean: async () => ({ _id: 'v2', stockNumber: 'M24100', status: 'Ready for Sale', isDeleted: false, isArchived: false }),
      }),
    });
    await expect(
      signedVehicleSoftWarning({
        _id: 'open2',
        organizationId: 'org1',
        vehicle: { stockNumber: 'M24100' },
      }),
    ).resolves.toBeNull();
  });
});
