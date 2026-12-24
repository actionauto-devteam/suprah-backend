/**
 * Keep a deal's stock number aligned with the inventory record for its VIN.
 *
 * Reads inventory only. Never writes to DealersCloud and never texts a customer.
 */
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { STOCK_HOLDING_STAGES } from './constants';
import { applyVehicleStockKey, normalizeStockNumber } from './duplicateStock';
import { findInventoryUnit, normalizeVin } from './inventoryMatcher';
import { logEvent, postSystemMessage } from './queue';

export const STOCK_SYNC_ACTION = 'stock_synced_from_vin';

export function stockSyncNote(fromStock: string | null | undefined, toStock: string, vin: string): string {
  const previous = fromStock && String(fromStock).trim() ? String(fromStock).trim() : 'none';
  return `Stock # updated from ${previous} to ${toStock} to match inventory for VIN ${vin}.`;
}

/**
 * If the deal VIN matches an inventory unit whose stock # differs, update the
 * deal and write the change to deal history. Returns the deal (possibly updated).
 */
export async function syncDealStockFromVin(deal: any): Promise<any> {
  if (!deal) return deal;
  const vin = normalizeVin(deal.vehicle?.vin);
  if (!vin || vin.length < 11) return deal;
  const unit = await findInventoryUnit(deal.organizationId, { vin });
  const inventoryStock = unit?.stockNumber ? String(unit.stockNumber).trim() : '';
  if (!inventoryStock) return deal;
  if (normalizeStockNumber(deal.vehicle?.stockNumber) === normalizeStockNumber(inventoryStock)) return deal;

  const previous = deal.vehicle?.stockNumber ? String(deal.vehicle.stockNumber).trim() : '';
  if (typeof deal.set === 'function') {
    deal.set('vehicle.stockNumber', inventoryStock);
    applyVehicleStockKey(deal);
    await deal.save();
  } else if (deal._id) {
    const live = await DealDeskDeal.findById(deal._id);
    if (!live) return deal;
    live.set('vehicle.stockNumber', inventoryStock);
    applyVehicleStockKey(live);
    await live.save();
    deal = live;
  } else {
    return deal;
  }

  const note = stockSyncNote(previous, inventoryStock, vin);
  await logEvent(deal, null, STOCK_SYNC_ACTION, {
    vin,
    fromStock: previous || null,
    toStock: inventoryStock,
    vehicleId: unit?.vehicleId || null,
  });
  await postSystemMessage(deal, note);
  return deal;
}

/** After an inventory sync, align open deals whose VIN now maps to a different stock #. */
export async function sweepDealStockByVin(organizationId?: unknown): Promise<number> {
  const filter: Record<string, unknown> = {
    stage: { $in: STOCK_HOLDING_STAGES },
    'dead.at': null,
    'vehicle.vin': { $type: 'string', $gt: '' },
  };
  if (organizationId) filter.organizationId = organizationId;
  const deals = await DealDeskDeal.find(filter).limit(4000);
  let updated = 0;
  for (const deal of deals) {
    const before = normalizeStockNumber(deal.vehicle?.stockNumber);
    const next = await syncDealStockFromVin(deal);
    if (normalizeStockNumber(next?.vehicle?.stockNumber) !== before) updated += 1;
  }
  return updated;
}
