import { ApiError } from '../../utils/ApiError';
import { storeForLabel, storeForStock, type LeadStore } from '../../utils/leadStore';
import { normalizeLocationKey } from '../../utils/locationKey';
import { avgOrNull, moneyOrNull, ONLINE_STORE, UNASSIGNED_STORE } from './performanceScore';
import { PerformanceStoreRow } from './performanceTypes';

export { UNASSIGNED_STORE };

export interface StoreMatchRecord {
  code: string;
  name: string;
  keys: string[];
  stockPrefixes?: string[];
}

export interface StoreBucket {
  units: number;
  dealCount: number;
  revenues: number[];
  backends: number[];
}

export interface LaneMoneyTotals {
  units: number;
  dealCount: number;
  revenue: number | null;
  backendTotal: number | null;
  avgBackendPerDeal: number | null;
}

function asLeadStores(stores: StoreMatchRecord[]): LeadStore[] {
  return stores.map((store) => ({
    name: store.name,
    keys: store.keys,
    stockPrefixes: store.stockPrefixes,
  }));
}

function firstResolvedCode(codes: Array<string | null | undefined>): string {
  for (const code of codes) {
    if (code && code !== 'unknown' && code !== UNASSIGNED_STORE.code) return code;
  }
  return UNASSIGNED_STORE.code;
}

export function storeCodeForLabel(stores: StoreMatchRecord[], label: unknown): string | null {
  const name = storeForLabel(asLeadStores(stores), label);
  return name ? stores.find((store) => store.name === name)?.code || null : null;
}

export function storeCodeForStock(stores: StoreMatchRecord[], stock: unknown): string | null {
  const name = storeForStock(asLeadStores(stores), stock);
  return name ? stores.find((store) => store.name === name)?.code || null : null;
}

export function storeLabelForCode(stores: StoreMatchRecord[], code: string): string {
  if (code === ONLINE_STORE.code) return ONLINE_STORE.label;
  if (code === UNASSIGNED_STORE.code || code === 'unknown' || !code) return UNASSIGNED_STORE.label;
  return stores.find((store) => store.code === code)?.name || UNASSIGNED_STORE.label;
}

export function dealerCityOf(vehicle: unknown): unknown {
  if (!vehicle || typeof vehicle !== 'object') return null;
  return (vehicle as { dealerCity?: unknown }).dealerCity;
}

export function stockNumberOf(vehicle: unknown): unknown {
  if (!vehicle || typeof vehicle !== 'object') return null;
  const row = vehicle as { stockNumber?: unknown; stock?: unknown };
  return row.stockNumber || row.stock || null;
}

export function resolveSalesStoreCode(
  stores: StoreMatchRecord[],
  input: {
    online: boolean;
    location?: unknown;
    leadDealerCity?: unknown;
    inventoryDealerCity?: unknown;
    dealDealerCity?: unknown;
    leadStock?: unknown;
    inventoryStock?: unknown;
    dealStock?: unknown;
    purchaseStock?: unknown;
  },
): string {
  if (input.online) return ONLINE_STORE.code;
  return firstResolvedCode([
    storeCodeForLabel(stores, input.location),
    storeCodeForLabel(stores, input.leadDealerCity),
    storeCodeForLabel(stores, input.inventoryDealerCity),
    storeCodeForLabel(stores, input.dealDealerCity),
    storeCodeForStock(stores, input.leadStock),
    storeCodeForStock(stores, input.inventoryStock),
    storeCodeForStock(stores, input.dealStock),
    storeCodeForStock(stores, input.purchaseStock),
  ]);
}

export function resolveFinanceStoreCode(
  stores: StoreMatchRecord[],
  input: {
    dealDealerCity?: unknown;
    dealStock?: unknown;
    leadLocation?: unknown;
    leadDealerCity?: unknown;
    inventoryDealerCity?: unknown;
    leadStock?: unknown;
    inventoryStock?: unknown;
  },
): string {
  return firstResolvedCode([
    storeCodeForLabel(stores, input.dealDealerCity),
    storeCodeForStock(stores, input.dealStock),
    storeCodeForLabel(stores, input.leadLocation),
    storeCodeForLabel(stores, input.leadDealerCity),
    storeCodeForLabel(stores, input.inventoryDealerCity),
    storeCodeForStock(stores, input.leadStock),
    storeCodeForStock(stores, input.inventoryStock),
  ]);
}

