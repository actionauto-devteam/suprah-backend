/**
 * Duplicate stock warning for Deal Desk.
 *
 * On unless DEAL_DESK_DUPLICATE_STOCK_WARNING is false, 0, off, or no.
 * Unset or blank stays on. While it is off, API responses stay as they are
 * today. A match never blocks create, update, submit, or Start Deal.
 */
import { STOCK_HOLDING_STAGES } from './constants';
import { envEnabled } from '../../utils/envFlag';

const HOLDING = new Set<string>(STOCK_HOLDING_STAGES);

export type DuplicateStockHit = {
  dealId: string;
  dealNumber: number;
  customerName: string;
  salespersonName: string;
  stage: string;
};

export type DuplicateStockGroup = {
  organizationId: string;
  stockNumber: string;
  deals: DuplicateStockHit[];
};

type StockDeal = {
  organizationId?: unknown;
  dealId?: unknown;
  _id?: unknown;
  dealNumber?: number;
  stage?: string | null;
  dead?: { at?: Date | string | null } | null;
  customer?: { firstName?: string | null; lastName?: string | null } | null;
  customerName?: string | null;
  salesperson?: { name?: string | null } | null;
  salespersonName?: string | null;
  vehicle?: { stockNumber?: string | null; stockKey?: string } | null;
  stockNumber?: string | null;
};

export function duplicateStockWarningEnabled(): boolean {
  return envEnabled('DEAL_DESK_DUPLICATE_STOCK_WARNING');
}

/** Trimmed, uppercase stock number. Empty, blank, and non-text values do not match anything. */
export function normalizeStockNumber(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).trim().toUpperCase();
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase();
}

export function stockNumberChanged(before: unknown, after: unknown): boolean {
  return normalizeStockNumber(before) !== normalizeStockNumber(after);
}

/** True when a patch actually changes the stock number (case and surrounding space ignored). */
export function updateChangesStock(beforeStock: unknown, set: Record<string, unknown>, unset: string[]): boolean {
  const touched = Object.prototype.hasOwnProperty.call(set, 'vehicle.stockNumber') || unset.includes('vehicle.stockNumber');
  if (!touched) return false;
  const after = Object.prototype.hasOwnProperty.call(set, 'vehicle.stockNumber') ? set['vehicle.stockNumber'] : '';
  return stockNumberChanged(beforeStock, after);
}

/** An open deal for this warning: not funded, not cancelled, and not dead. */
export function holdsStock(deal: { stage?: string | null; dead?: { at?: Date | string | null } | null } | null | undefined): boolean {
  if (!deal?.stage || !HOLDING.has(deal.stage)) return false;
  return !deal.dead?.at && !(deal as { duplicateOf?: { at?: unknown } | null }).duplicateOf?.at;
}

export function customerLabel(customer: { firstName?: string | null; lastName?: string | null } | null | undefined, fallback?: string | null): string {
  if (fallback && fallback.trim()) return fallback.trim();
  const name = [customer?.firstName, customer?.lastName].filter(Boolean).join(' ').trim();
  return name || 'Unnamed customer';
}

/** Writes the indexed stock key. Empty stocks clear it so they cannot match. */
export function applyVehicleStockKey(deal: {
  vehicle?: { stockNumber?: string | null; stockKey?: string } | null;
  set?: (path: string, value: unknown) => void;
}): void {
  const key = normalizeStockNumber(deal.vehicle?.stockNumber);
  const current = deal.vehicle?.stockKey;
  if (!key && !current) return;
  const next = key || undefined;
  if (typeof deal.set === 'function') deal.set('vehicle.stockKey', next);
  else if (deal.vehicle) deal.vehicle.stockKey = next;
}

export function normalizedStockExpression(): Record<string, unknown> {
  return {
    $toUpper: {
      $trim: {
        input: {
          $ifNull: ['$vehicle.stockKey', { $ifNull: ['$vehicle.stockNumber', ''] }],
        },
      },
    },
  };
}

