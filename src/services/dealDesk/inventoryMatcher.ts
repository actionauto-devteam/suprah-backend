/**
 * Shared inventory matcher for Deal Desk sold-vehicle reassignment and turn cars.
 *
 * Eligibility, ranking, LTV, DTI, and payment all come from analyzeDeal (the
 * Deal Builder). This file filters, scores, and sorts inventory. It does not
 * reimplement lender math.
 */
import { Types } from 'mongoose';
import Vehicle from '../../models/Vehicle.model';
import { orgIdVariants } from '../../utils/crmStaff';
import { analyzeDeal, type AnalysisResult, type LenderInput, type LenderMatch } from './analysis';
import { downToReachAmount, principalForPayment, vehicleClass } from './alternatives';
import { lenderDoesntQualify } from './autoAdvanceDecision';
import { round2 } from './calc';
import { isCashDeal } from './constants';
import { normalizeStockNumber } from './duplicateStock';
import { isPurchaseContract } from './flags';
import { backendTargetFromEnv, dollarBackendHeadroom } from './rankingV2';
export { backendTargetFromEnv as backendTargetDollars };

export const IN_STOCK_STATUSES = ['Ready for Sale', 'In Recon', 'In Transit'] as const;

export type SoldInventorySource = 'inventory' | 'dealerscloud';

export interface InventoryUnit {
  vehicleId: string | null;
  stockNumber: string | null;
  vin: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  bodyType: string | null;
  bodyStyle: string | null;
  vehicleType: string | null;
  color: string | null;
  miles: number | null;
  price: number | null;
  bookValue: number | null;
  photoUrl: string | null;
  status: string | null;
  isDeleted: boolean;
  isArchived: boolean;
  lastSeenInFeedAt: Date | string | null;
  cost: number | null;
  condition: 'new' | 'used' | 'cpo' | null;
}

export interface UnitFit {
  unit: InventoryUnit;
  analysis: AnalysisResult;
  match: LenderMatch;
  payment: number | null;
  paymentWithoutBackend: number | null;
  paymentWithBackend: number | null;
  rate: number | null;
  termMonths: number | null;
  down: number;
  downNeeded: number;
  ltv: number | null;
  backendRoom: number;
  backendRoomLimited: boolean;
  noBackendRoom: boolean;
  meetsPayment: boolean;
}

export function backendTier(room: number, target = backendTargetFromEnv()): 0 | 1 | 2 {
  if (!(room > 0)) return 2;
  if (room + 0.009 < target) return 1;
  return 0;
}

export function withBackendPackage(deal: any, target = backendTargetFromEnv()): any {
  const existing = Number(deal?.fourSquare?.backendProducts) || 0;
  return {
    ...deal,
    fourSquare: {
      ...(deal?.fourSquare || {}),
      backendProducts: Math.max(existing, target),
    },
  };
}

const num = (value: unknown): number | null => {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

export function normalizeVin(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-HJ-NPR-Z0-9]/g, '');
}

export function photoUrlOf(images: unknown): string | null {
  if (!Array.isArray(images)) return null;
  const first = images.find((item) => typeof item === 'string' && item.trim());
  return first ? String(first).trim() : null;
}

export function unitFromVehicle(row: any, bookValue?: number | null): InventoryUnit {
  const bodyStyle = row?.bodyStyle ? String(row.bodyStyle) : null;
  const vehicleType = row?.vehicleType ? String(row.vehicleType) : null;
  return {
    vehicleId: row?._id ? String(row._id) : row?.vehicleId ? String(row.vehicleId) : null,
    stockNumber: row?.stockNumber ? String(row.stockNumber).trim() : null,
    vin: row?.vin ? normalizeVin(row.vin) : null,
    year: num(row?.year),
    make: row?.make ? String(row.make) : null,
    model: row?.modelName ? String(row.modelName) : row?.model ? String(row.model) : null,
    trim: row?.trim ? String(row.trim) : null,
    bodyType: bodyStyle || vehicleType,
    bodyStyle,
    vehicleType,
    color: row?.exteriorColor ? String(row.exteriorColor) : row?.color ? String(row.color) : null,
    miles: num(row?.mileage ?? row?.miles),
    price: num(row?.price),
    bookValue: num(bookValue ?? row?.bookValue),
    photoUrl: photoUrlOf(row?.images) || (typeof row?.photoUrl === 'string' ? row.photoUrl : null),
    status: row?.status ? String(row.status) : null,
    isDeleted: row?.isDeleted === true,
    isArchived: row?.isArchived === true,
    lastSeenInFeedAt: row?.lastSeenInFeedAt || null,
    cost: num(row?.cost),
    condition: row?.isNewVehicle ? 'new' : row?.certified ? 'cpo' : row?.condition || 'used',
  };
}

