import { staffListPaging, toStaffTradeVehicle, valuationNeedReason } from '../../src/services/shopping/staffLists';

describe('staff shopping list helpers', () => {
  test('pages with the same bounds as other staff lists', () => {
    expect(staffListPaging(undefined, undefined)).toEqual({ pageNum: 1, limitNum: 25, skip: 0 });
    expect(staffListPaging(2, 10)).toEqual({ pageNum: 2, limitNum: 10, skip: 10 });
    expect(staffListPaging(0, 500).limitNum).toBe(100);
  });

  test('maps a garage car to the staff trade-vehicle shape', () => {
    expect(
      toStaffTradeVehicle({
        _id: 'ov-1',
        year: '2019',
        make: 'Honda',
        model: 'Civic',
        trim: 'LX',
        vin: '1HG',
      }),
    ).toEqual({
      ownedVehicleId: 'ov-1',
      year: '2019',
      make: 'Honda',
      model: 'Civic',
      trim: 'LX',
      vin: '1HG',
    });
  });

  test('labels why a customer still needs a valuation', () => {
    const settings: any = { valuationMaxAgeDays: 14, mileageToleranceMiles: 500 };
    const now = new Date('2026-12-29T00:00:00.000Z');
    expect(
      valuationNeedReason({
        held: false,
        rejected: false,
        active: null,
        confirmedMileage: 40000,
        settings,
        now,
      }),
    ).toBe('new');
    expect(
      valuationNeedReason({
        held: true,
        rejected: false,
        active: null,
        confirmedMileage: 40000,
        settings,
        now,
      }),
    ).toBe('held');
    expect(
      valuationNeedReason({
        held: false,
        rejected: false,
        active: {
          value: 12000,
          asOf: new Date('2026-12-01T00:00:00.000Z'),
          mileageBasis: 40000,
          grade: 4,
          source: 'carketa',
          status: 'active',
        },
        confirmedMileage: 40000,
        settings,
        now,
      }),
    ).toBe('expired');
    expect(
      valuationNeedReason({
        held: false,
        rejected: false,
        active: {
          value: 12000,
          asOf: new Date('2026-12-20T00:00:00.000Z'),
          mileageBasis: 40000,
          grade: 4,
          source: 'manheim',
          status: 'active',
        },
        confirmedMileage: 41000,
        settings,
        now,
      }),
    ).toBe('mileage_changed');
    expect(
      valuationNeedReason({
        held: false,
        rejected: true,
        active: null,
        confirmedMileage: 40000,
        settings,
        now,
      }),
    ).toBe('rejected');
  });
});