/** One aggregation for a queue page: counts of open deals per stock key. */
export function openStockCountPipeline(organizationId: unknown, stockKeys: string[]): Record<string, unknown>[] {
  return [
    {
      $match: {
        organizationId,
        stage: { $in: STOCK_HOLDING_STAGES },
        'dead.at': null, 'duplicateOf.at': null,
        $or: [
          { 'vehicle.stockKey': { $in: stockKeys } },
          { 'vehicle.stockKey': { $exists: false }, 'vehicle.stockNumber': { $type: 'string', $gt: '' } },
        ],
      },
    },
    { $addFields: { _stockKey: normalizedStockExpression() } },
    { $match: { _stockKey: { $in: stockKeys } } },
    { $group: { _id: '$_stockKey', count: { $sum: 1 } } },
  ];
}

export function openDuplicateFilter(input: {
  organizationId: unknown;
  stockKey: string;
  excludeDealId?: unknown;
}): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    organizationId: input.organizationId,
    stage: { $in: STOCK_HOLDING_STAGES },
    'dead.at': null, 'duplicateOf.at': null,
    $or: [
      { 'vehicle.stockKey': input.stockKey },
      {
        'vehicle.stockKey': { $exists: false },
        $expr: {
          $eq: [
            {
              $toUpper: {
                $trim: { input: { $ifNull: ['$vehicle.stockNumber', ''] } },
              },
            },
            input.stockKey,
          ],
        },
      },
    ],
  };
  if (input.excludeDealId) filter._id = { $ne: input.excludeDealId };
  return filter;
}

/** Read-only report: every deal that still holds a non-empty stock number. */
export function openStockReportFilter(): Record<string, unknown> {
  return {
    stage: { $in: [...STOCK_HOLDING_STAGES] },
    'dead.at': null, 'duplicateOf.at': null,
    'vehicle.stockNumber': { $type: 'string', $gt: '' },
  };
}

export function uniqueStockKeys(deals: Array<{ vehicle?: { stockNumber?: string | null } | null; stockNumber?: string | null }>): string[] {
  const keys = new Set<string>();
  for (const deal of deals) {
    const key = normalizeStockNumber(deal.stockNumber ?? deal.vehicle?.stockNumber);
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * True when some other open deal in the counted set has this stock.
 * `counts` includes the deal itself when that deal still holds the stock.
 */
export function hasOtherOpenStock(
  deal: { stage?: string | null; dead?: { at?: Date | string | null } | null; vehicle?: { stockNumber?: string | null } | null; stockNumber?: string | null },
  counts: Map<string, number>,
): boolean {
  const key = normalizeStockNumber(deal.stockNumber ?? deal.vehicle?.stockNumber);
  if (!key) return false;
  const count = counts.get(key) || 0;
  return count - (holdsStock(deal) ? 1 : 0) > 0;
}

export function groupOpenDuplicateStock(deals: StockDeal[]): DuplicateStockGroup[] {
  const buckets = new Map<string, DuplicateStockGroup>();
  for (const deal of deals) {
    if (!holdsStock(deal)) continue;
    const stockNumber = normalizeStockNumber(deal.stockNumber ?? deal.vehicle?.stockNumber);
    if (!stockNumber || deal.organizationId == null || deal.organizationId === '') continue;
    const organizationId = String(deal.organizationId);
    const bucketKey = `${organizationId}\0${stockNumber}`;
    const hit: DuplicateStockHit = {
      dealId: String(deal.dealId ?? deal._id ?? ''),
      dealNumber: Number(deal.dealNumber) || 0,
      customerName: customerLabel(deal.customer, deal.customerName),
      salespersonName: (deal.salespersonName ?? deal.salesperson?.name ?? '').trim(),
      stage: deal.stage || '',
    };
    const group = buckets.get(bucketKey);
    if (group) group.deals.push(hit);
    else buckets.set(bucketKey, { organizationId, stockNumber, deals: [hit] });
  }
  return [...buckets.values()]
    .filter((group) => group.deals.length >= 2)
    .map((group) => ({
      ...group,
      deals: group.deals.slice().sort((a, b) => a.dealNumber - b.dealNumber || a.dealId.localeCompare(b.dealId)),
    }))
    .sort((a, b) => a.organizationId.localeCompare(b.organizationId) || a.stockNumber.localeCompare(b.stockNumber));
}
