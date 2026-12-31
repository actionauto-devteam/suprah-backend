/**
 * Back-end profit from a read-only DealersCloud deal page.
 * Retail prices on the deal list are not profit.
 */
import { finiteNumber } from '../leaderboard/financeContracted';

export interface DealDetailProfit {
  productProfit: number | null;
  financeReserve: number | null;
  backendProfit: number | null;
}

function decode(html: string): string {
  return String(html || '')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, '&');
}

function extractJsonArrays(html: string, key: string): unknown[] {
  const source = decode(html);
  const marker = new RegExp(`"${key}"\\s*:\\s*\\[`, 'g');
  const found: unknown[] = [];
  let match: RegExpExecArray | null;
  while ((match = marker.exec(source))) {
    const start = source.indexOf('[', match.index);
    if (start < 0) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i += 1) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(source.slice(start, i + 1));
            if (Array.isArray(parsed)) found.push(...parsed);
          } catch {
            // Keep looking for another copy of the array.
          }
          break;
        }
      }
    }
  }
  return found;
}

function extractReserve(html: string): number | null {
  const source = decode(html);
  const block = source.match(/"_?Reserve"\s*:\s*\{[\s\S]{0,800}?\}/);
  const haystack = block ? block[0] : source;
  for (const key of ['RetainAmount', 'FlatReserve', 'DealerReserve', 'FinanceReserve']) {
    const hit = haystack.match(new RegExp(`"${key}"\\s*:\\s*"?(-?\\d+(?:\\.\\d+)?)"?`));
    const amount = hit ? finiteNumber(hit[1]) : null;
    if (amount != null) return amount;
  }
  return null;
}

function productProfitOf(rows: unknown[]): number | null {
  let profit = 0;
  let counted = 0;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    if (row.IsRemoved === true || row.IsVoid === true) continue;
    const price = finiteNumber(row.Price ?? row.price);
    const cost = finiteNumber(row.Cost ?? row.cost ?? row.DealerCost);
    if (price == null || cost == null) continue;
    profit += price - cost;
    counted += 1;
  }
  return counted ? Math.round(profit * 100) / 100 : null;
}

export function parseDealDetailProfit(html: string): DealDetailProfit {
  const products = [
    ...extractJsonArrays(html, 'AfterMarketProducts'),
    ...extractJsonArrays(html, 'backendProducts'),
  ];
  const productProfit = productProfitOf(products);
  const financeReserve = extractReserve(html);
  if (productProfit == null && financeReserve == null) {
    return { productProfit: null, financeReserve: null, backendProfit: null };
  }
  return {
    productProfit,
    financeReserve,
    backendProfit: Math.round(((productProfit || 0) + (financeReserve || 0)) * 100) / 100,
  };
}

export const DEAL_PROFIT_LOOKBACK_DAYS = 120;
export const DEAL_PROFIT_CACHE_MS = 12 * 60 * 60 * 1000;

export function dealIsInProfitWindow(dealDate: Date | null | undefined, now = new Date()): boolean {
  if (!dealDate || Number.isNaN(dealDate.getTime())) return false;
  return now.getTime() - dealDate.getTime() <= DEAL_PROFIT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
}

export function cachedProfitIsFresh(fetchedAt: Date | null | undefined, now = new Date()): boolean {
  if (!fetchedAt || Number.isNaN(fetchedAt.getTime())) return false;
  return now.getTime() - fetchedAt.getTime() <= DEAL_PROFIT_CACHE_MS;
}
