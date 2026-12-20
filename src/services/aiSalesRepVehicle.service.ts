import Vehicle from '../models/Vehicle.model';
import { inStockUnits, loadOrgInventory } from './dealDesk/inventoryMatcher';
import logger from '../utils/logger';

function vehicleLabel(unit: { year?: number | null; make?: string | null; model?: string | null; trim?: string | null }): string {
  return [unit.year, unit.make, unit.model, unit.trim].filter(Boolean).join(' ').trim();
}

export async function buildSoldVehicleContextNote(input: {
  organizationId: any;
  lead: any;
}): Promise<string> {
  try {
    const vehicleId = input.lead?.vehicleId;
    let sold = false;
    let soldLabel = vehicleLabel(input.lead?.vehicle || {});
    if (vehicleId) {
      const vehicle: any = await Vehicle.findOne({ _id: vehicleId, organizationId: input.organizationId })
        .select('status year make model trim stockNumber vin')
        .lean();
      if (vehicle?.status === 'Sold') {
        sold = true;
        soldLabel = vehicleLabel(vehicle) || soldLabel;
      }
    }
    if (!sold) return '';

    const inventory = await loadOrgInventory(input.organizationId);
    const similar = inStockUnits(inventory)
      .filter((unit) => {
        if (!input.lead?.vehicle?.make) return true;
        return String(unit.make || '').toLowerCase() === String(input.lead.vehicle.make).toLowerCase();
      })
      .slice(0, 3)
      .map((unit) => vehicleLabel(unit))
      .filter(Boolean);

    const similarLine = similar.length
      ? `Similar in-stock cars you can offer: ${similar.join('; ')}.`
      : 'Offer to look at similar in-stock cars with the team.';
    return `The vehicle the customer asked about${soldLabel ? ` (${soldLabel})` : ''} has sold. Say so plainly and ${similarLine} Do not quote prices.`;
  } catch (err) {
    logger.warn({ err, leadId: input.lead?._id }, '[AiSalesRep] Could not build sold-vehicle context');
    return '';
  }
}
