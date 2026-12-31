/**
 * Utah county from the deal's city or ZIP.
 *
 * Uses the existing tax tables: UTAH_ZIP_CITY, UTAH_CITY_TAX_RATES (city
 * codes start with the county number), and UTAH_COUNTY_TAX_RATES.
 * A ZIP whose USPS city is not on the tax city chart stays unknown.
 * No geocoding.
 */
import { UTAH_CITY_TAX_RATES, UTAH_COUNTY_TAX_RATES, UTAH_ZIP_CITY } from './utahSalesTaxRates';

const COUNTY_BY_CODE = new Map<string, string>();
for (const row of UTAH_COUNTY_TAX_RATES) {
  const code = String(row.code || '').slice(0, 2);
  const name = String(row.name || '').replace(/\s+County$/i, '').trim();
  if (code && name) COUNTY_BY_CODE.set(code, name);
}

function localityKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\bsaint\b/g, 'st')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(city|town|utah|ut)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CITY_COUNTY = new Map<string, string>();
for (const row of UTAH_CITY_TAX_RATES) {
  const county = COUNTY_BY_CODE.get(String(row.code || '').slice(0, 2));
  const key = localityKey(row.name);
  if (county && key && !CITY_COUNTY.has(key)) CITY_COUNTY.set(key, county);
}

export function normalizeCountyName(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const raw = input.trim().replace(/\s+county$/i, '').replace(/\s+/g, ' ');
  if (!raw) return undefined;
  const want = raw.toLowerCase();
  for (const name of COUNTY_BY_CODE.values()) {
    if (name.toLowerCase() === want) return name;
  }
  return undefined;
}

export function countyFromCity(city: unknown): string | undefined {
  if (typeof city !== 'string' || !city.trim()) return undefined;
  return CITY_COUNTY.get(localityKey(city));
}

export function countyFromZip(zip: unknown): string | undefined {
  const digits = String(zip || '').replace(/\D/g, '').slice(0, 5);
  if (digits.length !== 5) return undefined;
  const city = UTAH_ZIP_CITY[digits];
  if (!city) return undefined;
  return countyFromCity(city);
}

/** Prefer the typed city. ZIP is used only when the city is blank or unknown. */
export function utahCountyFromAddress(address: { city?: string | null; state?: string | null; zip?: string | null } | null | undefined): string | undefined {
  if (!address) return undefined;
  const state = String(address.state || '').trim().toUpperCase();
  if (state && state !== 'UT' && state !== 'UTAH') return undefined;
  return countyFromCity(address.city) || countyFromZip(address.zip);
}
