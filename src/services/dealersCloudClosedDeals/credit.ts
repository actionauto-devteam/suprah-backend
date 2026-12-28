import { normalizePersonName } from './staffMap';
import type { DealersCloudSalesCreditShare, DealersCloudStaffMatch, ParsedDealersCloudDeal } from './types';

export function salesCreditSharesForDeal(
  deal: Pick<ParsedDealersCloudDeal, 'sellerName' | 'secondSellerName'>,
  sellerMatch: DealersCloudStaffMatch | null,
  secondSellerMatch: DealersCloudStaffMatch | null,
): { shares: DealersCloudSalesCreditShare[]; duplicateSecondSeller: boolean } {
  const seller = String(deal.sellerName || '').trim();
  const second = String(deal.secondSellerName || '').trim();
  if (!seller && !second) return { shares: [], duplicateSecondSeller: false };
  if (seller && second && normalizePersonName(seller) === normalizePersonName(second)) {
    return {
      duplicateSecondSeller: true,
      shares: [{ sellerName: seller, credit: 1, role: 'seller', match: sellerMatch }],
    };
  }
  if (seller && second) {
    return {
      duplicateSecondSeller: false,
      shares: [
        { sellerName: seller, credit: 0.5, role: 'seller', match: sellerMatch },
        { sellerName: second, credit: 0.5, role: 'second-seller', match: secondSellerMatch },
      ],
    };
  }
  if (seller) {
    return {
      duplicateSecondSeller: false,
      shares: [{ sellerName: seller, credit: 1, role: 'seller', match: sellerMatch }],
    };
  }
  return {
    duplicateSecondSeller: false,
    shares: [{ sellerName: second, credit: 1, role: 'second-seller', match: secondSellerMatch }],
  };
}

export function dealRevenue(deal: Pick<ParsedDealersCloudDeal, 'salePrice' | 'saleTotal'>): number | null {
  if (typeof deal.salePrice === 'number' && Number.isFinite(deal.salePrice)) return deal.salePrice;
  if (typeof deal.saleTotal === 'number' && Number.isFinite(deal.saleTotal)) return deal.saleTotal;
  return null;
}
