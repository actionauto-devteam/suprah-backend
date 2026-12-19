/**
 * Shared inventory matcher: similar-unit filter, Deal Builder eligibility
 * reuse, sorting/filtering, and no hard cap on turn-car count.
 */
import { analyzeDeal } from '../../src/services/dealDesk/analysis';
import {
  buildTurnCarOptions,
  filterTurnCarOptions,
} from '../../src/services/dealDesk/turnCars';
import {
  backendSortRank,
  backendTargetDollars,
  backendTier,
  evaluateUnitFit,
  isInStock,
  priceWithinBand,
  similarUnits,
  sortByClosenessThenRate,
  sortTurnCarOptions,
  unitFromVehicle,
  withBackendPackage,
  type InventoryUnit,
} from '../../src/services/dealDesk/inventoryMatcher';

const lenders = [
  { _id: 'a', name: 'Credit Union A', type: 'credit_union', minScore: 660, maxLtv: 125, maxDti: 50, maxTerm: 84, rateTiers: [{ minScore: 700, rate: 5.99 }, { minScore: 660, rate: 7.49 }] },
  { _id: 'b', name: 'Bank B', type: 'bank', minScore: 700, maxLtv: 120, maxDti: 50, maxTerm: 72, rateTiers: [{ minScore: 700, rate: 6.49 }] },
];

const deal = {
  vehicle: { year: 2022, make: 'Toyota', model: 'RAV4', stockNumber: 'M23011', vin: 'JTMRWRFV0ND000001', price: 28000, bookValue: 27000, mileage: 30000, bodyStyle: 'SUV' },
  fourSquare: { salePrice: 28000, downPayment: 2000, desiredPayment: 520, desiredTerm: 72, taxRate: 7.25, docFee: 399, purchaseType: 'finance' },
  creditApp: { grossMonthlyIncome: 6500, monthlyDebt: 350, housingPayment: 1400, creditScore: 712, consent: { granted: true } },
  documents: [],
};

const unit = (overrides: Partial<InventoryUnit> & { stockNumber: string; price: number }): InventoryUnit =>
  unitFromVehicle({
    _id: overrides.vehicleId || `id-${overrides.stockNumber}`,
    stockNumber: overrides.stockNumber,
    vin: overrides.vin || `VIN${overrides.stockNumber}XXXXXXX`.slice(0, 17),
    year: overrides.year ?? 2021,
    make: overrides.make || 'Honda',
    modelName: overrides.model || 'CR-V',
    trim: overrides.trim || 'EX',
    bodyStyle: overrides.bodyType || 'SUV',
    vehicleType: 'SUV',
    mileage: overrides.miles ?? 40000,
    price: overrides.price,
    images: overrides.photoUrl ? [overrides.photoUrl] : ['https://cdn.example/car.jpg'],
    status: overrides.status || 'Ready for Sale',
    isDeleted: overrides.isDeleted || false,
    isArchived: overrides.isArchived || false,
    bookValue: overrides.bookValue ?? Math.round(overrides.price * 0.95),
  });

describe('similar-unit filter', () => {
  test('keeps same body type within ±15% and drops the rest', () => {
    const current = { stockNumber: 'M23011', bodyType: 'SUV', price: 28000 };
    const rows = [
      unit({ stockNumber: 'M23011', price: 28000 }),
      unit({ stockNumber: 'M23012', price: 27000 }),
      unit({ stockNumber: 'M23013', price: 32000 }),
      unit({ stockNumber: 'M23014', price: 20000 }),
      unit({ stockNumber: 'L1', price: 27500, bodyType: 'Truck' }),
      unit({ stockNumber: 'SOLD1', price: 27500, status: 'Sold' }),
    ];
    const similar = similarUnits(rows, current, 15);
    expect(similar.map((row) => row.stockNumber).sort()).toEqual(['M23012', 'M23013']);
    expect(priceWithinBand(23800, 28000, 15)).toBe(true);
    expect(priceWithinBand(23700, 28000, 15)).toBe(false);
    expect(isInStock(rows[5])).toBe(false);
  });
});

describe('eligibility reuse', () => {
  test('evaluateUnitFit calls the Deal Builder and keeps a fitting lender', () => {
    const candidate = unit({ stockNumber: 'M23999', price: 22000, bookValue: 23000 });
    const fit = evaluateUnitFit(deal, candidate, lenders as any, { requirePayment: true, allowExtraDown: true, now: new Date('2026-12-01') });
    expect(fit).not.toBeNull();
    const analysis = analyzeDeal(
      { ...deal, vehicle: { ...deal.vehicle, ...candidate, model: candidate.model, mileage: candidate.miles, bookValue: candidate.bookValue }, fourSquare: { ...deal.fourSquare, salePrice: candidate.price } },
      lenders as any,
      { now: new Date('2026-12-01') },
    );
    expect(fit!.match.name).toBe(analysis.lenderMatches.find((row) => row.fit !== 'fail')?.name);
    expect(fit!.payment).toBeGreaterThan(0);
  });

  test('a unit no lender will take is not a fit', () => {
    const expensive = unit({ stockNumber: 'M24000', price: 90000, bookValue: 40000 });
    const fit = evaluateUnitFit(
      { ...deal, creditApp: { ...deal.creditApp, creditScore: 640, grossMonthlyIncome: 2200 } },
      expensive,
      lenders as any,
      { requirePayment: true, allowExtraDown: false },
    );
    expect(fit).toBeNull();
  });
});

