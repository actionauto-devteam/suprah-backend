const mockVehicleFindOne = jest.fn();
const mockVehicleFind = jest.fn();

jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { findOne: mockVehicleFindOne, find: mockVehicleFind },
}));

import { resolveVehicleContextForLead, UNMAPPED_LEAD_LOCATION_LABEL } from '../../src/services/leadLocation.service';

function selectLean(result: unknown) {
  return { select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(result) }) };
}

function selectLimitLean(result: unknown) {
  return {
    select: jest.fn().mockReturnValue({
      limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(result) }),
    }),
  };
}

describe('resolveVehicleContextForLead', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('resolves via an exact VIN match, taking priority even when a different vehicle would also fuzzy-match', async () => {
    mockVehicleFindOne.mockReturnValue(selectLean({ _id: 'vin-match-id', dealerCity: 'Lehi' }));
    mockVehicleFind.mockReturnValue(selectLimitLean([{ _id: 'wrong-fuzzy-match', make: 'Toyota', modelName: 'Camry', dealerCity: 'Orem' }]));

    const result = await resolveVehicleContextForLead('org-1', {
      vin: '1fake vin123',
      year: '2024',
      make: 'Toyota',
      model: 'Camry',
    });

    expect(mockVehicleFindOne).toHaveBeenCalledWith({ organizationId: 'org-1', vin: '1FAKE VIN123' });
    expect(mockVehicleFind).not.toHaveBeenCalled();
    expect(result).toEqual({ vehicleId: 'vin-match-id', location: 'Lehi' });
  });

  it('falls back to matchesVehicle (year+make+model) when no VIN is provided', async () => {
    mockVehicleFind.mockReturnValue(
      selectLimitLean([
        { _id: 'no-match', year: 2024, make: 'Ford', modelName: 'F-150', dealerCity: 'Orem' },
        { _id: 'fuzzy-match-id', year: 2024, make: 'Toyota', modelName: 'Camry SE', dealerCity: 'Lehi' },
      ]),
    );

    const result = await resolveVehicleContextForLead('org-1', { year: '2024', make: 'Toyota', model: 'Camry' });

    expect(mockVehicleFindOne).not.toHaveBeenCalled();
    expect(mockVehicleFind).toHaveBeenCalledWith({ organizationId: 'org-1', year: 2024 });
    expect(result).toEqual({ vehicleId: 'fuzzy-match-id', location: 'Lehi' });
  });

  it('falls back to matchesVehicle when a VIN was provided but not found', async () => {
    mockVehicleFindOne.mockReturnValue(selectLean(null));
    mockVehicleFind.mockReturnValue(selectLimitLean([{ _id: 'fuzzy-match-id', year: 2023, make: 'Honda', modelName: 'Civic', dealerCity: 'Provo' }]));

    const result = await resolveVehicleContextForLead('org-1', {
      vin: 'UNKNOWNVIN',
      year: '2023',
      make: 'Honda',
      model: 'Civic',
    });

    expect(result).toEqual({ vehicleId: 'fuzzy-match-id', location: 'Provo' });
  });

  it('returns null when nothing matches', async () => {
    mockVehicleFind.mockReturnValue(selectLimitLean([]));

    const result = await resolveVehicleContextForLead('org-1', { year: '2024', make: 'Toyota', model: 'Camry' });

    expect(result).toBeNull();
  });

  it('returns null with no lookups at all when the descriptor has no VIN and no usable year/make/model', async () => {
    const result = await resolveVehicleContextForLead('org-1', {});

    expect(mockVehicleFindOne).not.toHaveBeenCalled();
    expect(mockVehicleFind).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('resolves a match with an undefined location when the vehicle has no dealerCity on file', async () => {
    mockVehicleFindOne.mockReturnValue(selectLean({ _id: 'vin-match-id', dealerCity: undefined }));

    const result = await resolveVehicleContextForLead('org-1', { vin: 'SOMEVIN' });

    expect(result).toEqual({ vehicleId: 'vin-match-id', location: undefined });
  });

  it('matches by stock number when the VIN is missing, before trying year+make+model', async () => {
    mockVehicleFind.mockReturnValueOnce(selectLimitLean([{ _id: 'stock-match-id', dealerCity: 'Orem' }]));

    const result = await resolveVehicleContextForLead('org-1', { stock: ' a1234 ', year: '2024', make: 'Toyota', model: 'Camry' });

    expect(mockVehicleFindOne).not.toHaveBeenCalled();
    expect(mockVehicleFind).toHaveBeenCalledTimes(1);
    expect(mockVehicleFind).toHaveBeenCalledWith({ organizationId: 'org-1', stockNumber: { $in: ['a1234', 'A1234'] } });
    expect(result).toEqual({ vehicleId: 'stock-match-id', location: 'Orem' });
  });

  it('falls back to stock number when the VIN is not in inventory', async () => {
    mockVehicleFindOne.mockReturnValue(selectLean(null));
    mockVehicleFind.mockReturnValueOnce(selectLimitLean([{ _id: 'stock-match-id', dealerCity: 'Lehi' }]));

    const result = await resolveVehicleContextForLead('org-1', { vin: 'NOTFOUND', stock: 'L555' });

    expect(result).toEqual({ vehicleId: 'stock-match-id', location: 'Lehi' });
  });

  it('leaves the store empty when the same stock number is at both stores', async () => {
    mockVehicleFind.mockReturnValueOnce(selectLimitLean([
      { _id: 'first', dealerCity: 'Lehi' },
      { _id: 'second', dealerCity: 'Orem' },
    ]));

    const result = await resolveVehicleContextForLead('org-1', { stock: 'DUP1' });

    expect(result).toEqual({ vehicleId: 'first', location: undefined, matchedStocks: ['', ''] });
  });

  it('moves on to year+make+model when the stock number is not in inventory', async () => {
    mockVehicleFind
      .mockReturnValueOnce(selectLimitLean([]))
      .mockReturnValueOnce(selectLimitLean([{ _id: 'fuzzy-match-id', year: 2024, make: 'Toyota', modelName: 'Camry', dealerCity: 'Orem' }]));

    const result = await resolveVehicleContextForLead('org-1', { stock: 'GONE1', year: '2024', make: 'Toyota', model: 'Camry' });

    expect(mockVehicleFind).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ vehicleId: 'fuzzy-match-id', location: 'Orem' });
  });

  it('does not guess the store when year+make+model matches cars at both stores', async () => {
    mockVehicleFind.mockReturnValue(selectLimitLean([
      { _id: 'lehi-camry', year: 2024, make: 'Toyota', modelName: 'Camry', dealerCity: 'Lehi' },
      { _id: 'orem-camry', year: 2024, make: 'Toyota', modelName: 'Camry', dealerCity: 'Orem' },
    ]));

    const result = await resolveVehicleContextForLead('org-1', { year: '2024', make: 'Toyota', model: 'Camry' });

    expect(result).toEqual({ vehicleId: 'lehi-camry', location: undefined, matchedStocks: ['', ''] });
  });

  it('keeps the store when every year+make+model match is at the same store', async () => {
    mockVehicleFind.mockReturnValue(selectLimitLean([
      { _id: 'camry-1', year: 2024, make: 'Toyota', modelName: 'Camry', dealerCity: 'Lehi' },
      { _id: 'camry-2', year: 2024, make: 'Toyota', modelName: 'Camry SE', dealerCity: ' lehi ' },
    ]));

    const result = await resolveVehicleContextForLead('org-1', { year: '2024', make: 'Toyota', model: 'Camry' });

    expect(result).toEqual({ vehicleId: 'camry-1', location: 'Lehi', matchedStocks: ['', ''] });
  });

  it('lists the stock number of every matched car when year+make+model matches several cars', async () => {
    mockVehicleFind.mockReturnValue(selectLimitLean([
      { _id: 'accord-1', year: 2023, make: 'Honda', modelName: 'Accord', dealerCity: 'OREM', stockNumber: ' L101 ' },
      { _id: 'accord-2', year: 2023, make: 'Honda', modelName: 'Accord', dealerCity: 'OREM', stockNumber: 'L102' },
    ]));

    const result = await resolveVehicleContextForLead('org-1', { year: '2023', make: 'Honda', model: 'Accord' });

    expect(result).toEqual({ vehicleId: 'accord-1', location: 'OREM', matchedStocks: ['L101', 'L102'] });
  });

  it('exports the shared Unknown Location label', () => {
    expect(UNMAPPED_LEAD_LOCATION_LABEL).toBe('Unknown Location');
  });
});
