/**
 * F&I leaderboard contract rules.
 *
 * A deal counts once, on its first contract date. Current state must still be
 * signed, funded, or Follow Up after signing. Dead, cancelled, and never-signed
 * deals do not count. Funding in a later period does not count the deal again.
 */
export interface ContractPerson {
  id?: unknown;
  name?: unknown;
}

export interface DcProfitRow {
  dealId?: unknown;
  stockNumber?: unknown;
  vin?: unknown;
  buyerName?: unknown;
  dealStatusText?: unknown;
  backendProfit?: unknown;
  backendGross?: unknown;
  productProfit?: unknown;
  financeReserve?: unknown;
  reserve?: unknown;
  amPrice?: unknown;
  vscPrice?: unknown;
  vtrPrice?: unknown;
}

export interface BackendProfitPick {
  amount: number | null;
  source: 'dc' | 'desk' | 'missing';
  missing: boolean;
}

const PRODUCT_PROFIT_KEYS = ['productProfit', 'ProductProfit', 'AftermarketProfit', 'ProductGross'];
const RESERVE_KEYS = ['financeReserve', 'FinanceReserve', 'Reserve', 'DealerReserve', 'reserve'];

export function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/[$,\s]/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function firstFinite(row: Record<string, unknown>, keys: string[]): number | null {
  const wanted = new Map(keys.map((key) => [key.toLowerCase(), true]));
  for (const [key, value] of Object.entries(row || {})) {
    if (!wanted.has(key.toLowerCase())) continue;
    const amount = finiteNumber(value);
    if (amount != null) return amount;
  }
  return null;
}

/** Explicit back-end profit on a DealersCloud row. VGP and NetPL are not back-end profit. */
export function dcBackendProfitFromRow(row: Record<string, unknown> | null | undefined): {
  backendProfit: number | null;
  backendGross: number | null;
  productProfit: number | null;
  financeReserve: number | null;
  reserve: number | null;
} {
  const src = row || {};
  return {
    backendProfit: firstFinite(src, ['backendProfit', 'BackendProfit', 'BackEndProfit']),
    backendGross: firstFinite(src, ['backendGross', 'BackendGross', 'BackEndGross', 'TotalBackendGross', 'TotalBackEndGross', 'FIGross', 'FinanceGross']),
    productProfit: firstFinite(src, PRODUCT_PROFIT_KEYS),
    financeReserve: firstFinite(src, ['financeReserve', 'FinanceReserve', 'DealerReserve']),
    reserve: firstFinite(src, ['reserve', 'Reserve']),
  };
}

export function dcBackendProfitAmount(row: DcProfitRow | null | undefined): number | null {
  if (!row) return null;
  const total = finiteNumber(row.backendProfit) ?? finiteNumber(row.backendGross);
  if (total != null) return total;
  const product = finiteNumber(row.productProfit);
  const reserve = finiteNumber(row.financeReserve) ?? finiteNumber(row.reserve);
  if (product != null || reserve != null) return (product || 0) + (reserve || 0);
  // Deal list has no documented back-gross column. AMPrice is the aftermarket total on that list.
  const aftermarket = finiteNumber(row.amPrice);
  if (aftermarket != null) return aftermarket;
  const vsc = finiteNumber(row.vscPrice);
  const vtr = finiteNumber(row.vtrPrice);
  if (vsc == null && vtr == null) return null;
  return (vsc || 0) + (vtr || 0);
}

export function firstContractAt(deal: any): Date | null {
  const stored = deal?.timestamps?.firstSignedAt ? new Date(deal.timestamps.firstSignedAt) : null;
  if (stored && !Number.isNaN(stored.getTime())) return stored;
  const signedHistory = (deal?.stageHistory || [])
    .filter((entry: any) => entry?.stage === 'signed' && entry?.enteredAt)
    .map((entry: any) => new Date(entry.enteredAt))
    .filter((date: Date) => !Number.isNaN(date.getTime()))
    .sort((a: Date, b: Date) => a.getTime() - b.getTime());
  if (signedHistory.length) return signedHistory[0];
  const signedAt = deal?.timestamps?.signedAt ? new Date(deal.timestamps.signedAt) : null;
  if (signedAt && !Number.isNaN(signedAt.getTime())) return signedAt;
  const fundedOnly = deal?.stage === 'funded' || deal?.followUpFromStatus === 'funded';
  const fundedAt = fundedOnly && deal?.timestamps?.fundedAt ? new Date(deal.timestamps.fundedAt) : null;
  if (fundedAt && !Number.isNaN(fundedAt.getTime())) return fundedAt;
  return null;
}

export function isContractedState(deal: any): boolean {
  if (deal?.dead?.at) return false;
  const stage = String(deal?.stage || '');
  if (stage === 'cancelled') return false;
  if (stage === 'signed' || stage === 'funded') return true;
  if (stage === 'follow_up') {
    const from = String(deal?.followUpFromStatus || '');
    return from === 'signed' || from === 'funded';
  }
  return false;
}

