/**
 * Database lookups for the duplicate-stock warning.
 * The queue uses one aggregate per list. A single deal uses one find.
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import {
  DuplicateStockHit,
  duplicateStockWarningEnabled,
  hasOtherOpenStock,
  normalizeStockNumber,
  openDuplicateFilter,
  openStockCountPipeline,
  uniqueStockKeys,
  customerLabel,
} from './duplicateStock';
import { toDealSummary } from './serialize';
import { attachDcContractedAlerts } from './dcContractedAlert';
import { attachDcMismatchWarnings } from './dcMismatchWarning';

const HIT_FIELDS = 'dealNumber stage customer.firstName customer.lastName salesperson.name';

function asObjectId(value: unknown): Types.ObjectId | null {
  if (value instanceof Types.ObjectId) return value;
  const text = String(value ?? '');
  return Types.ObjectId.isValid(text) && String(new Types.ObjectId(text)) === text ? new Types.ObjectId(text) : null;
}

export async function findOpenDuplicateStock(input: {
  organizationId: unknown;
  stockNumber: unknown;
  excludeDealId?: unknown;
}): Promise<DuplicateStockHit[]> {
  const stockKey = normalizeStockNumber(input.stockNumber);
  const organizationId = asObjectId(input.organizationId);
  if (!stockKey || !organizationId) return [];
  const excludeDealId = input.excludeDealId ? asObjectId(input.excludeDealId) : null;
  const rows = await DealDeskDeal.find(openDuplicateFilter({
    organizationId,
    stockKey,
    excludeDealId: excludeDealId || undefined,
  }) as Record<string, unknown>)
    .select(HIT_FIELDS)
    .sort({ dealNumber: 1 })
    .lean();
  return rows.map((row: any) => ({
    dealId: String(row._id),
    dealNumber: Number(row.dealNumber) || 0,
    customerName: customerLabel(row.customer),
    salespersonName: String(row.salesperson?.name || '').trim(),
    stage: String(row.stage || ''),
  }));
}

export async function countOpenDuplicateStock(
  organizationId: unknown,
  deals: Array<{ vehicle?: { stockNumber?: string | null } | null; stockNumber?: string | null }>,
): Promise<Map<string, number>> {
  const stockKeys = uniqueStockKeys(deals);
  const orgId = asObjectId(organizationId);
  if (!stockKeys.length || !orgId) return new Map();
  const rows = await DealDeskDeal.aggregate(openStockCountPipeline(orgId, stockKeys) as unknown as Parameters<typeof DealDeskDeal.aggregate>[0]);
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(String(row._id), Number(row.count) || 0);
  return counts;
}

/** Queue summaries. When the warning is off, this is toDealSummary and nothing else. */
export async function summarizeDeals(organizationId: unknown, deals: any[]): Promise<any[]> {
  await attachDcContractedAlerts(organizationId, deals);
  await attachDcMismatchWarnings(organizationId, deals);
  if (!duplicateStockWarningEnabled()) return deals.map((deal) => toDealSummary(deal));
  try {
    const counts = await countOpenDuplicateStock(organizationId, deals);
    return deals.map((deal) => toDealSummary(deal, { hasDuplicateStock: hasOtherOpenStock(deal, counts) }));
  } catch (err) {
    console.error('[deal-desk] duplicate stock list failed', err);
    return deals.map((deal) => toDealSummary(deal));
  }
}
