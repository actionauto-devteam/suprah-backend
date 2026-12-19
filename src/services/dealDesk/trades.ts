/**
 * Multiple trade-ins on one deal.
 *
 * No migration runs. Existing deals keep a single `tradeIn` subdocument and
 * are not rewritten until the next save. Multi-trade is on unless
 * DEAL_DESK_MULTI_TRADE is `false`, `0`, `off`, or `no`. While it is off
 * this module is not consulted by the API, and the deal math keeps reading
 * `tradeIn` exactly as it did before multi-trade.
 *
 * While the flag is on:
 *   - `trades` (an array) is the source of truth when it is stored.
 *   - A deal that has never had `trades` written is read as a one-item array
 *     taken from `tradeIn` when `tradeIn.present === true`.
 *   - An empty `trades` array means "no trades", except when a legacy
 *     `tradeIn.present === true` is still there and the array is empty. That
 *     empty array is how Mongoose materializes a missing array, so it must
 *     not hide the legacy trade.
 *   - Saves dual-write. `trades` is stored, and `tradeIn` is refreshed so
 *     older clients still work: the first trade's vehicle, VIN, and miles,
 *     with allowance and payoff set to the totals used in the deal math.
 *   - Turning the flag off does not delete either field. The API stops
 *     returning `trades` and the math goes back to `tradeIn`.
 *
 * Trade credit for one unit is `allowance` when that number is set (including
 * 0), otherwise `acv`. ACV is the appraised cash value; allowance is the
 * credit on the deal. Totals sum that credit and the payoffs. Net equity is
 * total credit minus total payoff (negative means negative equity).
 */
import { round2 } from './calc';
import { multiTradeEnabled } from './flags';

export const MAX_TRADES = 8;

export interface DealTrade {
  _id?: unknown;
  vin?: string;
  year?: number;
  make?: string;
  model?: string;
  trim?: string;
  color?: string;
  mileage?: number;
  acv?: number;
  allowance?: number;
  desiredValue?: number;
  payoff?: number;
  payoffPerDiem?: number;
  payoffGoodThrough?: Date | string;
  lienholder?: string;
}

const IDENTITY_KEYS = ['vin', 'year', 'make', 'model', 'trim', 'color', 'mileage', 'acv', 'desiredValue', 'payoffPerDiem', 'payoffGoodThrough', 'lienholder'] as const;

export interface TradeTotals {
  allowance: number;
  payoff: number;
  net: number;
  count: number;
  trades: DealTrade[];
}

