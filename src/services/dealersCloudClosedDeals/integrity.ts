import { isActiveOrClosedStatus, isClosedRetailDeal } from './closedDealRules';
import { unmatchedName } from './staffMap';
import type {
  ClosedDealIntegrityIssue,
  ClosedRetailDealView,
  DuplicateVehicleDealReport,
  ParsedDealersCloudDeal,
} from './types';

export function vehicleKeyForDeal(deal: Pick<ParsedDealersCloudDeal, 'vin' | 'vehicleId' | 'stockNumber'>): string | null {
  return deal.vin || deal.vehicleId || deal.stockNumber || null;
}

export function findDuplicateVehicleDeals(deals: ParsedDealersCloudDeal[]): DuplicateVehicleDealReport[] {
  const groups = new Map<string, ParsedDealersCloudDeal[]>();
  for (const deal of deals) {
    if (!isActiveOrClosedStatus(deal.dealStatusText) && String(deal.dealStatusText || '').toLowerCase() !== 'prospect') {
      continue;
    }
    const key = vehicleKeyForDeal(deal);
    if (!key) continue;
    const list = groups.get(key) || [];
    list.push(deal);
    groups.set(key, list);
  }
  const reports: DuplicateVehicleDealReport[] = [];
  for (const [vehicleKey, rows] of groups.entries()) {
    const uniqueIds = Array.from(new Set(rows.map((row) => row.dealId)));
    if (uniqueIds.length < 2) continue;
    const activeOrClosed = rows.filter((row) => isActiveOrClosedStatus(row.dealStatusText));
    const uniqueActive = Array.from(new Set(activeOrClosed.map((row) => row.dealId)));
    if (uniqueActive.length >= 2 || uniqueIds.length >= 2) {
      reports.push({
        vehicleKey,
        dealIds: uniqueIds,
        statuses: Array.from(new Set(rows.map((row) => String(row.dealStatusText || '')))),
      });
    }
  }
  return reports;
}

export function collectClosedRetailIntegrity(
  deals: ClosedRetailDealView[],
  env: NodeJS.ProcessEnv = process.env,
): ClosedDealIntegrityIssue[] {
  const issues: ClosedDealIntegrityIssue[] = [];
  for (const deal of deals) {
    if (!isClosedRetailDeal(deal, env)) continue;
    if (!String(deal.sellerName || '').trim()) {
      issues.push({
        dealId: deal.dealId,
        code: 'missing_seller',
        message: `Closed retail deal ${deal.dealId} is missing SellerName (0 salesmen).`,
      });
    }
    if (
      deal.sellerName
      && deal.secondSellerName
      && deal.sellerName.trim().toLowerCase() === deal.secondSellerName.trim().toLowerCase()
    ) {
      issues.push({
        dealId: deal.dealId,
        code: 'duplicate_second_seller',
        message: `Closed retail deal ${deal.dealId} has SecondSellerName identical to SellerName; credited once.`,
      });
    }
    if (!String(deal.signerName || '').trim()) {
      issues.push({
        dealId: deal.dealId,
        code: 'missing_signer',
        message: `Closed retail deal ${deal.dealId} is missing SignerName (0 finance managers).`,
      });
    }
    if (unmatchedName(deal.sellerMatch)) {
      issues.push({
        dealId: deal.dealId,
        code: 'unmatched_seller',
        message: `Unmatched SellerName "${deal.sellerName}" on deal ${deal.dealId}.`,
      });
    }
    if (deal.secondSellerName && unmatchedName(deal.secondSellerMatch) && deal.secondSellerName !== deal.sellerName) {
      issues.push({
        dealId: deal.dealId,
        code: 'unmatched_second_seller',
        message: `Unmatched SecondSellerName "${deal.secondSellerName}" on deal ${deal.dealId}.`,
      });
    }
    if (deal.signerName && unmatchedName(deal.signerMatch)) {
      issues.push({
        dealId: deal.dealId,
        code: 'unmatched_signer',
        message: `Unmatched SignerName "${deal.signerName}" on deal ${deal.dealId}.`,
      });
    }
  }
  return issues;
}
