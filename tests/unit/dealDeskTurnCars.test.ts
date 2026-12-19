/**
 * Turn-car select, outcome, customer link hashing/expiry/revoke,
 * public field redaction, and customer pick without swapping the unit.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

const mockDealFindOne = jest.fn();
const mockDealFindById = jest.fn();
const mockDealFind = jest.fn();
const mockDealUpdate = jest.fn();
const mockVehicleFind = jest.fn();
const mockVehicleFindOne = jest.fn();
const mockPost = jest.fn();
const mockPush = jest.fn();
const mockOrgFind = jest.fn();

jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockDealFindOne(...args),
    findById: (...args: unknown[]) => mockDealFindById(...args),
    find: (...args: unknown[]) => mockDealFind(...args),
    updateOne: (...args: unknown[]) => mockDealUpdate(...args),
  },
}));
jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockVehicleFind(...args),
    findOne: (...args: unknown[]) => mockVehicleFindOne(...args),
  },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockOrgFind(...args) },
}));
jest.mock('../../src/models/DealDeskSupport.model', () => ({
  DealDeskLender: { find: () => ({ lean: async () => lenders }) },
}));
jest.mock('../../src/services/dealDesk/lenderRuleLookup', () => ({
  attachStoredEligibilityRules: async (_org: unknown, rows: unknown) => rows,
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  postSystemMessage: (...args: unknown[]) => mockPost(...args),
  logEvent: jest.fn(),
}));
jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  NOTIFICATION_CATEGORIES: ['crm'],
  default: { create: jest.fn().mockResolvedValue({}) },
}));
jest.mock('../../src/services/crmPush.service', () => ({
  __esModule: true,
  default: { sendToUsers: (...args: unknown[]) => mockPush(...args) },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToCrmUser: jest.fn(), emitToUser: jest.fn() }));
jest.mock('../../src/services/dealDesk/realtime', () => ({ emitDealChanged: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/services/dealDesk/pipeline', () => ({ recomputeNumbers: jest.fn(async () => null) }));

const mockCompute = jest.fn();
jest.mock('../../src/services/dealDesk/turnCars', () => {
  const actual = jest.requireActual('../../src/services/dealDesk/turnCars');
  return { ...actual, computeTurnCars: (...args: unknown[]) => mockCompute(...args) };
});

import {
  canCreateTurnCarsLink,
  canSetTurnCarsLinkCredit,
  hashTurnCarsToken,
  linkIsActive,
  mintTurnCarsToken,
  publicTurnCarOption,
  queryPublicTurnCars,
  sendTurnCarsText,
  TURN_CARS_DISCLAIMER,
  TURN_CARS_LINK_TTL_MS,
  turnCarsPublicUrl,
  turnCarsTextBody,
} from '../../src/services/dealDesk/turnCarsLink';
import {
  applyTurnCarRecalcInputs,
  recordTurnCarOutcome,
  turnCarsDiffSummary,
  turnCarsFingerprint,
  turnCarsNotice,
} from '../../src/services/dealDesk/turnCars';
import { markNewTurnCars } from '../../src/services/dealDesk/turnCarsLink';

const lenders = [
  { _id: 'a', name: 'Credit Union A', minScore: 660, maxLtv: 125, maxDti: 50, maxTerm: 84, rateTiers: [{ minScore: 700, rate: 5.99 }] },
];

beforeEach(() => {
  delete process.env.DEAL_DESK_TURN_CARS;
  delete process.env.DEAL_DESK_TURN_CARS_CUSTOMER_LINK;
  jest.clearAllMocks();
  mockDealUpdate.mockResolvedValue({ modifiedCount: 1 });
  mockPost.mockResolvedValue({});
  mockPush.mockResolvedValue({});
});

describe('customer link token', () => {
  test('mints a 32-byte token and stores only the SHA-256 hash', () => {
    const token = mintTurnCarsToken();
    expect(Buffer.from(token, 'base64url').length).toBe(32);
    const hash = hashTurnCarsToken(token);
    expect(hash).toHaveLength(64);
    expect(hash).not.toBe(token);
    expect(hashTurnCarsToken(token)).toBe(hash);
    expect(turnCarsPublicUrl(token)).toBe(`https://www.suprah-app.com/cars/${token}`);
  });

  test('expires after 30 days and stops working when revoked', () => {
    const now = new Date('2026-12-19T00:00:00Z');
    const link = { tokenHash: 'abc', expiresAt: new Date(now.getTime() + TURN_CARS_LINK_TTL_MS), revokedAt: null };
    expect(TURN_CARS_LINK_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(linkIsActive(link, now)).toBe(true);
    expect(linkIsActive(link, new Date(now.getTime() + TURN_CARS_LINK_TTL_MS + 1))).toBe(false);
    expect(linkIsActive({ ...link, revokedAt: now }, now)).toBe(false);
  });
});

describe('public field redaction', () => {
  const option = {
    vehicleId: 'v1',
    stockNumber: 'M1',
    year: 2021,
    make: 'Honda',
    model: 'CR-V',
    trim: 'EX',
    bodyType: 'SUV',
    miles: 30000,
    price: 22000,
    bookValue: 21000,
    photoUrl: 'https://cdn.example/1.jpg',
    bestLender: { id: 'a', name: 'Credit Union A' },
    rate: 5.99,
    termMonths: 72,
    payment: 389,
    downNeeded: 1500,
    coSignerRequired: false,
    coSignerReason: null,
    stips: ['Proof of income'],
    ltv: 105,
    backendRoom: 800,
    fitScore: 88,
  };

  test('omits rate, lender, LTV, and credit fields by default', () => {
    const row = publicTurnCarOption(option as any, { showRates: false, showCreditDetails: false });
    expect(row.photoUrl).toBe(option.photoUrl);
    expect(row.estimatedPayment).toBe(389);
    expect(row.estimatedDown).toBe(1500);
    expect(row.coSignerRequired).toBe(false);
    expect(row).not.toHaveProperty('rate');
    expect(row).not.toHaveProperty('bestLender');
    expect(row).not.toHaveProperty('ltv');
    expect(row).not.toHaveProperty('stips');
    expect(TURN_CARS_DISCLAIMER).toBe('Estimates are subject to final lender approval.');
  });

  test('includes rate and credit details only when the FM enabled them', () => {
    const rates = publicTurnCarOption(option as any, { showRates: true, showCreditDetails: false });
    expect(rates.rate).toBe(5.99);
    expect(rates).not.toHaveProperty('bestLender');
    const credit = publicTurnCarOption(option as any, { showRates: false, showCreditDetails: true });
    expect(credit.bestLender).toEqual(option.bestLender);
    expect(credit.ltv).toBe(105);
    expect(credit).not.toHaveProperty('rate');
  });
});

describe('notice, pick, select, outcome', () => {
  test('salesperson notice uses first name, count, and lowest payment', () => {
    expect(turnCarsNotice('Maria', 7, 312.4)).toBe('Maria qualifies on 7 cars, from $312/mo');
  });

  test('customer pick records the choice and does not change the deal vehicle', async () => {
    const { publicPickTurnCar } = await import('../../src/services/dealDesk/turnCarsLink');
    const token = mintTurnCarsToken();
    const hash = hashTurnCarsToken(token);
    const deal: any = {
      _id: 'deal1',
      organizationId: 'org1',
      dealNumber: 301,
      customer: { firstName: 'Maria' },
      vehicle: { stockNumber: 'M23011', vin: 'OLDVIN', price: 28000, bookValue: 27000, year: 2022, make: 'Toyota', model: 'RAV4' },
      fourSquare: { salePrice: 28000, downPayment: 2000, desiredPayment: 520, desiredTerm: 72, taxRate: 7.25, docFee: 399, purchaseType: 'finance' },
      creditApp: { grossMonthlyIncome: 6500, monthlyDebt: 350, housingPayment: 1400, creditScore: 712, consent: { granted: true } },
      analysis: { computedAt: new Date(), lenderMatches: [] },
      lenderMatches: [],
      salesperson: { id: 'sp1' },
      financeManager: { id: 'fm1' },
      turnCarsLink: { tokenHash: hash, expiresAt: new Date(Date.now() + 86400000), revokedAt: null, showRates: false, showCreditDetails: false },
      turnCar: { optionsCount: 2 },
    };
    mockDealFindOne.mockReturnValue({ select: () => Promise.resolve(deal) });
    const vehicleId = '507f1f77bcf86cd7994390aa';
    mockVehicleFindOne.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: vehicleId,
          stockNumber: 'M23999',
          vin: 'NEWVIN12345678901',
          year: 2021,
          make: 'Honda',
          modelName: 'CR-V',
          trim: 'EX',
          bodyStyle: 'SUV',
          price: 21000,
          mileage: 28000,
          images: ['https://cdn.example/2.jpg'],
          status: 'Ready for Sale',
        }),
      }),
    });
    mockVehicleFind.mockReturnValue({
      select: () => ({
        lean: async () => [
          {
            _id: vehicleId,
            stockNumber: 'M23999',
            vin: 'NEWVIN12345678901',
            year: 2021,
            make: 'Honda',
            modelName: 'CR-V',
            bodyStyle: 'SUV',
            price: 21000,
            mileage: 28000,
            images: ['https://cdn.example/2.jpg'],
            status: 'Ready for Sale',
          },
        ],
      }),
    });
    mockDealFindById.mockReturnValue({
      lean: async () => deal,
    });
    mockCompute.mockResolvedValue({
      options: [{ vehicleId, stockNumber: 'M23999', year: 2021, make: 'Honda', model: 'CR-V' }],
    });
    const result = await publicPickTurnCar(token, vehicleId);
    expect(result.recorded).toBe(true);
    expect(result.vehicleUnchanged).toBe(true);
    expect(deal.vehicle.stockNumber).toBe('M23011');
    expect(mockPost).toHaveBeenCalledWith(expect.anything(), 'Maria likes 2021 Honda CR-V (stock M23999)');
    expect(mockPush).toHaveBeenCalled();
    expect(mockDealUpdate).toHaveBeenCalledWith(
      { _id: 'deal1' },
        expect.objectContaining({ $set: expect.objectContaining({ customerPick: expect.objectContaining({ vehicleId }) }) }),
    );
    const setVehicle = mockDealUpdate.mock.calls.some((call) => call[1]?.$set?.['vehicle.stockNumber'] || call[1]?.$set?.vehicle);
    expect(setVehicle).toBe(false);
  });

  test('select switches the unit and records turnCar', async () => {
    const { selectTurnCar } = jest.requireActual('../../src/services/dealDesk/turnCars') as typeof import('../../src/services/dealDesk/turnCars');
    const vehicleId = '507f1f77bcf86cd7994390bb';
    mockCompute.mockResolvedValue({ options: [{ vehicleId }], facets: { bodyType: [] } });
    mockVehicleFindOne.mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: vehicleId,
          stockNumber: 'M23999',
          vin: 'NEWVIN12345678901',
          year: 2021,
          make: 'Honda',
          modelName: 'CR-V',
          price: 21000,
          mileage: 28000,
          status: 'Ready for Sale',
          images: [],
        }),
      }),
    });
    const deal: any = {
      _id: 'deal1',
      organizationId: 'org1',
      stage: 'structured',
      vehicle: { stockNumber: 'M23011', vin: 'OLDVIN' },
      fourSquare: { salePrice: 28000 },
      analysis: { computedAt: new Date() },
      turnCar: { optionsCount: 4, originalVehicle: { stockNumber: 'M23011' } },
      set(path: string, value: unknown) {
        const keys = path.split('.');
        let cur = this;
        for (let i = 0; i < keys.length - 1; i++) {
          cur[keys[i]] = cur[keys[i]] || {};
          cur = cur[keys[i]];
        }
        cur[keys[keys.length - 1]] = value;
      },
      save: jest.fn(async function save(this: any) { return this; }),
    };
    mockDealFindById.mockResolvedValue(deal);
    const actor = { id: 'fm1', name: 'Fran FM', role: 'employee' as const, orgId: 'org1' };
    const updated = await selectTurnCar(deal, actor, vehicleId, 'customer_pick');
    expect(updated.vehicle.stockNumber).toBe('M23999');
    expect(updated.turnCar.chosenVehicleId).toBe(vehicleId);
    expect(updated.turnCar.source).toBe('customer_pick');
    expect(updated.turnCar.optionsCount).toBeGreaterThan(0);
    expect(mockPost).toHaveBeenCalled();
  });

  test('outcome marks sold true on funded and false on dead', async () => {
    await recordTurnCarOutcome({ _id: 'deal1', turnCar: { chosenVehicleId: 'veh2', optionsCount: 4 } }, true);
    expect(mockDealUpdate).toHaveBeenCalledWith({ _id: 'deal1' }, { $set: { 'turnCar.sold': true } });
    await recordTurnCarOutcome({ _id: 'deal1', turnCar: { chosenVehicleId: 'veh2', optionsCount: 4 } }, false);
    expect(mockDealUpdate).toHaveBeenCalledWith({ _id: 'deal1' }, { $set: { 'turnCar.sold': false } });
  });
});

describe('public shopping search, filter, and facets', () => {
  const cars = [
    { vehicleId: '1', year: 2022, make: 'Honda', model: 'CR-V', trim: 'EX', bodyType: 'SUV', color: 'Blue', miles: 22000, price: 24000, payment: 410, downNeeded: 1500, coSignerRequired: false, fitScore: 90 },
    { vehicleId: '2', year: 2019, make: 'Toyota', model: 'RAV4', trim: 'LE', bodyType: 'SUV', color: 'White', miles: 48000, price: 21000, payment: 360, downNeeded: 1000, coSignerRequired: true, fitScore: 80 },
    { vehicleId: '3', year: 2021, make: 'Ford', model: 'F-150', trim: 'XLT', bodyType: 'Truck', color: 'Black', miles: 31000, price: 32000, payment: 520, downNeeded: 2500, coSignerRequired: false, fitScore: 70 },
  ] as any;

  test('keyword search, filters, sort, and facets run on the public list', () => {
    const searched = queryPublicTurnCars(cars, { q: 'honda' });
    expect(searched.cars.map((row: any) => row.vehicleId)).toEqual(['1']);
    expect(searched.filteredCount).toBe(1);
    expect(searched.totalCount).toBe(3);

    const filtered = queryPublicTurnCars(cars, {
      bodyType: 'SUV',
      make: 'Honda,Toyota',
      maxPayment: 400,
      maxDown: 1200,
      maxMiles: 50000,
      minYear: 2018,
      noCoSigner: false,
      sort: 'payment_asc',
    });
    expect(filtered.cars.map((row: any) => row.vehicleId)).toEqual(['2']);

    const noCo = queryPublicTurnCars(cars, { noCoSigner: true, sort: 'year_desc' });
    expect(noCo.cars.map((row: any) => row.vehicleId)).toEqual(['1', '3']);

    expect(searched.facets.bodyTypes).toEqual(['SUV', 'Truck']);
    expect(searched.facets.makes).toEqual(['Ford', 'Honda', 'Toyota']);
    expect(searched.facets.minPayment).toBe(360);
    expect(searched.facets.maxPayment).toBe(520);
    expect(searched.facets.minDown).toBe(1000);
    expect(searched.facets.maxDown).toBe(2500);
    expect(searched.facets.totalCount).toBe(3);
    expect(searched.facets.filteredCount).toBe(1);
  });

  test('public redaction still hides rate and lender after a filtered query', () => {
    const row = publicTurnCarOption(
      { ...cars[0], bestLender: { id: 'a', name: 'Credit Union A' }, rate: 5.99, ltv: 110, stips: ['POI'], backendRoom: 400, photoUrl: null, stockNumber: 'M1', bookValue: 23000, termMonths: 72, coSignerReason: null },
      { showRates: false, showCreditDetails: false },
    );
    expect(row).not.toHaveProperty('rate');
    expect(row).not.toHaveProperty('bestLender');
    expect(row).not.toHaveProperty('ltv');
    expect(row.color).toBe('Blue');
  });

  test('public estimatedPayment uses the with-backend amount', () => {
    const row = publicTurnCarOption(
      {
        ...cars[0],
        payment: 410,
        paymentWithBackend: 455,
        paymentWithoutBackend: 410,
        photoUrl: null,
        stockNumber: 'M1',
        bookValue: 23000,
        bestLender: { id: 'a', name: 'A' },
        rate: 5.99,
        termMonths: 72,
        coSignerReason: null,
        stips: [],
        ltv: 100,
        backendRoom: 5000,
        backendRoomLimited: false,
        noBackendRoom: false,
        fitScore: 90,
      } as any,
      { showRates: false, showCreditDetails: false },
    );
    expect(row.estimatedPayment).toBe(455);
    expect(row).not.toHaveProperty('paymentWithoutBackend');
    expect(row).not.toHaveProperty('paymentWithBackend');
  });
});

describe('link sharing permissions and manual text', () => {
  const deal = { salesperson: { id: 'sp1' }, financeManager: { id: 'fm1' } };

  test('salesperson, FM, manager, and admin can create; credit toggles stay FM/manager-only', () => {
    expect(canCreateTurnCarsLink(deal, { id: 'sp1' }, { isFm: false, isManager: false, isAdmin: false })).toBe(true);
    expect(canCreateTurnCarsLink(deal, { id: 'other' }, { isFm: false, isManager: false, isAdmin: false })).toBe(false);
    expect(canCreateTurnCarsLink(deal, { id: 'fm1' }, { isFm: true, isManager: false, isAdmin: false })).toBe(true);
    expect(canCreateTurnCarsLink(deal, { id: 'mgr' }, { isFm: false, isManager: true, isAdmin: false })).toBe(true);
    expect(canSetTurnCarsLinkCredit({ isFm: false, isManager: false, isAdmin: false })).toBe(false);
    expect(canSetTurnCarsLinkCredit({ isFm: true, isManager: false, isAdmin: false })).toBe(true);
  });

  test('opt-out blocks the manual text and send is never automatic', async () => {
    const sendSms = jest.fn();
    const actor = { id: 'sp1', name: 'Sam Sales', role: 'employee' as const, orgId: 'org1' };
    await expect(
      sendTurnCarsText(
        { _id: 'deal1', organizationId: 'org1', customer: { firstName: 'Maria', phone: '8015550100' }, turnCarsLink: {} },
        actor,
        {},
        {
          isOptedOut: async () => true,
          sendSms,
          dealershipName: async () => 'Action Auto',
        },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(sendSms).not.toHaveBeenCalled();
    expect(turnCarsTextBody('Maria', 'Action Auto', 'https://www.suprah-app.com/cars/abc')).toBe(
      "Hi Maria, here are cars you're pre-qualified for at Action Auto: https://www.suprah-app.com/cars/abc Estimates are subject to final lender approval. Reply STOP to opt out.",
    );
  });
});

describe('live deal inputs, diff, isNew, preview', () => {
  test('fingerprint changes when down payment or co-signer changes', () => {
    const base = {
      vehicle: { stockNumber: 'M1', price: 20000 },
      fourSquare: { salePrice: 20000, downPayment: 1000, desiredPayment: 400 },
      creditApp: { creditScore: 700, grossMonthlyIncome: 5000 },
      coBuyer: { present: false },
    };
    const down = { ...base, fourSquare: { ...base.fourSquare, downPayment: 3000 } };
    const co = { ...base, coBuyer: { present: true, grossMonthlyIncome: 2500 } };
    expect(turnCarsFingerprint(base, 'inv')).not.toBe(turnCarsFingerprint(down, 'inv'));
    expect(turnCarsFingerprint(base, 'inv')).not.toBe(turnCarsFingerprint(co, 'inv'));
  });

  test('diff summary reports count and lowest with-backend payment', () => {
    expect(turnCarsDiffSummary(14, 22, 359.4)).toBe('Now qualifies on 22 cars (was 14), from $359/mo');
  });

  test('isNew marks cars added since the customer last viewed', () => {
    const rows = markNewTurnCars(
      [{ vehicleId: 'a' }, { vehicleId: 'b' }, { vehicleId: 'c' }],
      ['a', 'b'],
      new Date(),
    );
    expect(rows.find((row) => row.vehicleId === 'c')?.isNew).toBe(true);
    expect(rows.find((row) => row.vehicleId === 'a')?.isNew).toBe(false);
    expect(markNewTurnCars([{ vehicleId: 'c' }], [], null)[0].isNew).toBe(false);
  });

  test('preview apply does not require a save and co-signer maps income', () => {
    const deal = { fourSquare: { downPayment: 1000 }, coBuyer: { present: false }, tradeIn: {} };
    const { next, changes } = applyTurnCarRecalcInputs(deal, { downPayment: 2500, coSigner: { income: 2800, creditScore: 680 } });
    expect(next.fourSquare.downPayment).toBe(2500);
    expect(next.coBuyer.present).toBe(true);
    expect(next.coBuyer.grossMonthlyIncome).toBe(2800);
    expect(deal.fourSquare.downPayment).toBe(1000);
    expect(changes.join(' ')).toMatch(/down payment/);
  });
});
