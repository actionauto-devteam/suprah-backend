/** Tiny vehicle-sold helpers that serialize can import without pulling push. */

export interface VehicleSoldFlag {
  stockNumber: string | null;
  vin: string | null;
  soldOnDealId: string | null;
  soldOnDealNumber: number | null;
  source: 'deal' | 'inventory' | 'dealerscloud';
  at: Date | string;
  resolvedAt?: Date | string | null;
  notifiedAt?: Date | string | null;
  notifyKey?: string | null;
  notifiedKeys?: string[] | null;
  lastPushAt?: Date | string | null;
}

export function unresolvedVehicleSold(deal: { vehicleSold?: VehicleSoldFlag | null } | null | undefined): VehicleSoldFlag | null {
  const flag = deal?.vehicleSold;
  if (!flag?.at || flag.resolvedAt) return null;
  return flag;
}

export function soldVehicleDto(flag: VehicleSoldFlag | null | undefined) {
  if (!flag?.at) return null;
  return {
    stockNumber: flag.stockNumber || null,
    vin: flag.vin || null,
    soldOnDealId: flag.soldOnDealId || null,
    soldOnDealNumber: flag.soldOnDealNumber ?? null,
    source: flag.source,
    at: flag.at,
    resolvedAt: flag.resolvedAt || null,
  };
}
