/**
 * Read-only DealersCloud deal lookup by deal number.
 * Used when the closed-deal sync collection does not have that DealID.
 * Logs into DealersCloud and GETs the deals index. Never writes to DealersCloud
 * and never stores the fetched row.
 */
import { DEALERSCLOUD_STORES, formatDealersCloudDate } from '../dealersCloudClosedDeals/storeMap';
import { parseDealsFromHtml } from '../dealersCloudClosedDeals/parseDealsHtml';
import type { DcMismatchRow } from './dcMismatchWarning';

const cache = new Map<string, { at: number; row: DcMismatchRow | null }>();
const CACHE_MS = 10 * 60_000;

function wideRange(now = new Date()): { from: string; to: string } {
  const from = new Date(now.getTime() - 400 * 24 * 60 * 60 * 1000);
  return { from: formatDealersCloudDate(from), to: formatDealersCloudDate(now) };
}

function rowFromParsed(deal: {
  dealId: string;
  vin?: string | null;
  stockNumber?: string | null;
  make?: string | null;
  model?: string | null;
  dealStatusText?: string | null;
  dealTypeText?: string | null;
  typeOfDeal?: string | null;
  dealDate?: Date | null;
  dealDateText?: string | null;
  lienHolderName?: string | null;
  bankName?: string | null;
  buyerName?: string | null;
  coBuyerName?: string | null;
  paymentModeText?: string | null;
  amountFinanced?: number | null;
}): DcMismatchRow {
  return {
    dealId: deal.dealId,
    vin: deal.vin ?? null,
    stockNumber: deal.stockNumber ?? null,
    make: deal.make ?? null,
    vehicleModel: deal.model ?? null,
    dealStatusText: deal.dealStatusText ?? null,
    dealTypeText: deal.dealTypeText ?? null,
    typeOfDeal: deal.typeOfDeal ?? null,
    dealDate: deal.dealDate ?? null,
    dealDateText: deal.dealDateText ?? null,
    lienHolderName: deal.lienHolderName ?? null,
    bankName: deal.bankName ?? null,
    buyerName: deal.buyerName ?? null,
    coBuyerName: deal.coBuyerName ?? null,
    paymentModeText: deal.paymentModeText ?? null,
    amountFinanced: deal.amountFinanced ?? null,
  };
}

export function cachedDcDeal(dealId: string): DcMismatchRow | null | undefined {
  const hit = cache.get(dealId);
  if (!hit || Date.now() - hit.at > CACHE_MS) return undefined;
  return hit.row;
}

/** GET the DealersCloud deals index and return one deal. Does not write anywhere. */
export async function fetchDcDealReadOnly(dealId: string): Promise<DcMismatchRow | null> {
  const id = String(dealId || '').trim();
  if (!id) return null;
  const cached = cachedDcDeal(id);
  if (cached !== undefined) return cached;
  const { loadWorkerEnv } = await import('../../workers/dealerscloudDryRun/env');
  const { defaultLaunch, fetchStoreDealsHtml, login } = await import('../../workers/dealersCloudClosedDealsSync/browser');
  const env = loadWorkerEnv(process.env, { dealersCloud: true, suprahApi: false });
  const page = await defaultLaunch(true);
  try {
    await login(page, env.dealersCloudUrl, env.dealersCloudUsername, env.dealersCloudPassword);
    const range = wideRange();
    for (const store of DEALERSCLOUD_STORES) {
      const html = await fetchStoreDealsHtml(page, env.dealersCloudUrl, store, range.from, range.to);
      const parsed = parseDealsFromHtml(html, store);
      const hit = parsed.deals.find((deal) => String(deal.dealId) === id);
      if (hit) {
        const row = rowFromParsed(hit);
        cache.set(id, { at: Date.now(), row });
        return row;
      }
    }
    cache.set(id, { at: Date.now(), row: null });
    return null;
  } finally {
    await page.close();
  }
}