export function isInStock(unit: Pick<InventoryUnit, 'status' | 'isDeleted' | 'isArchived'> | null | undefined): boolean {
  if (!unit || unit.isDeleted || unit.isArchived) return false;
  const status = String(unit.status || '');
  return (IN_STOCK_STATUSES as readonly string[]).includes(status);
}

/**
 * Sold/unavailable only when an inventory record exists.
 * Missing stock/VIN is not treated as sold (typos, dealer trades, never stocked).
 * DealersCloud removal counts only when the VIN was previously on a confirmed feed.
 */
export function inventorySoldSource(vehicle: {
  status?: string | null;
  isDeleted?: boolean | null;
  isArchived?: boolean | null;
  lastSeenInFeedAt?: Date | string | null;
} | null | undefined): SoldInventorySource | null {
  if (!vehicle) return null;
  if (vehicle.isArchived === true && vehicle.lastSeenInFeedAt) return 'dealerscloud';
  if (vehicle.isDeleted === true) return 'inventory';
  const status = String(vehicle.status || '').trim().toLowerCase();
  if (status === 'sold' || status === 'pending sold' || status === 'pending_sold' || status === 'pendingsold') return 'inventory';
  return null;
}

export function sameUnit(
  a: { stockNumber?: string | null; vin?: string | null; vehicleId?: string | null },
  b: { stockNumber?: string | null; vin?: string | null; vehicleId?: string | null },
): boolean {
  if (a.vehicleId && b.vehicleId && a.vehicleId === b.vehicleId) return true;
  const stockA = normalizeStockNumber(a.stockNumber);
  const stockB = normalizeStockNumber(b.stockNumber);
  if (stockA && stockB && stockA === stockB) return true;
  const vinA = normalizeVin(a.vin);
  const vinB = normalizeVin(b.vin);
  return !!(vinA && vinB && vinA === vinB);
}

export function bodyTypeOf(unit: { bodyType?: string | null; bodyStyle?: string | null; vehicleType?: string | null } | null | undefined): string {
  return vehicleClass({ bodyStyle: unit?.bodyType || unit?.bodyStyle, vehicleType: unit?.vehicleType });
}

export function priceWithinBand(price: number | null | undefined, anchor: number | null | undefined, bandPercent: number): boolean {
  if (price == null || !(price > 0) || anchor == null || !(anchor > 0)) return false;
  const band = Math.max(0, bandPercent) / 100;
  return price >= anchor * (1 - band) - 0.009 && price <= anchor * (1 + band) + 0.009;
}

export function similarUnits(
  units: InventoryUnit[],
  current: { stockNumber?: string | null; vin?: string | null; vehicleId?: string | null; bodyType?: string | null; price?: number | null },
  bandPercent: number,
): InventoryUnit[] {
  const want = bodyTypeOf(current);
  const price = num(current.price);
  return units.filter((unit) => {
    if (!isInStock(unit)) return false;
    if (sameUnit(unit, current)) return false;
    if (want && bodyTypeOf(unit) !== want) return false;
    if (!want) return false;
    return priceWithinBand(unit.price, price, bandPercent);
  });
}

export function inStockUnits(units: InventoryUnit[], exclude?: { stockNumber?: string | null; vin?: string | null; vehicleId?: string | null }): InventoryUnit[] {
  return units.filter((unit) => isInStock(unit) && !(exclude && sameUnit(unit, exclude)));
}

