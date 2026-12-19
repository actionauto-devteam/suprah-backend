/**
 * Utah buyer-locality sales tax for Deal Desk.
 *
 * DealersCloud charged deal #345 at Lehi's combined rate. Utah's published
 * motor-vehicle rule for a dealer sale is the dealer location (Pub 5 /
 * UCA 59-12-213), but the desk's job here is to match the DMS figure, which
 * followed the buyer's Utah locality. Combined rates come from the Tax
 * Commission 2026 Q4 chart in utahSalesTaxRates.ts.
 *
 * Soft and overridable: a staff-entered rate is stored as `manual` and is
 * never replaced. Missing or non-Utah addresses keep the settings default.
 */
import {
  UTAH_CITY_TAX_RATES,
  UTAH_COUNTY_TAX_RATES,
  UTAH_ZIP_CITY,
  type UtahTaxLocality,
} from './utahSalesTaxRates';
import { localityTaxEnabled } from './flags';

export type TaxRateSource = 'buyer-locality' | 'settings-default' | 'manual';

export interface BuyerAddress {
  street?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
}

export interface ResolvedTaxRate {
  taxRate: number;
  taxRateSource: TaxRateSource;
  taxLocality: string | null;
}

const CITY_BY_KEY = new Map<string, UtahTaxLocality>();
const COUNTY_BY_KEY = new Map<string, UtahTaxLocality>();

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
for (const row of UTAH_COUNTY_TAX_RATES) {
  COUNTY_BY_KEY.set(localityKey(row.name), row);
  COUNTY_BY_KEY.set(localityKey(row.name.replace(/ County$/i, '')), row);
}

const CITY_ALIASES: Record<string, string> = {
  slc: 'salt lake',
  'salt lake city': 'salt lake',
  'st george': 'st george',
  'saint george': 'st george',
  'st george city': 'st george',
  'park city east': 'park city east',
};

function aliasKey(value: string): string {
  const key = localityKey(value);
  return CITY_ALIASES[key] || key;
}

function nearlyEqual(a: unknown, b: unknown): boolean {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.001;
}

function zip5(raw: unknown): string | undefined {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length >= 5 ? digits.slice(0, 5) : undefined;
}

function utahState(raw: unknown): boolean {
  const s = String(raw ?? '').trim().toUpperCase();
  return s === 'UT' || s === 'UTAH';
}

function looksLikeUtahZip(zip: string | undefined): boolean {
  return !!zip && zip.startsWith('84');
}

/** Pull city / state / ZIP out of a free-form street line when structured fields are empty. */
export function addressFromDeal(deal: { customer?: { address?: BuyerAddress | null } | null } | null | undefined): BuyerAddress {
  const address = deal?.customer?.address || {};
  const street = String(address.street ?? '').trim();
  const city = String(address.city ?? '').trim();
  const state = String(address.state ?? '').trim();
  const zip = String(address.zip ?? '').trim();
  if (city || state || zip) return { street, city, state, zip };

  const parsedZip = street.match(/\b(84\d{3})(?:-\d{4})?\b/);
  const parsedState = street.match(/\b(UT|Utah)\b/i);
  let parsedCity = '';
  if (parsedZip) {
    const before = street.slice(0, parsedZip.index).replace(/[,\s]+$/, '');
    const parts = before.split(',').map((p) => p.trim()).filter(Boolean);
    parsedCity = parts.length ? parts[parts.length - 1].replace(/\b(UT|Utah)\b/i, '').trim() : '';
  }
  if (!parsedCity) parsedCity = cityFromText(street);
  return {
    street,
    city: parsedCity,
    state: parsedState ? parsedState[1] : '',
    zip: parsedZip ? parsedZip[1] : '',
  };
}

function cityFromText(text: string): string {
  const hay = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  let best = '';
  for (const row of UTAH_CITY_TAX_RATES) {
    const name = row.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (name.length >= 4 && hay.includes(` ${name} `) && name.length > best.length) best = row.name;
  }
  return best;
}

function lookupCity(city: string): UtahTaxLocality | undefined {
  if (!city) return undefined;
  return CITY_BY_KEY.get(aliasKey(city));
}

function lookupCounty(city: string): UtahTaxLocality | undefined {
  if (!city) return undefined;
  return COUNTY_BY_KEY.get(localityKey(city)) || COUNTY_BY_KEY.get(aliasKey(city));
}

function lookupZip(zip: string | undefined): UtahTaxLocality | undefined {
  if (!zip) return undefined;
  const city = UTAH_ZIP_CITY[zip];
  if (!city) return undefined;
  return lookupCity(city) || lookupCounty(city);
}

/**
 * Combined Utah rate for a buyer address, otherwise the settings default.
 * City wins over ZIP. A non-Utah state, or a ZIP outside 84xxx with no Utah
 * city match, stays on the default.
 */
export function resolveBuyerLocalityTax(address: BuyerAddress | null | undefined, defaultTaxRate: number): ResolvedTaxRate {
  const fallback: ResolvedTaxRate = {
    taxRate: Number.isFinite(Number(defaultTaxRate)) ? Number(defaultTaxRate) : 0,
    taxRateSource: 'settings-default',
    taxLocality: null,
  };
  if (!localityTaxEnabled()) return fallback;

  const city = String(address?.city ?? '').trim();
  const state = String(address?.state ?? '').trim();
  const zip = zip5(address?.zip);
  const hasUtahSignal = utahState(state) || looksLikeUtahZip(zip) || (!state && (!!lookupCity(city) || !!lookupZip(zip)));
  if (state && !utahState(state) && !looksLikeUtahZip(zip)) return fallback;
  if (!hasUtahSignal && !city && !zip) return fallback;
  if (state && !utahState(state)) return fallback;

  const fromCity = lookupCity(city) || lookupCounty(city);
  const fromZip = lookupZip(zip);
  const hit = fromCity || (!city ? fromZip : fromCity);
  if (!hit) return fallback;
  if (state && !utahState(state)) return fallback;
  if (!state && zip && !looksLikeUtahZip(zip) && !fromCity) return fallback;

  return { taxRate: hit.rate, taxRateSource: 'buyer-locality', taxLocality: hit.name };
}

export function dealIsOpenForTaxRefresh(deal: { stage?: string; dead?: { at?: unknown } | null } | null | undefined): boolean {
  if (!deal) return false;
  if (deal.dead?.at) return false;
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
 * Apply locality tax to an open deal. Returns true when a stored field changed.
 * `taxRateProvided` means this save included fourSquare.taxRate (the desk form
 * always sends it). An unchanged echo is not treated as a manual override.
 */
export function syncDealLocalityTax(
  deal: any,
  opts: {
    defaultTaxRate: number;
    previousTaxRate?: number | null;
    previousSource?: TaxRateSource | string | null;
    incomingTaxRate?: number | null;
    taxRateProvided?: boolean;
  },
): boolean {
  if (!deal || !localityTaxEnabled() || !dealIsOpenForTaxRefresh(deal)) return false;

  const previousTaxRate = opts.previousTaxRate !== undefined ? opts.previousTaxRate : deal.fourSquare?.taxRate;
  const previousSource = (opts.previousSource !== undefined ? opts.previousSource : deal.fourSquare?.taxRateSource) as TaxRateSource | undefined;
  const resolved = resolveBuyerLocalityTax(addressFromDeal(deal), opts.defaultTaxRate);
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