function storeMatchesAlias(store: StoreMatchRecord, key: string): boolean {
  const candidates = [
    normalizeLocationKey(store.code),
    normalizeLocationKey(store.name),
    ...store.keys.map((item) => normalizeLocationKey(item)),
  ].filter(Boolean);
  if (candidates.includes(key)) return true;
  const words = key.split(' ').filter(Boolean);
  if (!words.length) return false;
  return candidates.some((candidate) => {
    const candidateWords = candidate.split(' ');
    return words.every((word) => candidateWords.includes(word));
  });
}

export function matchStoreAlias(raw: unknown, stores: StoreMatchRecord[]): string | null {
  const key = normalizeLocationKey(raw);
  if (!key) return null;
  const matches = stores.filter((store) => storeMatchesAlias(store, key));
  return matches.length === 1 ? matches[0].code : null;
}

export function parseStoreFilter(value: unknown, stores: StoreMatchRecord[]): string {
  const raw = String(value || 'all').trim().toLowerCase();
  if (!raw || raw === 'all') return 'all';
  if (raw === ONLINE_STORE.code) return ONLINE_STORE.code;
  if (raw === UNASSIGNED_STORE.code || raw === 'unknown') return UNASSIGNED_STORE.code;
  const exact = stores.find((store) => store.code === raw);
  if (exact) return exact.code;
  const alias = matchStoreAlias(raw, stores);
  if (alias) return alias;
  throw new ApiError(400, 'Unknown store filter');
}

export function emptyStoreBucket(): StoreBucket {
  return { units: 0, dealCount: 0, revenues: [], backends: [] };
}

export function bumpStoreBucket(
  buckets: Map<string, StoreBucket>,
  code: string,
  revenue: number | null,
  backend: number | null,
): void {
  const current = buckets.get(code) || emptyStoreBucket();
  current.units += 1;
  current.dealCount += 1;
  if (revenue != null) current.revenues.push(revenue);
  if (backend != null) current.backends.push(backend);
  buckets.set(code, current);
}

export function storeRowFromBucket(code: string, label: string, bucket?: StoreBucket): PerformanceStoreRow {
  const dealCount = bucket?.dealCount || 0;
  const revenue = moneyOrNull(bucket?.revenues || []);
  const backendTotal = moneyOrNull(bucket?.backends || []);
  return {
    code,
    label,
    units: bucket?.units || 0,
    dealCount,
    revenue,
    backendTotal,
    avgBackendPerDeal: avgOrNull(backendTotal, dealCount),
  };
}

export function unassignedStoreRow(buckets: Map<string, StoreBucket>): PerformanceStoreRow | null {
  const bucket = buckets.get(UNASSIGNED_STORE.code);
  if (!bucket || bucket.units <= 0) return null;
  return storeRowFromBucket(UNASSIGNED_STORE.code, UNASSIGNED_STORE.label, bucket);
}

export function totalsFromBuckets(
  buckets: Map<string, StoreBucket>,
  storeFilter: string,
  options: { financeOnlineEmpty?: boolean } = {},
): LaneMoneyTotals {
  if (options.financeOnlineEmpty && storeFilter === ONLINE_STORE.code) {
    return { units: 0, dealCount: 0, revenue: null, backendTotal: null, avgBackendPerDeal: null };
  }
  const selected = storeFilter === 'all'
    ? Array.from(buckets.values())
    : [buckets.get(storeFilter)].filter((bucket): bucket is StoreBucket => Boolean(bucket));
  const units = selected.reduce((sum, bucket) => sum + bucket.units, 0);
  const dealCount = selected.reduce((sum, bucket) => sum + bucket.dealCount, 0);
  const revenue = moneyOrNull(selected.flatMap((bucket) => bucket.revenues));
  const recordedBackend = moneyOrNull(selected.flatMap((bucket) => bucket.backends));
  const backendTotal = dealCount > 0 ? (recordedBackend ?? 0) : recordedBackend;
  return {
    units,
    dealCount,
    revenue,
    backendTotal,
    avgBackendPerDeal: avgOrNull(backendTotal, dealCount),
  };
}