const num = (v: unknown): number => {
  const x = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(x) ? (x as number) : 0;
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function numOrU(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const x = typeof v === 'string' ? Number(String(v).replace(/[$,\s]/g, '')) : Number(v);
  return Number.isFinite(x) ? x : undefined;
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}

function dateOrU(v: unknown): Date | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function cleanVin(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const vin = s.toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
  return vin || undefined;
}

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

/** The credit this trade contributes. Allowance wins over ACV, including 0. */
export function tradeCredit(t: DealTrade | null | undefined): number {
  if (!t) return 0;
  if (isNum(t.allowance)) return t.allowance;
  if (isNum(t.acv)) return t.acv;
  return 0;
}

function hasSubstance(t: DealTrade): boolean {
  return Object.entries(t).some(([key, value]) => key !== '_id' && value !== undefined && value !== null && value !== '');
}

export function normalizeTradeInputs(raw: unknown): DealTrade[] {
  if (!Array.isArray(raw)) return [];
  const out: DealTrade[] = [];
  for (const row of raw.slice(0, MAX_TRADES)) {
    if (!row || typeof row !== 'object') continue;
    const src = row as Record<string, unknown>;
    const item = compact({
      vin: cleanVin(src.vin),
      year: numOrU(src.year),
      make: str(src.make),
      model: str(src.model),
      trim: str(src.trim),
      color: str(src.color),
      mileage: numOrU(src.mileage ?? src.miles),
      acv: numOrU(src.acv),
      allowance: numOrU(src.allowance),
      desiredValue: numOrU(src.desiredValue),
      payoff: numOrU(src.payoff),
      payoffPerDiem: numOrU(src.payoffPerDiem),
      payoffGoodThrough: dateOrU(src.payoffGoodThrough),
      lienholder: str(src.lienholder),
    }) as DealTrade;
    if (!hasSubstance(item)) continue;
    out.push(item);
  }
  return out;
}

function plain(t: any): Record<string, unknown> {
  if (!t) return {};
  if (typeof t.toObject === 'function') return t.toObject();
  return { ...t };
}

/** Legacy `tradeIn.present === true` becomes one trade. Anything else is none. */
export function tradesFromLegacy(tradeIn: any): DealTrade[] {
  if (!tradeIn || tradeIn.present !== true) return [];
  const [item] = normalizeTradeInputs([plain(tradeIn)]);
  return [item || {}];
}

/**
 * Stored `trades` when the array was actually saved. An empty array plus a
 * legacy trade that is still marked present is the unset-array case, so the
 * legacy trade is used instead.
 */
function storedTrade(row: any): DealTrade {
  const src = plain(row);
  const [item] = normalizeTradeInputs([src]);
  const trade = item || {};
  if (src._id) trade._id = src._id;
  return trade;
}

export function resolveTrades(deal: any): DealTrade[] {
  const raw = deal?.trades;
  if (Array.isArray(raw) && !(raw.length === 0 && deal?.tradeIn?.present === true)) {
    return raw.map(storedTrade);
  }
  return tradesFromLegacy(deal?.tradeIn);
}

export function tradeTotals(deal: any): TradeTotals {
  const trades = resolveTrades(deal);
  const allowance = round2(trades.reduce((sum, t) => sum + tradeCredit(t), 0));
  const payoff = round2(trades.reduce((sum, t) => sum + num(t.payoff), 0));
  return { allowance, payoff, net: round2(allowance - payoff), count: trades.length, trades };
}

/**
 * Older clients read `tradeIn`. Identity comes from the first trade. Allowance
 * and payoff are the totals the worksheet uses, so a single-trade client still
 * shows the same equity the desk math uses.
 */
export function legacyTradeFromTrades(trades: DealTrade[]): Record<string, unknown> {
  if (!trades.length) return { present: false };
  const first = trades[0] || {};
  const allowance = round2(trades.reduce((sum, t) => sum + tradeCredit(t), 0));
  const payoff = round2(trades.reduce((sum, t) => sum + num(t.payoff), 0));
  return compact({
    present: true,
    vin: first.vin,
    year: first.year,
    make: first.make,
    model: first.model,
    trim: first.trim,
    color: first.color,
    mileage: first.mileage,
    acv: first.acv,
    allowance,
    desiredValue: first.desiredValue,
    payoff,
    payoffPerDiem: first.payoffPerDiem,
    payoffGoodThrough: first.payoffGoodThrough,
    lienholder: first.lienholder,
  });
}

/**
 * Dual-write while the flag is on. `trades` in the request replaces the list.
 * A legacy `tradeIn` patch updates one trade (or the first trade's identity,
 * when the deal already has two or more) and then rewrites `tradeIn` from
 * the list so the totals stay aligned. With the flag off this is a no-op.
 */
export function applyMultiTradeWrite(input: { trades?: unknown }, set: Record<string, unknown>, existing?: any, unset?: string[]): void {
  if (!multiTradeEnabled()) return;
  const dropLegacyKeys = () => {
    for (const key of Object.keys(set)) {
      if (key === 'tradeIn' || key.startsWith('tradeIn.')) delete set[key];
    }
    if (!unset) return;
    for (let i = unset.length - 1; i >= 0; i--) {
      if (unset[i] === 'tradeIn' || unset[i].startsWith('tradeIn.')) unset.splice(i, 1);
    }
  };
  if (input.trades !== undefined) {
    dropLegacyKeys();
    const trades = normalizeTradeInputs(input.trades);
    set.trades = trades;
    set.tradeIn = legacyTradeFromTrades(trades);
    return;
  }

  const tradeKeys = Object.keys(set).filter((key) => key.startsWith('tradeIn.'));
  if (!tradeKeys.length) return;

  const merged = plain(existing?.tradeIn);
  for (const key of tradeKeys) merged[key.slice('tradeIn.'.length)] = set[key];

  const clearing = tradeKeys.includes('tradeIn.present') && merged.present === false;
  if (!clearing && merged.present !== true) return;

  let trades: DealTrade[];
  const stored: DealTrade[] = Array.isArray(existing?.trades)
    ? existing.trades.map((row: any) => storedTrade(row)).filter((row: DealTrade) => hasSubstance(row))
    : [];
  if (clearing) {
    trades = [];
  } else if (stored.length >= 2) {
    trades = stored.map((row: DealTrade) => ({ ...row }));
    const first: DealTrade = { ...(trades[0] || {}) };
    for (const key of IDENTITY_KEYS) {
      if (!tradeKeys.includes(`tradeIn.${key}`)) continue;
      if (merged[key] === undefined || merged[key] === null || merged[key] === '') delete first[key];
      else (first as any)[key] = merged[key];
    }
    trades[0] = first;
  } else {
    trades = tradesFromLegacy(merged);
  }

  dropLegacyKeys();
  set.trades = trades;
  set.tradeIn = legacyTradeFromTrades(trades);
}
