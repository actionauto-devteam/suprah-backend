import { stripDealPii } from './pii';
import { soldAtIdForStore } from './storeMap';
import { dcBackendProfitFromRow } from '../leaderboard/financeContracted';
import type { DealersCloudDealParseResult, DealersCloudStoreCode, ParsedDealersCloudDeal } from './types';

const DATE_MS = /\/Date\((-?\d+)(?:[+-]\d+)?\)\//;

export function parseDealersCloudDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  const text = String(value).trim();
  const ms = text.match(DATE_MS);
  if (ms) return new Date(Number(ms[1]));
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractBalancedObject(source: string, start: number): string | null {
  if (source[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function tryParseJson(raw: string): unknown {
  const attempts = [raw, raw.replace(/\\"/g, '"'), decodeHtmlEntities(raw)];
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch {
      // Try the next decoding.
    }
  }
  return null;
}

export function extractEmbeddedDealsData(html: string): { list: unknown[]; pagesize?: unknown; totalpages?: unknown } {
  const source = String(html || '');
  const decoded = decodeHtmlEntities(source);
  const markers = [/\bdata\s*=\s*\{/g, /"list"\s*:\s*\[/g];
  for (const haystack of [source, decoded]) {
    for (const marker of markers) {
      marker.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = marker.exec(haystack))) {
        const braceAt = haystack[match.index] === '{'
          ? match.index
          : haystack.lastIndexOf('{', match.index);
        if (braceAt < 0) continue;
        const objectText = extractBalancedObject(haystack, braceAt);
        if (!objectText) continue;
        const parsed = tryParseJson(objectText);
        if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { list?: unknown }).list)) {
          return parsed as { list: unknown[]; pagesize?: unknown; totalpages?: unknown };
        }
      }
    }
  }
  throw new Error('DealersCloud deals page did not contain embedded data.list JSON.');
}

function asString(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function buyerNameOf(row: Record<string, unknown>, keys: string[]): string | null {
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(row || {})) {
    if (!wanted.has(key.toLowerCase())) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = value as Record<string, unknown>;
      const joined = [nested.FirstName || nested.firstName || nested.First, nested.LastName || nested.lastName || nested.Last]
        .map((part) => asString(part))
        .filter(Boolean)
        .join(' ');
      if (joined) return joined;
      const named = asString(nested.Name || nested.name || nested.FullName || nested.CustomerName);
      if (named && named !== '[object Object]') return named;
      continue;
    }
    const name = asString(value);
    if (name && name !== '[object Object]') return name;
  }
  return null;
}

function joinedName(row: Record<string, unknown>, firstKeys: string[], lastKeys: string[]): string | null {
  const read = (keys: string[]) => {
    const wanted = new Set(keys.map((key) => key.toLowerCase()));
    for (const [key, value] of Object.entries(row || {})) {
      if (wanted.has(key.toLowerCase())) {
        const text = asString(value);
        if (text) return text;
      }
    }
    return '';
  };
  const joined = [read(firstKeys), read(lastKeys)].filter(Boolean).join(' ');
  return joined || null;
}

function asNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(String(value).replace(/[$,]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseDealRow(
  raw: unknown,
  storeCode: DealersCloudStoreCode,
): { deal: ParsedDealersCloudDeal | null; strippedKeys: string[]; error?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { deal: null, strippedKeys: [], error: 'Deal row was not an object.' };
  }
  const rawRow = raw as Record<string, unknown>;
  const buyerName =
    buyerNameOf(rawRow, ['Customer', 'CustomerName', 'BuyerName', 'Buyer', 'FullName']) ||
    joinedName(rawRow, ['CustomerFirstName', 'BuyerFirstName', 'FirstName'], ['CustomerLastName', 'BuyerLastName', 'LastName']);
  const coBuyerName =
    buyerNameOf(rawRow, ['CoBuyer', 'CoBuyerName', 'CobuyerName', 'CoBuyerFullName']) ||
    joinedName(rawRow, ['CoBuyerFirstName', 'CobuyerFirstName'], ['CoBuyerLastName', 'CobuyerLastName']);
  const { clean, strippedKeys } = stripDealPii(rawRow);
  const dealId = asString(clean.DealID);
  if (!dealId) return { deal: null, strippedKeys, error: 'Deal row missing DealID.' };
  return {
    strippedKeys,
    deal: {
      dealId,
      storeCode,
      soldAtId: soldAtIdForStore(storeCode),
      dealDate: parseDealersCloudDate(clean.DealDate) || parseDealersCloudDate(clean.DealDateText),
      dealDateText: asString(clean.DealDateText),
      vehicleId: asString(clean.VehicleID),
      vin: asString(clean.VIN),
      stockNumber: asString(clean.StockNumber),
      modelYear: asNumber(clean.ModelYear),
      make: asString(clean.Make),
      model: asString(clean.Model),
      mileage: asNumber(clean.Mileage),
      salePrice: asNumber(clean.SalePrice),
      saleTotal: asNumber(clean.SaleTotal),
      balanceDue: asNumber(clean.BalanceDue),
      typeOfDeal: asString(clean.TypeOfDeal),
      dealTypeText: asString(clean.TypeOfDealText) || asString(clean.TypeOfDeal),
      dealStatusId: asString(clean.DealStatusID),
      dealStatusText: asString(clean.DealStatusIDText),
      sellerName: asString(clean.SellerName),
      secondSellerName: asString(clean.SecondSellerName),
      signerName: asString(clean.SignerName),
      buyerName,
      coBuyerName,
      lienHolderName: asString(clean.LienHolderName),
      leadSourceName: asString(clean.LeadSourceName),
      paymentModeText: asString(clean.PaymentModeText),
      bankName: asString(clean.BankName),
      lastFundedDateAddText: asString(clean.LastFundedDateAddText),
      totalCostPlusPackFee: asNumber(clean.TotalCostPlusPackFee),
      vgp: asNumber(clean.VGP),
      netPl: asNumber(clean.NetPL),
      commissionPaid: asNumber(clean.CommissionPaid),
      amountFinanced: asNumber(clean.AmountFinanced),
      ...dcBackendProfitFromRow(clean),
      amPrice: asNumber(clean.AMPrice),
      vscPrice: asNumber(clean.VSCPrice),
      vtrPrice: asNumber(clean.VTRPrice),
      vgp2: asNumber(clean.VGP2),
    },
  };
}

export function parseDealsFromHtml(html: string, storeCode: DealersCloudStoreCode): DealersCloudDealParseResult {
  const data = extractEmbeddedDealsData(html);
  return parseDealList(data.list, storeCode);
}

export function parseDealList(list: unknown[], storeCode: DealersCloudStoreCode): DealersCloudDealParseResult {
  const deals: ParsedDealersCloudDeal[] = [];
  const errors: string[] = [];
  const stripped = new Set<string>();
  for (const [index, row] of (list || []).entries()) {
    try {
      const parsed = parseDealRow(row, storeCode);
      parsed.strippedKeys.forEach((key) => stripped.add(key));
      if (parsed.error) {
        errors.push(`row ${index}: ${parsed.error}`);
        continue;
      }
      if (parsed.deal) deals.push(parsed.deal);
    } catch (err) {
      errors.push(`row ${index}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { deals, errors, strippedPiiKeys: Array.from(stripped).sort() };
}

export function dedupeDealsById(deals: ParsedDealersCloudDeal[]): {
  deals: ParsedDealersCloudDeal[];
  duplicateDealIds: string[];
} {
  const byId = new Map<string, ParsedDealersCloudDeal>();
  const duplicateDealIds: string[] = [];
  for (const deal of deals) {
    const existing = byId.get(deal.dealId);
    if (!existing) {
      byId.set(deal.dealId, deal);
      continue;
    }
    duplicateDealIds.push(deal.dealId);
    if (existing.storeCode !== deal.storeCode) {
      byId.set(deal.dealId, existing);
    }
  }
  return { deals: Array.from(byId.values()), duplicateDealIds: Array.from(new Set(duplicateDealIds)) };
}

export function mergeStoreDealLists(
  lists: Array<{ storeCode: DealersCloudStoreCode; deals: ParsedDealersCloudDeal[] }>,
): { deals: ParsedDealersCloudDeal[]; duplicateDealIds: string[] } {
  return dedupeDealsById(lists.flatMap((entry) => entry.deals.map((deal) => ({ ...deal, storeCode: entry.storeCode }))));
}
