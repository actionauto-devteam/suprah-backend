import type { DealersCloudStoreCode } from './types';

export const DEALERSCLOUD_SOLD_AT = {
  lehi: '1359428',
  orem: '1375472',
} as const;

export const DEALERSCLOUD_STORE_BY_SOLD_AT: Record<string, DealersCloudStoreCode> = {
  '1359428': 'lehi',
  '1375472': 'orem',
};

export const DEALERSCLOUD_STORES: DealersCloudStoreCode[] = ['lehi', 'orem'];

export function storeCodeForSoldAtId(soldAtId: string | number | null | undefined): DealersCloudStoreCode | null {
  const key = String(soldAtId || '').trim();
  return DEALERSCLOUD_STORE_BY_SOLD_AT[key] || null;
}

export function soldAtIdForStore(store: DealersCloudStoreCode): string {
  return DEALERSCLOUD_SOLD_AT[store];
}

export function formatDealersCloudDate(date: Date, timeZone = 'America/Denver'): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  const year = parts.find((part) => part.type === 'year')?.value;
  return `${month}/${day}/${year}`;
}

export function monthToDateRange(now = new Date(), timeZone = 'America/Denver'): { from: string; to: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now);
  const month = parts.find((part) => part.type === 'month')?.value;
  const year = parts.find((part) => part.type === 'year')?.value;
  return {
    from: `${month}/1/${year}`,
    to: formatDealersCloudDate(now, timeZone),
  };
}