export function patchDealWithUnit(deal: any, unit: InventoryUnit, extras?: { salePrice?: number; downPayment?: number }): any {
  const price = extras?.salePrice ?? unit.price ?? deal?.fourSquare?.salePrice ?? deal?.vehicle?.price;
  return {
    ...deal,
    vehicle: {
      ...(deal?.vehicle || {}),
      vin: unit.vin || undefined,
      stockNumber: unit.stockNumber || undefined,
      year: unit.year ?? undefined,
      make: unit.make || undefined,
      model: unit.model || undefined,
      trim: unit.trim || undefined,
      mileage: unit.miles ?? undefined,
      price: price ?? undefined,
      bookValue: unit.bookValue ?? undefined,
      condition: unit.condition || deal?.vehicle?.condition,
      bodyStyle: unit.bodyStyle || unit.bodyType || undefined,
      vehicleType: unit.vehicleType || undefined,
    },
    fourSquare: {
      ...(deal?.fourSquare || {}),
      ...(price != null ? { salePrice: price } : {}),
      ...(extras?.downPayment != null ? { downPayment: extras.downPayment } : {}),
    },
  };
}

export function bestEligibleMatch(analysis: Pick<AnalysisResult, 'lenderMatches' | 'doesntQualify'> | null | undefined): LenderMatch | null {
  // analyzeDeal already applied ranking v2 when that flag is on. Keep that order.
  return (analysis?.lenderMatches || []).find((match) => match.fit !== 'fail' && !lenderDoesntQualify(match, analysis?.doesntQualify)) || null;
}

export function backendRoomOf(match: LenderMatch | null | undefined, analysis: Pick<AnalysisResult, 'amountFinanced' | 'bookValueUsed' | 'ltv'> | null | undefined, lender?: LenderInput | null): number {
  if (match && typeof match.backendHeadroom === 'number' && Number.isFinite(match.backendHeadroom)) {
    return round2(Math.max(0, match.backendHeadroom));
  }
  const book = num(analysis?.bookValueUsed);
  const amount = num(analysis?.amountFinanced);
  const maxLtv = num(match?.maxLtv) ?? num((lender as any)?.maxOtdLtv) ?? num((lender as any)?.maxLtv);
  const headroom = dollarBackendHeadroom(maxLtv, book, amount ?? NaN);
  return headroom == null ? 0 : round2(Math.max(0, headroom));
}

export function coSignerNeed(deal: any, analysis: AnalysisResult | null | undefined, match: LenderMatch | null | undefined): { required: boolean | null; reason: string | null } {
  if (deal?.coBuyer?.present) return { required: false, reason: null };
  const blob = [
    ...(analysis?.flags || []).map((flag) => `${flag.code} ${flag.message}`),
    ...(match?.reasons || []),
    ...((analysis?.lenderMatches || []).flatMap((row) => row.reasons || [])),
    match?.eligibility?.reasons?.join(' ') || '',
  ]
    .join(' ')
    .toLowerCase();
  if (/co-signer|cosigner|co signer/.test(blob)) return { required: true, reason: 'Lender or file notes require a co-signer' };
  if (/dti|pti|income/.test(blob) && match && match.fit === 'stretch') {
    return { required: true, reason: 'DTI, PTI, or income is tight on the best remaining lender' };
  }
  if (!analysis) return { required: null, reason: 'Deal Builder has not run' };
  if (!match) return { required: null, reason: 'No eligible lender to read a co-signer rule from' };
  return { required: false, reason: null };
}

export function stipsFromMatch(match: LenderMatch | null | undefined, lender?: LenderInput | null): string[] {
  const out: string[] = [];
  const push = (value: unknown) => {
    const text = String(value || '').trim();
    if (text && !out.includes(text)) out.push(text);
  };
  for (const note of match?.notes || []) push(note);
  for (const reason of match?.eligibility?.reasons || []) push(reason);
  for (const info of match?.eligibility?.info || []) push(info);
  const rule = (lender as any)?.eligibilityRule;
  if (rule?.requirement) push(rule.requirement);
  if (rule?.membershipRequirement) push(rule.membershipRequirement);
  if (Array.isArray((match as any)?.stips)) {
    for (const row of (match as any).stips) push(row?.label || row?.name || row);
  }
  return out;
}

