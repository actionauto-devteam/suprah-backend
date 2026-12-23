import { assertSnapshotSafe, SnapshotSafetyError } from './sensitive';
import type {
  DcAddress,
  DcCoBuyer,
  DcHandoffSnapshot,
  DcParty,
  DcProduct,
  DcRebate,
  DcTrade,
} from './types';

export class SnapshotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotValidationError';
  }
}

function text(v: unknown, max = 200): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function finite(v: unknown): number | null {
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim()) n = Number(v.replace(/[$,\s]/g, ''));
  else return null;
  if (!Number.isFinite(n) || n < -10_000_000 || n > 10_000_000) return null;
  return n;
}

function addressOf(raw: unknown): DcAddress | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const address: DcAddress = {
    street: text(src.street, 160),
    city: text(src.city, 80),
    state: text(src.state, 40),
    zip: text(src.zip, 20),
  };
  if (!address.street && !address.city && !address.state && !address.zip) return null;
  return address;
}

function partyOf(raw: unknown): DcParty {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    name: text(src.name, 160) || '',
    cell: text(src.cell, 40),
    email: text(src.email, 160),
    address: addressOf(src.address),
  };
}

function coBuyerOf(raw: unknown): DcCoBuyer | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const party = partyOf(src);
  const relationship = text(src.relationship, 80);
  if (!party.name && !party.cell && !party.email && !party.address && !relationship) return null;
  return { ...party, relationship };
}

function tradeOf(raw: unknown): DcTrade | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const trade: DcTrade = {
    vin: text(src.vin, 32),
    ymm: text(src.ymm, 120),
    mileage: finite(src.mileage),
    allowance: finite(src.allowance),
    payoff: finite(src.payoff),
    lienholder: text(src.lienholder, 160),
  };
  if (![trade.vin, trade.ymm, trade.mileage, trade.allowance, trade.payoff, trade.lienholder].some((v) => v != null && v !== '')) {
    return null;
  }
  return trade;
}

function rebateOf(raw: unknown): DcRebate | null {
  if (typeof raw === 'number' || typeof raw === 'string') {
    const amount = finite(raw);
    return amount == null ? null : { name: null, amount };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const amount = finite(src.amount);
  if (amount == null) return null;
  return { name: text(src.name, 120), amount };
}

function productOf(raw: unknown): DcProduct | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const name = text(src.name, 120);
  const price = finite(src.price);
  const cost = finite(src.cost);
  if (!name && price == null && cost == null) return null;
  return { name: name || 'Backend product', price, cost };
}

function asArray(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : [];
}

/** Accept a Phase A snapshot or a wrapper `{ snapshot }` / `{ dcHandoff: { snapshot } }`. */
export function extractSnapshot(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const src = raw as Record<string, unknown>;
  if (src.snapshot && typeof src.snapshot === 'object') return src.snapshot;
  const handoff = src.dcHandoff;
  if (handoff && typeof handoff === 'object' && (handoff as Record<string, unknown>).snapshot) {
    return (handoff as Record<string, unknown>).snapshot;
  }
  const deal = src.deal;
  if (deal && typeof deal === 'object') {
    const nested = (deal as Record<string, unknown>).dcHandoff;
    if (nested && typeof nested === 'object' && (nested as Record<string, unknown>).snapshot) {
      return (nested as Record<string, unknown>).snapshot;
    }
  }
  const data = src.data;
  if (data && typeof data === 'object') return extractSnapshot(data);
  return raw;
}

export function parseSnapshot(raw: unknown): DcHandoffSnapshot {
  const extracted = extractSnapshot(raw);
  if (!extracted || typeof extracted !== 'object' || Array.isArray(extracted)) {
    throw new SnapshotValidationError('Snapshot must be a JSON object.');
  }
  try {
    assertSnapshotSafe(extracted);
  } catch (err) {
    if (err instanceof SnapshotSafetyError) throw err;
    throw err;
  }
  const src = extracted as Record<string, unknown>;
  if (!src.buyer || typeof src.buyer !== 'object') {
    throw new SnapshotValidationError('Snapshot is missing buyer.');
  }
  const vehicleSrc = src.vehicle && typeof src.vehicle === 'object' ? (src.vehicle as Record<string, unknown>) : {};
  const feesSrc = src.fees && typeof src.fees === 'object' ? (src.fees as Record<string, unknown>) : {};
  const snapshot: DcHandoffSnapshot = {
    buyer: partyOf(src.buyer),
    coBuyer: coBuyerOf(src.coBuyer),
    salesperson: text(src.salesperson, 160),
    leadSource: text(src.leadSource, 160),
    vehicle: {
      stock: text(vehicleSrc.stock, 40),
      vin: text(vehicleSrc.vin, 32),
      year: finite(vehicleSrc.year),
      make: text(vehicleSrc.make, 80),
      model: text(vehicleSrc.model, 80),
      mileage: finite(vehicleSrc.mileage),
    },
    trades: asArray(src.trades).map(tradeOf).filter((row): row is DcTrade => !!row),
    sellingPrice: finite(src.sellingPrice),
    fees: { docFee: finite(feesSrc.docFee), otherFees: finite(feesSrc.otherFees) },
    cashDown: finite(src.cashDown),
    rebates: asArray(src.rebates).map(rebateOf).filter((row): row is DcRebate => !!row),
    lender: text(src.lender, 160),
    rate: finite(src.rate),
    term: finite(src.term),
    payment: finite(src.payment),
    amountFinanced: finite(src.amountFinanced),
    cashDeal: src.cashDeal === true,
    backendProducts: asArray(src.backendProducts).map(productOf).filter((row): row is DcProduct => !!row),
  };
  assertSnapshotSafe(snapshot);
  if (!snapshot.buyer.name) {
    throw new SnapshotValidationError('Snapshot is missing buyer name.');
  }
  return snapshot;
}

export function splitPersonName(name: string): { first: string; middle: string | null; last: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', middle: null, last: '' };
  if (parts.length === 1) return { first: parts[0], middle: null, last: '' };
  if (parts.length === 2) return { first: parts[0], middle: null, last: parts[1] };
  return { first: parts[0], middle: parts.slice(1, -1).join(' '), last: parts[parts.length - 1] };
}