export function signingFinanceManager(deal: any): ContractPerson | null {
  const snapshot = deal?.signedFinanceManager;
  if (snapshot?.id) return snapshot;
  const confirmed = deal?.signedConfirmation?.financeManager;
  if (confirmed?.id) return confirmed;
  if (deal?.financeManager?.id) return deal.financeManager;
  return null;
}

export function normalizeStock(value: unknown): string {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function normalizeCustomer(deal: any): string {
  const first = String(deal?.customer?.firstName || '').trim().toLowerCase();
  const last = String(deal?.customer?.lastName || '').trim().toLowerCase();
  return `${first} ${last}`.trim().replace(/\s+/g, ' ');
}

export function deskDcDealId(deal: any): string {
  const raw = deal?.dcDealNumber ?? deal?.externalRefs?.dealersCloud?.dealId ?? deal?.dcHandoff?.dcDealId ?? '';
  return String(raw || '').trim().replace(/^0+/, '');
}

function dcCancelled(row: DcProfitRow): boolean {
  return String(row?.dealStatusText || '').trim().toLowerCase() === 'cancelled';
}

export function matchDcDeal(deal: any, rows: DcProfitRow[]): DcProfitRow | null {
  const usable = rows.filter((row) => !dcCancelled(row));
  const dcId = deskDcDealId(deal);
  if (dcId) {
    const byId = usable.find((row) => String(row.dealId || '').trim().replace(/^0+/, '') === dcId);
    if (byId) return byId;
  }
  const stock = normalizeStock(deal?.vehicle?.stockNumber);
  const customer = normalizeCustomer(deal);
  if (stock && customer) {
    const byStock = usable.filter((row) => normalizeStock(row.stockNumber) === stock && String(row.buyerName || '').trim().toLowerCase().replace(/\s+/g, ' ') === customer);
    if (byStock.length === 1) return byStock[0];
    const withProfit = byStock.find((row) => dcBackendProfitAmount(row) != null);
    if (withProfit) return withProfit;
  }
  const vin = String(deal?.vehicle?.vin || '').trim().toUpperCase();
  if (vin && customer) {
    const byVin = usable.filter((row) => String(row.vin || '').trim().toUpperCase() === vin && String(row.buyerName || '').trim().toLowerCase().replace(/\s+/g, ' ') === customer);
    if (byVin.length === 1) return byVin[0];
  }
  return null;
}

export function pickBackendProfit(deal: any, dcRow: DcProfitRow | null): BackendProfitPick {
  const dcAmount = dcBackendProfitAmount(dcRow);
  if (dcAmount != null) return { amount: dcAmount, source: 'dc', missing: false };
  const signed = finiteNumber(deal?.signedConfirmation?.backendProfit);
  if (signed != null) return { amount: signed, source: 'desk', missing: false };
  const desk = finiteNumber(deal?.fourSquare?.backendProducts);
  if (desk != null) return { amount: desk, source: 'desk', missing: false };
  return { amount: null, source: 'missing', missing: true };
}

function dedupeRank(deal: any): number {
  let rank = 0;
  if (deskDcDealId(deal)) rank += 4;
  if (finiteNumber(deal?.fourSquare?.backendProducts) != null) rank += 2;
  if (deal?.stage === 'funded') rank += 1;
  return rank;
}

/** Keep one desk record per stock + customer. Blank stock or customer stays separate. */
export function dedupeContractedDeals<T extends Record<string, any>>(deals: T[]): T[] {
  const kept = new Map<string, T>();
  const unique: T[] = [];
  for (const deal of deals) {
    const stock = normalizeStock(deal?.vehicle?.stockNumber);
    const customer = normalizeCustomer(deal);
    if (!stock || !customer) {
      unique.push(deal);
      continue;
    }
    const key = `${stock}|${customer}`;
    const current = kept.get(key);
    if (!current) {
      kept.set(key, deal);
      continue;
    }
    const currentAt = firstContractAt(current)?.getTime() ?? Number.POSITIVE_INFINITY;
    const nextAt = firstContractAt(deal)?.getTime() ?? Number.POSITIVE_INFINITY;
    if (nextAt < currentAt || (nextAt === currentAt && dedupeRank(deal) > dedupeRank(current)) || (nextAt === currentAt && dedupeRank(deal) === dedupeRank(current) && Number(deal.dealNumber || 0) < Number(current.dealNumber || 0))) {
      kept.set(key, deal);
    }
  }
  return [...unique, ...kept.values()];
}

export function inPeriod(date: Date | null, start: Date, end: Date): boolean {
  return Boolean(date && date >= start && date < end);
}