function desiredPaymentOf(deal: any): number | null {
  const desired = num(deal?.fourSquare?.desiredPayment);
  return desired != null && desired > 0 ? desired : null;
}

function currentDownOf(deal: any): number {
  return Math.max(0, num(deal?.fourSquare?.downPayment) ?? 0);
}

function paymentOf(match: LenderMatch | null, analysis: AnalysisResult): number | null {
  return num(match?.payment) ?? num(analysis.estPayment);
}

function meetsTarget(payment: number | null, desired: number | null): boolean {
  if (desired == null) return payment != null && payment > 0;
  return payment != null && payment <= desired + 0.009;
}

/**
 * Run the Deal Builder on this unit. Optionally raise down until the
 * customer's payment target is met, using the same principal/down helpers
 * the alternatives builder already uses.
 */
export function evaluateUnitFit(
  deal: any,
  unit: InventoryUnit,
  lenders: LenderInput[],
  opts?: { now?: Date; requirePayment?: boolean; allowExtraDown?: boolean; analysisOptions?: Parameters<typeof analyzeDeal>[2] },
): UnitFit | null {
  if (isCashDeal(deal) || isPurchaseContract(deal)) {
    const patched = patchDealWithUnit(deal, unit);
    const analysis = analyzeDeal(patched, lenders, opts?.analysisOptions || { now: opts?.now });
    const payment = num(analysis.estPayment);
    return {
      unit,
      analysis,
      match: { name: isCashDeal(deal) ? 'Cash' : 'In-house', fit: 'good', score: 50, reasons: [] },
      payment,
      paymentWithoutBackend: payment,
      paymentWithBackend: payment,
      rate: num(analysis.estRate),
      termMonths: num(analysis.estTerm),
      down: currentDownOf(deal),
      downNeeded: currentDownOf(deal),
      ltv: num(analysis.ltv),
      backendRoom: 0,
      backendRoomLimited: false,
      noBackendRoom: false,
      meetsPayment: true,
    };
  }

  const desired = desiredPaymentOf(deal);
  const baseDown = currentDownOf(deal);
  const tryDown = (down: number): UnitFit | null => {
    const patched = patchDealWithUnit(deal, unit, { downPayment: down, salePrice: unit.price ?? undefined });
    const analysis = analyzeDeal(patched, lenders, opts?.analysisOptions || { now: opts?.now });
    const match = bestEligibleMatch(analysis);
    if (!match || match.fit === 'fail' || lenderDoesntQualify(match, analysis.doesntQualify)) return null;
    const payment = paymentOf(match, analysis);
    const lender = lenders.find((row) => (match.lenderId && String(row._id) === String(match.lenderId)) || row.name === match.name) || null;
    const room = backendRoomOf(match, analysis, lender);
    const backed = withBackendPackage(patchDealWithUnit(deal, unit, { downPayment: down, salePrice: unit.price ?? undefined }));
    const backedAnalysis = analyzeDeal(backed, lenders, opts?.analysisOptions || { now: opts?.now });
    const backedMatch = bestEligibleMatch(backedAnalysis);
    const paymentWithBackend = backedMatch ? paymentOf(backedMatch, backedAnalysis) : null;
    const withBackendFits =
      !!backedMatch &&
      backedMatch.fit !== 'fail' &&
      !lenderDoesntQualify(backedMatch, backedAnalysis.doesntQualify) &&
      meetsTarget(paymentWithBackend, desired);
    const tier = withBackendFits ? 0 : backendTier(room);
    return {
      unit,
      analysis,
      match,
      payment: paymentWithBackend ?? payment,
      paymentWithoutBackend: payment,
      paymentWithBackend: paymentWithBackend ?? payment,
      rate: num(match.rate) ?? num(analysis.estRate),
      termMonths: num(match.term) ?? num(analysis.estTerm),
      down,
      downNeeded: down,
      ltv: num(analysis.ltv),
      backendRoom: room,
      backendRoomLimited: tier === 1,
      noBackendRoom: tier === 2,
      meetsPayment: meetsTarget(payment, desired),
    };
  };

  const first = tryDown(baseDown);
  if (first && (opts?.requirePayment === false || first.meetsPayment || desired == null)) return first;
  if (!opts?.allowExtraDown) return opts?.requirePayment === false ? first : first?.meetsPayment ? first : null;

  if (desired != null && first?.payment != null && first.rate != null && first.termMonths != null) {
    const amount = num(first.analysis.amountFinanced) ?? 0;
    const targetPrincipal = principalForPayment(desired, first.rate, first.termMonths);
    const extra = downToReachAmount(baseDown, amount, targetPrincipal);
    if (extra > baseDown + 0.5) {
      const second = tryDown(extra);
      if (second && second.meetsPayment) return second;
    }
  }
  return first && first.meetsPayment ? first : null;
}

