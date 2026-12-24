import { isClosedRetailDeal } from './closedDealRules';
import { salesCreditSharesForDeal } from './credit';
import { collectClosedRetailIntegrity, findDuplicateVehicleDeals } from './integrity';
import { matchStaffName, type DealsStaffMapEntry } from './staffMap';
import type {
  ClosedDealIntegrityIssue,
  ClosedRetailDealView,
  DuplicateVehicleDealReport,
  ParsedDealersCloudDeal,
  StaffDirectoryPerson,
} from './types';

export function resolveDealStaff(
  deals: ParsedDealersCloudDeal[],
  staffMap: Record<string, DealsStaffMapEntry>,
  directory: StaffDirectoryPerson[],
): ClosedRetailDealView[] {
  return deals.map((deal) => {
    const sellerMatch = matchStaffName(deal.sellerName, staffMap, directory);
    const secondSellerMatch = matchStaffName(deal.secondSellerName, staffMap, directory);
    const signerMatch = matchStaffName(deal.signerName, staffMap, directory);
    const credits = salesCreditSharesForDeal(deal, sellerMatch, secondSellerMatch);
    return {
      ...deal,
      sellerMatch,
      secondSellerMatch,
      signerMatch,
      salesCredits: credits.shares,
    };
  });
}

export function summarizeResolvedDeals(
  deals: ClosedRetailDealView[],
  env: NodeJS.ProcessEnv = process.env,
): {
  closedRetail: ClosedRetailDealView[];
  integrity: ClosedDealIntegrityIssue[];
  duplicateVehicles: DuplicateVehicleDealReport[];
  unmatchedSellerNames: string[];
  unmatchedSignerNames: string[];
} {
  const closedRetail = deals.filter((deal) => isClosedRetailDeal(deal, env));
  const integrity = collectClosedRetailIntegrity(deals, env);
  const unmatchedSellerNames = Array.from(new Set(
    closedRetail.flatMap((deal) => deal.salesCredits
      .filter((share) => share.match?.source === 'unmatched')
      .map((share) => share.sellerName)),
  )).sort();
  const unmatchedSignerNames = Array.from(new Set(
    closedRetail
      .filter((deal) => deal.signerMatch?.source === 'unmatched' && deal.signerName)
      .map((deal) => String(deal.signerName)),
  )).sort();
  return {
    closedRetail,
    integrity,
    duplicateVehicles: findDuplicateVehicleDeals(deals),
    unmatchedSellerNames,
    unmatchedSignerNames,
  };
}