describe('turn-car list', () => {
  test('returns every fitting in-stock unit with no cap of 3', () => {
    const inventory = Array.from({ length: 8 }, (_, i) => unit({ stockNumber: `T${100 + i}`, price: 18000 + i * 400, bookValue: 19000 + i * 400 }));
    inventory.push(unit({ stockNumber: 'M23011', price: 28000 }));
    const options = buildTurnCarOptions(deal, inventory, lenders as any, unit({ stockNumber: 'M23011', price: 28000, bodyType: 'SUV' }));
    expect(options.length).toBeGreaterThan(3);
    expect(options.every((row) => row.stockNumber !== 'M23011')).toBe(true);
    expect(options[0].photoUrl).toBeTruthy();
  });

  test('filters and sorts server-side', () => {
    const options = [
      { bodyType: 'SUV', payment: 400, rate: 7, downNeeded: 1000, fitScore: 80, coSignerRequired: false },
      { bodyType: 'SUV', payment: 480, rate: 5.5, downNeeded: 2000, fitScore: 90, coSignerRequired: true },
      { bodyType: 'Truck', payment: 390, rate: 6, downNeeded: 500, fitScore: 70, coSignerRequired: false },
    ] as any;
    const filtered = filterTurnCarOptions(options, { maxPayment: 450, noCoSigner: true, bodyType: 'SUV' });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].payment).toBe(400);
    const byRate = sortTurnCarOptions(options, 'suv', 450, 'rate');
    expect(byRate[0].rate).toBe(5.5);
    const byPay = sortTurnCarOptions(options, 'suv', 450, 'payment');
    expect(byPay[0].payment).toBe(390);
  });
});

describe('backend room tiers and ranking', () => {
  test('target defaults to 4750 and tiers split full, limited, and zero room', () => {
    delete process.env.DEAL_BUILDER_BACKEND_TARGET;
    expect(backendTargetDollars()).toBe(4750);
    expect(backendTier(5000)).toBe(0);
    expect(backendTier(2000)).toBe(1);
    expect(backendTier(0)).toBe(2);
    expect(backendSortRank({ backendRoomLimited: false, noBackendRoom: false })).toBe(0);
    expect(backendSortRank({ backendRoomLimited: true })).toBe(1);
    expect(backendSortRank({ noBackendRoom: true })).toBe(2);
  });

  test('within comparable fit, more backend room ranks first and limited/zero sort after', () => {
    const ranked = sortTurnCarOptions(
      [
        { bodyType: 'SUV', payment: 400, rate: 6, fitScore: 80, backendRoom: 1000, backendRoomLimited: true, noBackendRoom: false },
        { bodyType: 'SUV', payment: 400, rate: 6, fitScore: 80, backendRoom: 6000, backendRoomLimited: false, noBackendRoom: false },
        { bodyType: 'SUV', payment: 390, rate: 5, fitScore: 90, backendRoom: 0, backendRoomLimited: false, noBackendRoom: true },
      ] as any,
      'suv',
      400,
      'fit',
    );
    expect(ranked.map((row) => row.backendRoom)).toEqual([6000, 1000, 0]);
    const close = sortByClosenessThenRate([
      { closeness: 1, rate: 6, backendRoom: 500, backendRoomLimited: true, noBackendRoom: false },
      { closeness: 1, rate: 6.5, backendRoom: 8000, backendRoomLimited: false, noBackendRoom: false },
    ]);
    expect(close[0].backendRoom).toBe(8000);
  });

  test('with-backend payment is higher than without, and public estimatedPayment uses it', () => {
    const candidate = unit({ stockNumber: 'M23999', price: 22000, bookValue: 26000 });
    const fit = evaluateUnitFit(deal, candidate, lenders as any, { requirePayment: false, allowExtraDown: false, now: new Date('2026-12-01') });
    expect(fit).not.toBeNull();
    expect(fit!.paymentWithBackend).toBeGreaterThan(fit!.paymentWithoutBackend || 0);
    expect(fit!.payment).toBe(fit!.paymentWithBackend);
    const packed = withBackendPackage(deal);
    expect(packed.fourSquare.backendProducts).toBe(4750);
  });
});