export function selectedUnitNeedsTurnCars(deal: any, analysis: AnalysisResult | null | undefined): boolean {
  if (isCashDeal(deal) || isPurchaseContract(deal)) return false;
  if (!analysis) return false;
  const eligible = (analysis.lenderMatches || []).filter((match) => match.fit !== 'fail' && !lenderDoesntQualify(match, analysis.doesntQualify));
  if (!eligible.length) return true;
  const desired = desiredPaymentOf(deal);
  if (desired == null) return false;
  const best = bestEligibleMatch(analysis);
  const payment = num(best?.payment) ?? num(analysis.estPayment);
  return payment == null || payment > desired + 0.009;
}

export function closenessScore(input: {
  unit: InventoryUnit;
  original: { bodyType?: string | null; price?: number | null };
  payment: number | null;
  desiredPayment: number | null;
}): number {
  const sameClass = bodyTypeOf(input.unit) && bodyTypeOf(input.original) && bodyTypeOf(input.unit) === bodyTypeOf(input.original) ? 0 : 1;
  const priceGap = input.original.price && input.unit.price ? Math.abs(input.unit.price - input.original.price) / input.original.price : 1;
  const payGap =
    input.desiredPayment && input.payment != null ? Math.abs(input.payment - input.desiredPayment) / input.desiredPayment : input.payment != null ? 0 : 1;
  return sameClass * 1000 + priceGap * 100 + payGap * 50;
}

export function backendSortRank(row: { noBackendRoom?: boolean; backendRoomLimited?: boolean; backendRoom?: number | null }): number {
  if (row.noBackendRoom) return 2;
  if (row.backendRoomLimited) return 1;
  return 0;
}

export function sortByClosenessThenRate<T extends { closeness: number; rate: number | null; backendRoom?: number | null; backendRoomLimited?: boolean; noBackendRoom?: boolean }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      backendSortRank(a) - backendSortRank(b) ||
      a.closeness - b.closeness ||
      (b.backendRoom ?? 0) - (a.backendRoom ?? 0) ||
      (a.rate ?? 99) - (b.rate ?? 99),
  );
}

