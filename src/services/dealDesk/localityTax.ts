/**
 * Utah dealer-location sales tax for Deal Desk.
 *
 * A Utah dealer sale is sourced to the selling lot (Pub 5 / UCA 59-12-213).
 * DealersCloud charged deal #345 at Lehi's 7.45%, which is Action Auto's
 * Lehi lot rate. Combined rates come from the Tax Commission 2026 Q4 chart.
 *
 * Lot city, in order: inventory dealerCity copied onto the deal, then the
 * stock prefix (L = Lehi, M = Orem), then settings.dealerTaxCity (default
 * Lehi). Soft and overridable: a staff-entered rate stays `manual`.
 */
import { UTAH_CITY_TAX_RATES, type UtahTaxLocality } from './utahSalesTaxRates';
import { localityTaxEnabled } from './flags';

export type TaxRateSource = 'dealer-location' | 'settings-default' | 'manual';

export interface ResolvedTaxRate {
  taxRate: number;
  taxRateSource: TaxRateSource;
  taxLocality: string | null;
}

export const DEFAULT_DEALER_TAX_CITY = 'Lehi';

/** Action Auto stock prefixes already used as lot filters on the desk. */
const STOCK_PREFIX_CITY: Record<string, string> = { L: 'Lehi', M: 'Orem' };

const CITY_BY_KEY = new Map<string, UtahTaxLocality>();

function localityKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(city|town|utah|ut)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

for (const row of UTAH_CITY_TAX_RATES) CITY_BY_KEY.set(localityKey(row.name), row);

function nearlyEqual(a: unknown, b: unknown): boolean {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.001;
}

function lookupCity(city: string): UtahTaxLocality | undefined {
  if (!city) return undefined;
  return CITY_BY_KEY.get(localityKey(city));
}

export function dealerCityFromDeal(
  deal: { vehicle?: { dealerCity?: string | null; stockNumber?: string | null } | null } | null | undefined,
  dealerTaxCity?: string | null,
): string {
  const fromVehicle = String(deal?.vehicle?.dealerCity ?? '').trim();
  if (fromVehicle) return fromVehicle;
  const stock = String(deal?.vehicle?.stockNumber ?? '').trim().toUpperCase();
  const prefix = stock.match(/^[A-Z]+/)?.[0] || '';
  if (prefix && STOCK_PREFIX_CITY[prefix]) return STOCK_PREFIX_CITY[prefix];
  return String(dealerTaxCity || DEFAULT_DEALER_TAX_CITY).trim() || DEFAULT_DEALER_TAX_CITY;
}

export function resolveDealerLocationTax(
  deal: { vehicle?: { dealerCity?: string | null; stockNumber?: string | null } | null } | null | undefined,
  defaultTaxRate: number,
  dealerTaxCity?: string | null,
): ResolvedTaxRate {
  const fallback: ResolvedTaxRate = {
    taxRate: Number.isFinite(Number(defaultTaxRate)) ? Number(defaultTaxRate) : 0,
    taxRateSource: 'settings-default',
    taxLocality: null,
  };
  if (!localityTaxEnabled()) return fallback;
  const city = dealerCityFromDeal(deal, dealerTaxCity);
  const hit = lookupCity(city);
  if (!hit) return fallback;
  return { taxRate: hit.rate, taxRateSource: 'dealer-location', taxLocality: hit.name };
}

export function dealIsOpenForTaxRefresh(deal: { stage?: string; dead?: { at?: unknown } | null; duplicateOf?: { at?: unknown } | null } | null | undefined): boolean {
  if (!deal) return false;
  if (deal.dead?.at || deal.duplicateOf?.at) return false;
  return deal.stage !== 'funded' && deal.stage !== 'cancelled';
}

function writeTax(deal: any, next: { taxRate: number; taxRateSource: TaxRateSource; taxLocality: string | null }) {
  if (typeof deal.set === 'function') {
    deal.set('fourSquare.taxRate', next.taxRate);
    deal.set('fourSquare.taxRateSource', next.taxRateSource);
    deal.set('fourSquare.taxLocality', next.taxLocality);
    return;
  }
  deal.fourSquare = { ...(deal.fourSquare || {}), ...next };
}

/**
 * Apply dealer-location tax to an open deal. Returns true when a stored field changed.
 * An unchanged echo of fourSquare.taxRate is not treated as a manual override.
 */
export function syncDealLocalityTax(
  deal: any,
  opts: {
    defaultTaxRate: number;
    dealerTaxCity?: string | null;
    previousTaxRate?: number | null;
    previousSource?: TaxRateSource | string | null;
    incomingTaxRate?: number | null;
    taxRateProvided?: boolean;
  },
): boolean {
  if (!deal || !localityTaxEnabled() || !dealIsOpenForTaxRefresh(deal)) return false;

  const previousTaxRate = opts.previousTaxRate !== undefined ? opts.previousTaxRate : deal.fourSquare?.taxRate;
  const previousSource = (opts.previousSource !== undefined ? opts.previousSource : deal.fourSquare?.taxRateSource) as TaxRateSource | undefined;
  const resolved = resolveDealerLocationTax(deal, opts.defaultTaxRate, opts.dealerTaxCity);
  const incoming = opts.incomingTaxRate;
  const provided = !!opts.taxRateProvided && incoming != null && Number.isFinite(Number(incoming));
  const echoed = provided && previousTaxRate != null && nearlyEqual(incoming, previousTaxRate);

  let next: ResolvedTaxRate;
  if (provided && !echoed) {
    if (nearlyEqual(incoming, resolved.taxRate)) next = resolved;
    else next = { taxRate: Number(incoming), taxRateSource: 'manual', taxLocality: null };
  } else if (previousSource === 'manual') {
    return false;
  } else if (
    !previousSource &&
    previousTaxRate != null &&
    !nearlyEqual(previousTaxRate, opts.defaultTaxRate) &&
    !nearlyEqual(previousTaxRate, resolved.taxRate)
  ) {
    next = { taxRate: Number(previousTaxRate), taxRateSource: 'manual', taxLocality: null };
  } else {
    next = resolved;
  }

  const changed =
    !nearlyEqual(deal.fourSquare?.taxRate, next.taxRate) ||
    deal.fourSquare?.taxRateSource !== next.taxRateSource ||
    (deal.fourSquare?.taxLocality || null) !== (next.taxLocality || null);
  if (changed) writeTax(deal, next);
  return changed;
}
