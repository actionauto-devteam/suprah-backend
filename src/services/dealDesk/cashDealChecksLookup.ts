/**
 * Read-only lookup of a DealersCloud closed deal for cash-deal warnings.
 * Never writes to DealersCloud or to the closed-deal collection.
 */
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import {
  cashDealWarnings,
  cashTradeCheckEnabled,
  dcDealIdOf,
  type CashDealWarning,
  type DcClosedDealSnapshot,
} from './cashDealChecks';

function snapshotOf(row: any): DcClosedDealSnapshot {
  return {
    dealId: row.dealId ?? null,
    vin: row.vin ?? null,
    stockNumber: row.stockNumber ?? null,
    typeOfDeal: row.typeOfDeal ?? null,
    dealTypeText: row.dealTypeText ?? null,
    effectiveTypeOfDeal: row.effectiveTypeOfDeal ?? null,
    lienHolderName: row.lienHolderName ?? null,
    bankName: row.bankName ?? null,
    paymentModeText: row.paymentModeText ?? null,
    amountFinanced: row.amountFinanced ?? null,
    tradeAllowance: row.tradeAllowance ?? null,
    tradePayoff: row.tradePayoff ?? null,
  };
}

export async function findClosedDealForDeskDeal(deal: any): Promise<DcClosedDealSnapshot | null> {
  if (!deal?.organizationId) return null;
  const dealId = dcDealIdOf(deal);
  const vin = String(deal?.vehicle?.vin || '').trim();
  const stockNumber = String(deal?.vehicle?.stockNumber || '').trim();
  const org = deal.organizationId;
  try {
    if (dealId) {
      const byId = await DealersCloudClosedDeal.findOne({ organizationId: org, dealId }).lean();
      if (byId) return snapshotOf(byId);
    }
    if (vin) {
      const byVin = await DealersCloudClosedDeal.findOne({ organizationId: org, vin }).lean();
      if (byVin) return snapshotOf(byVin);
    }
    if (stockNumber) {
      const byStock = await DealersCloudClosedDeal.findOne({ organizationId: org, stockNumber }).lean();
      if (byStock) return snapshotOf(byStock);
    }
  } catch (err) {
    console.error('[deal-desk] closed-deal lookup failed', err);
  }
  return null;
}

export async function loadCashDealWarnings(deal: any): Promise<CashDealWarning[]> {
  if (!cashTradeCheckEnabled()) return [];
  const dc = await findClosedDealForDeskDeal(deal);
  return cashDealWarnings(deal, dc);
}

export async function attachCashDealWarnings<T extends Record<string, any>>(deal: T): Promise<T> {
  if (!deal) return deal;
  const warnings = await loadCashDealWarnings(deal);
  (deal as any).cashDealWarnings = warnings;
  return deal;
}