export function sortTurnCarOptions<T extends { bodyType?: string | null; payment: number | null; rate: number | null; fitScore: number; backendRoom?: number | null; backendRoomLimited?: boolean; noBackendRoom?: boolean }>(
  rows: T[],
  originalBody: string,
  desiredPayment: number | null,
  sort: 'fit' | 'payment' | 'down' | 'rate' = 'fit',
): T[] {
  const copy = [...rows];
  const tier = (row: T) => backendSortRank(row);
  if (sort === 'payment') return copy.sort((a, b) => tier(a) - tier(b) || (a.payment ?? 1e12) - (b.payment ?? 1e12) || (b.backendRoom ?? 0) - (a.backendRoom ?? 0) || (a.rate ?? 99) - (b.rate ?? 99));
  if (sort === 'rate') return copy.sort((a, b) => tier(a) - tier(b) || (a.rate ?? 99) - (b.rate ?? 99) || (b.backendRoom ?? 0) - (a.backendRoom ?? 0) || (a.payment ?? 1e12) - (b.payment ?? 1e12));
  if (sort === 'down') {
    return copy.sort((a: any, b: any) => tier(a) - tier(b) || (a.downNeeded ?? 1e12) - (b.downNeeded ?? 1e12) || (b.backendRoom ?? 0) - (a.backendRoom ?? 0) || (a.payment ?? 1e12) - (b.payment ?? 1e12));
  }
  return copy.sort((a, b) => {
    if (tier(a) !== tier(b)) return tier(a) - tier(b);
    const aClass = originalBody && String(a.bodyType || '').trim().toLowerCase() === originalBody ? 0 : 1;
    const bClass = originalBody && String(b.bodyType || '').trim().toLowerCase() === originalBody ? 0 : 1;
    if (aClass !== bClass) return aClass - bClass;
    const aPay = desiredPayment != null && a.payment != null ? Math.abs(a.payment - desiredPayment) : a.payment ?? 1e12;
    const bPay = desiredPayment != null && b.payment != null ? Math.abs(b.payment - desiredPayment) : b.payment ?? 1e12;
    return aPay - bPay || (b.backendRoom ?? 0) - (a.backendRoom ?? 0) || (a.rate ?? 99) - (b.rate ?? 99) || b.fitScore - a.fitScore;
  });
}

export function fitScoreOf(fit: UnitFit, original: { bodyType?: string | null; price?: number | null }, desiredPayment: number | null): number {
  const closeness = closenessScore({ unit: fit.unit, original, payment: fit.payment, desiredPayment });
  const lender = fit.match.fit === 'strong' ? 20 : fit.match.fit === 'good' ? 12 : 6;
  return Math.max(1, Math.round(100 - Math.min(80, closeness / 15) + lender));
}

const VEHICLE_SELECT =
  'vin year make modelName trim stockNumber vehicleType bodyStyle exteriorColor price mileage images status isDeleted isArchived lastSeenInFeedAt cost certified isNewVehicle';

export async function loadOrgInventory(organizationId: unknown): Promise<InventoryUnit[]> {
  const orgId = String(organizationId || '');
  if (!orgId) return [];
  const rows: any[] = await Vehicle.find({
    organizationId: { $in: orgIdVariants(orgId) },
    isDeleted: { $ne: true },
  })
    .select(VEHICLE_SELECT)
    .lean();
  return rows.map((row) => unitFromVehicle(row));
}

export async function findInventoryUnit(
  organizationId: unknown,
  lookup: { vehicleId?: unknown; stockNumber?: unknown; vin?: unknown },
): Promise<InventoryUnit | null> {
  const orgId = String(organizationId || '');
  if (!orgId) return null;
  const or: Record<string, unknown>[] = [];
  if (lookup.vehicleId && Types.ObjectId.isValid(String(lookup.vehicleId))) or.push({ _id: lookup.vehicleId });
  const stock = normalizeStockNumber(lookup.stockNumber);
  if (stock) or.push({ stockNumber: new RegExp(`^${stock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
  const vin = normalizeVin(lookup.vin);
  if (vin) or.push({ vin });
  if (!or.length) return null;
  const row: any = await Vehicle.findOne({
    organizationId: { $in: orgIdVariants(orgId) },
    $or: or,
  })
    .select(VEHICLE_SELECT)
    .lean();
  return row ? unitFromVehicle(row) : null;
}

export async function findInventoryByKeys(organizationId: unknown, keys: { stockNumbers: string[]; vins: string[] }): Promise<InventoryUnit[]> {
  const orgId = String(organizationId || '');
  if (!orgId) return [];
  const or: Record<string, unknown>[] = [];
  if (keys.stockNumbers.length) {
    or.push({
      stockNumber: {
        $in: keys.stockNumbers.map((stock) => new RegExp(`^${stock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')),
      },
    });
  }
  if (keys.vins.length) or.push({ vin: { $in: keys.vins } });
  if (!or.length) return [];
  const rows: any[] = await Vehicle.find({
    organizationId: { $in: orgIdVariants(orgId) },
    $or: or,
  })
    .select(VEHICLE_SELECT)
    .lean();
  return rows.map((row) => unitFromVehicle(row));
}
