/**
 * Deal stock # follows the inventory record for the same VIN.
 * Inventory is read-only; DealersCloud is never written.
 */
jest.mock('../../src/models/Vehicle.model', () => ({
  __esModule: true,
  default: { findOne: jest.fn(), find: jest.fn() },
}));
jest.mock('../../src/models/DealDeskDeal.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), find: jest.fn() },
}));
jest.mock('../../src/services/dealDesk/queue', () => ({
  logEvent: jest.fn().mockResolvedValue(undefined),
  postSystemMessage: jest.fn().mockResolvedValue(undefined),
}));

import Vehicle from '../../src/models/Vehicle.model';
import { logEvent, postSystemMessage } from '../../src/services/dealDesk/queue';
import { stockSyncNote, syncDealStockFromVin } from '../../src/services/dealDesk/stockSyncByVin';

const vin = 'KNDPUDDG5T7304695';

function vehicleQuery(row: Record<string, unknown> | null) {
  return {
    select: () => ({
      lean: async () => row,
    }),
  };
}

describe('stock sync by VIN', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('updates a mismatched stock # and notes the change in deal history', async () => {
    (Vehicle.findOne as jest.Mock).mockReturnValue(
      vehicleQuery({
        _id: 'veh-1',
        vin,
        stockNumber: 'M23611',
        year: 2026,
        make: 'Kia',
        modelName: 'Sportage',
        status: 'Ready for Sale',
      }),
    );
    const deal: any = {
      _id: 'deal-404',
      organizationId: 'org-1',
      vehicle: { vin, stockNumber: 'L22992' },
      set(path: string, value: unknown) {
        if (path === 'vehicle.stockNumber') this.vehicle.stockNumber = value;
        if (path === 'vehicle.stockKey') this.vehicle.stockKey = value;
      },
      save: jest.fn().mockResolvedValue(undefined),
    };

    const updated = await syncDealStockFromVin(deal);
    expect(updated.vehicle.stockNumber).toBe('M23611');
    expect(deal.save).toHaveBeenCalled();
    expect(logEvent).toHaveBeenCalledWith(
      deal,
      null,
      'stock_synced_from_vin',
      expect.objectContaining({ vin, fromStock: 'L22992', toStock: 'M23611' }),
    );
    expect(postSystemMessage).toHaveBeenCalledWith(deal, stockSyncNote('L22992', 'M23611', vin));
  });

  test('leaves the stock # alone when inventory already matches', async () => {
    (Vehicle.findOne as jest.Mock).mockReturnValue(
      vehicleQuery({ _id: 'veh-1', vin, stockNumber: 'M23611', status: 'Ready for Sale' }),
    );
    const deal: any = {
      _id: 'deal-404',
      organizationId: 'org-1',
      vehicle: { vin, stockNumber: 'M23611' },
      set: jest.fn(),
      save: jest.fn(),
    };
    await syncDealStockFromVin(deal);
    expect(deal.save).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
  });
});
