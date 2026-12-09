const mockVehicleFind = jest.fn();
const mockVehicleClaim = jest.fn();
const mockProcessVehicle = jest.fn();
const mockIsWithinSendingHours = jest.fn();

jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { find: mockVehicleFind, findOneAndUpdate: mockVehicleClaim },
}));
jest.mock('../../src/services/priceDropEmail.service', () => ({ processVehicleForPriceDrop: mockProcessVehicle }));
jest.mock('../../src/utils/sendingWindow', () => ({ isWithinSendingHours: mockIsWithinSendingHours }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));

import { runPriceDropEmailSweep } from '../../src/schedulers/priceDropEmail.scheduler';

const NOTHING = { vehiclesScanned: 0, vehiclesProcessed: 0, leadsMatched: 0, errors: 0 };

function vehicles(list: unknown[]) {
  mockVehicleFind.mockReturnValue({ limit: () => ({ lean: async () => list }) });
}

describe('runPriceDropEmailSweep', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsWithinSendingHours.mockReturnValue(true);
    mockVehicleClaim.mockImplementation(async (filter: any) => ({ _id: filter._id }));
    mockProcessVehicle.mockResolvedValue({ matched: 1 });
  });

  it('does not start a second sweep while one is still running, so two runs never work on the same customers at once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vehicles([{ _id: 'vehicle-1' }]);
    mockProcessVehicle.mockImplementationOnce(async () => { await gate; return { matched: 2 }; });

    const first = runPriceDropEmailSweep();
    await expect(runPriceDropEmailSweep()).resolves.toEqual(NOTHING);
    expect(mockVehicleFind).toHaveBeenCalledTimes(1);

    release();
    await expect(first).resolves.toEqual({ vehiclesScanned: 1, vehiclesProcessed: 1, leadsMatched: 2, errors: 0 });

    await expect(runPriceDropEmailSweep()).resolves.toEqual({ vehiclesScanned: 1, vehiclesProcessed: 1, leadsMatched: 1, errors: 0 });
    expect(mockVehicleFind).toHaveBeenCalledTimes(2);
  });

  it('lets the next sweep run after one fails', async () => {
    mockVehicleFind.mockImplementationOnce(() => { throw new Error('db down'); });
    await expect(runPriceDropEmailSweep()).rejects.toThrow('db down');

    vehicles([]);
    await expect(runPriceDropEmailSweep()).resolves.toEqual(NOTHING);
    expect(mockVehicleFind).toHaveBeenCalledTimes(2);
  });

  it('does nothing outside sending hours', async () => {
    mockIsWithinSendingHours.mockReturnValue(false);
    vehicles([{ _id: 'vehicle-1' }]);
    await expect(runPriceDropEmailSweep()).resolves.toEqual(NOTHING);
    expect(mockVehicleFind).not.toHaveBeenCalled();
  });
});
