/**
 * Turn cars: every in-stock unit the customer can still get approved on
 * when the selected vehicle does not fit. Eligibility is analyzeDeal.
 *
 * On unless DEAL_DESK_TURN_CARS is false, 0, off, or no.
 */
import { DealDeskLender } from '../../models/DealDeskSupport.model';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Notification from '../../models/Notification.model';
import CrmPushService from '../crmPush.service';
import { ApiError } from '../../utils/ApiError';
import { emitToCrmUser, emitToUser } from '../../utils/socketEmitter';
import logger from '../../utils/logger';
import { analyzeDeal, type LenderInput } from './analysis';
import { attachStoredEligibilityRules } from './lenderRuleLookup';
import { turnCarsEnabled } from './flags';
import {
  bodyTypeOf,
  coSignerNeed,
  evaluateUnitFit,
  findInventoryUnit,
  fitScoreOf,
  inStockUnits,
  loadOrgInventory,
  selectedUnitNeedsTurnCars,
  sortTurnCarOptions,
  stipsFromMatch,
  type InventoryUnit,
} from './inventoryMatcher';
import { logEvent, postSystemMessage } from './queue';
import { emitDealChanged } from './realtime';
import { isInStock } from './inventoryMatcher';
import type { Actor } from './access';

export interface TurnCarOption {
  vehicleId: string | null;
  stockNumber: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  bodyType: string | null;
  color: string | null;
  miles: number | null;
  price: number | null;
  bookValue: number | null;
  photoUrl: string | null;
  bestLender: { id: string | null; name: string } | null;
  rate: number | null;
  termMonths: number | null;
  payment: number | null;
  paymentWithBackend: number | null;
  paymentWithoutBackend: number | null;
  downNeeded: number | null;
  coSignerRequired: boolean | null;
  coSignerReason: string | null;
  stips: string[];
  ltv: number | null;
  backendRoom: number | null;
  backendRoomLimited: boolean;
  noBackendRoom: boolean;
  fitScore: number;
}

export interface TurnCarsCache {
  fingerprint: string;
  generatedAt: Date | string;
  options: TurnCarOption[];
  facets: { bodyType: string[] };
}

const memory = new Map<string, TurnCarsCache>();

export function turnCarsFingerprint(deal: any, inventoryStamp = ''): string {
  const v = deal?.vehicle || {};
  const fs = deal?.fourSquare || {};
  const ca = deal?.creditApp || {};
  const co = deal?.coBuyer || {};
  const trade = deal?.tradeIn || {};
  const trades = Array.isArray(deal?.trades) ? deal.trades : [];
  return [
    v.stockNumber,
    v.vin,
    v.price,
    v.bookValue,
    v.mileage,
    v.year,
    fs.salePrice,
    fs.downPayment,
    fs.desiredPayment,
    fs.desiredTerm,
    fs.backendProducts,
    fs.taxRate,
    fs.docFee,
    fs.otherFees,
    ca.creditScore,
    ca.grossMonthlyIncome,
    ca.otherMonthlyIncome,
    ca.monthlyDebt,
    ca.housingPayment,
    ca.employmentMonths,
    co.present ? 1 : 0,
    co.grossMonthlyIncome,
    co.otherMonthlyIncome,
    co.creditScore,
    trade.present ? 1 : 0,
    trade.allowance,
    trade.acv,
    trade.payoff,
    trades.map((row: any) => `${row.allowance || ''}:${row.payoff || ''}:${row.acv || ''}`).join(','),
    inventoryStamp,
  ].join('|');
}

export function lowestTurnCarPayment(options: { payment?: number | null; paymentWithBackend?: number | null }[]): number | null {
  return options.reduce<number | null>((min, row) => {
    const pay = row.paymentWithBackend ?? row.payment;
    return pay != null && (min == null || pay < min) ? pay : min;
  }, null);
}

export function turnCarsDiffSummary(beforeCount: number, afterCount: number, afterLowest: number | null): string {
  const pay = afterLowest != null && Number.isFinite(afterLowest) ? Math.round(afterLowest) : 0;
  return `Now qualifies on ${afterCount} cars (was ${beforeCount}), from $${pay}/mo`;
}

export function turnCarsUpdatedNotice(firstName: string | null | undefined, count: number, lowestPayment: number | null): string {
  const name = String(firstName || '').trim() || 'Customer';
  const pay = lowestPayment != null && Number.isFinite(lowestPayment) ? Math.round(lowestPayment) : 0;
  return `${name} now qualifies on ${count} cars, from $${pay}/mo`;
}

export function turnCarsListChanged(
  before: { count: number; lowestPayment: number | null },
  after: { count: number; lowestPayment: number | null },
): boolean {
  if (before.count !== after.count) return true;
  const a = before.lowestPayment;
  const b = after.lowestPayment;
  if (a == null && b == null) return false;
  if (a == null || b == null) return true;
  return Math.round(a) !== Math.round(b);
}

export function invalidateTurnCarsCache(dealId?: unknown) {
  if (!dealId) {
    memory.clear();
    return;
  }
  memory.delete(String(dealId));
}

async function loadLenders(organizationId: unknown): Promise<LenderInput[]> {
  return attachStoredEligibilityRules(
    organizationId,
    await DealDeskLender.find({ organizationId, active: true }).lean(),
  ) as any;
}

function originalOf(deal: any, current: InventoryUnit | null) {
  return {
    bodyType: current?.bodyType || deal?.vehicle?.bodyStyle || deal?.vehicle?.vehicleType || null,
    price: Number(deal?.fourSquare?.salePrice || deal?.vehicle?.price || current?.price || 0) || null,
  };
}

export function buildTurnCarOptions(deal: any, inventory: InventoryUnit[], lenders: LenderInput[], current: InventoryUnit | null, now = new Date()): TurnCarOption[] {
  const original = originalOf(deal, current);
  const desired = Number(deal?.fourSquare?.desiredPayment) || null;
  const units = inStockUnits(inventory, {
    stockNumber: deal?.vehicle?.stockNumber,
    vin: deal?.vehicle?.vin,
    vehicleId: current?.vehicleId,
  });
  const options: TurnCarOption[] = [];
  for (const unit of units) {
    const withBook = {
      ...unit,
      bookValue: unit.bookValue ?? null,
    };
    const fit = evaluateUnitFit(deal, withBook, lenders, { now, requirePayment: true, allowExtraDown: true });
    if (!fit) continue;
    const co = coSignerNeed(deal, fit.analysis, fit.match);
    const lender = lenders.find((row) => (fit.match.lenderId && String(row._id) === String(fit.match.lenderId)) || row.name === fit.match.name);
    options.push({
      vehicleId: unit.vehicleId,
      stockNumber: unit.stockNumber,
      year: unit.year,
      make: unit.make,
      model: unit.model,
      trim: unit.trim,
      bodyType: unit.bodyType,
      color: unit.color,
      miles: unit.miles,
      price: unit.price,
      bookValue: withBook.bookValue,
      photoUrl: unit.photoUrl,
      bestLender: { id: fit.match.lenderId ? String(fit.match.lenderId) : null, name: fit.match.name },
      rate: fit.rate,
      termMonths: fit.termMonths,
      payment: fit.paymentWithBackend ?? fit.payment,
      paymentWithBackend: fit.paymentWithBackend ?? fit.payment,
      paymentWithoutBackend: fit.paymentWithoutBackend ?? fit.payment,
      downNeeded: fit.downNeeded,
      coSignerRequired: co.required,
      coSignerReason: co.reason,
      stips: stipsFromMatch(fit.match, lender),
      ltv: fit.ltv,
      backendRoom: fit.backendRoom,
      backendRoomLimited: !!fit.backendRoomLimited,
      noBackendRoom: !!fit.noBackendRoom,
      fitScore: fitScoreOf(fit, original, desired),
    });
  }
  return sortTurnCarOptions(options, bodyTypeOf({ bodyType: original.bodyType }), desired, 'fit');
}

export function filterTurnCarOptions(
  options: TurnCarOption[],
  query: { maxPayment?: unknown; maxDown?: unknown; noCoSigner?: unknown; bodyType?: unknown },
): TurnCarOption[] {
  const maxPayment = query.maxPayment != null && query.maxPayment !== '' ? Number(query.maxPayment) : null;
  const maxDown = query.maxDown != null && query.maxDown !== '' ? Number(query.maxDown) : null;
  const noCo = String(query.noCoSigner || '').toLowerCase() === 'true' || query.noCoSigner === true;
  const body = String(query.bodyType || '')
    .trim()
    .toLowerCase();
  return options.filter((option) => {
    if (maxPayment != null && Number.isFinite(maxPayment) && (option.payment == null || option.payment > maxPayment)) return false;
    if (maxDown != null && Number.isFinite(maxDown) && (option.downNeeded == null || option.downNeeded > maxDown)) return false;
    if (noCo && option.coSignerRequired === true) return false;
    if (body && String(option.bodyType || '').trim().toLowerCase() !== body) return false;
    return true;
  });
}

export function paginateTurnCars<T>(rows: T[], pageRaw: unknown, limitRaw: unknown) {
  const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
  const page = Math.max(Number(pageRaw) || 1, 1);
  const start = (page - 1) * limit;
  return { page, limit, total: rows.length, options: rows.slice(start, start + limit) };
}

export function turnCarsNotice(firstName: string | null | undefined, count: number, lowestPayment: number | null): string {
  const name = String(firstName || '').trim() || 'Customer';
  const pay = lowestPayment != null && Number.isFinite(lowestPayment) ? Math.round(lowestPayment) : 0;
  return `${name} qualifies on ${count} cars, from $${pay}/mo`;
}

async function notifyTurnCars(deal: any, options: TurnCarOption[]) {
  if (!options.length) return;
  if (deal?.turnCar?.notifiedAt && deal?.turnCar?.notifyKey === String(options.length)) return;
  const lowest = lowestTurnCarPayment(options);
  const message = turnCarsNotice(deal?.customer?.firstName, options.length, lowest);
  const route = `/crm/deal-desk/${deal._id}?tab=turn-cars`;
  await postSystemMessage(deal, `${message}. Open ${route}`);
  const recipients = [...new Set([deal.salesperson?.id, deal.financeManager?.id].filter(Boolean).map((id) => String(id)))];
  const frontend = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const url = frontend ? `${frontend}${route}` : route;
  await Promise.allSettled(
    recipients.map(async (userId) => {
      try {
        const notification = await Notification.create({
          userId,
          organizationId: String(deal.organizationId),
          type: 'deal_desk_turn_cars',
          category: 'crm',
          title: message,
          message,
          metadata: { dealId: String(deal._id), route },
        });
        try { emitToCrmUser(userId, 'crm:notification:new', notification); } catch { /* optional */ }
        try { emitToUser(userId, 'notification:new', notification); } catch { /* optional */ }
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] turn-car notification failed');
      }
      try {
        await CrmPushService.sendToUsers([userId], {
          title: message,
          body: message,
          tag: `deal-turn-cars:${deal._id}`,
          data: { url, dealId: String(deal._id) },
        });
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] turn-car push failed');
      }
    }),
  );
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    { $set: { 'turnCar.notifiedAt': new Date(), 'turnCar.notifyKey': String(options.length), 'turnCar.offeredAt': deal?.turnCar?.offeredAt || new Date(), 'turnCar.optionsCount': options.length } },
  );
}

async function notifyTurnCarsUpdated(deal: any, options: TurnCarOption[]) {
  const lowest = lowestTurnCarPayment(options);
  const message = turnCarsUpdatedNotice(deal?.customer?.firstName, options.length, lowest);
  const route = `/crm/deal-desk/${deal._id}?tab=turn-cars`;
  await postSystemMessage(deal, `${message}. Open ${route}`);
  const recipients = [...new Set([deal.salesperson?.id, deal.financeManager?.id].filter(Boolean).map((id) => String(id)))];
  const frontend = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const url = frontend ? `${frontend}${route}` : route;
  await Promise.allSettled(
    recipients.map(async (userId) => {
      try {
        const notification = await Notification.create({
          userId,
          organizationId: String(deal.organizationId),
          type: 'deal_desk_turn_cars',
          category: 'crm',
          title: message,
          message,
          metadata: { dealId: String(deal._id), route },
        });
        try { emitToCrmUser(userId, 'crm:notification:new', notification); } catch { /* optional */ }
        try { emitToUser(userId, 'notification:new', notification); } catch { /* optional */ }
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] turn-car update notification failed');
      }
      try {
        await CrmPushService.sendToUsers([userId], {
          title: message,
          body: message,
          tag: `deal-turn-cars-updated:${deal._id}:${options.length}:${lowest ?? ''}`,
          data: { url, dealId: String(deal._id) },
        });
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] turn-car update push failed');
      }
    }),
  );
}

export async function computeTurnCars(deal: any, opts?: { notify?: boolean; force?: boolean; persist?: boolean }): Promise<TurnCarsCache | null> {
  if (!turnCarsEnabled()) return null;
  const persist = opts?.persist !== false;
  const lenders = await loadLenders(deal.organizationId);
  const analysis = analyzeDeal(deal, lenders, { now: new Date() });
  if (!opts?.force && !selectedUnitNeedsTurnCars(deal, analysis as any)) {
    if (persist) invalidateTurnCarsCache(deal._id);
    return { fingerprint: '', generatedAt: new Date(), options: [], facets: { bodyType: [] } };
  }
  const inventory = await loadOrgInventory(deal.organizationId);
  const current = await findInventoryUnit(deal.organizationId, { stockNumber: deal?.vehicle?.stockNumber, vin: deal?.vehicle?.vin });
  const stamp = inventory.map((unit) => `${unit.vehicleId}:${unit.price}:${unit.status}`).join(',');
  const fingerprint = turnCarsFingerprint(deal, stamp);
  if (persist) {
    const cached = memory.get(String(deal._id));
    if (!opts?.force && cached && cached.fingerprint === fingerprint) return cached;
    if (!opts?.force && deal?.turnCarsCache?.fingerprint === fingerprint && Array.isArray(deal.turnCarsCache.options)) {
      const stored: TurnCarsCache = {
        fingerprint,
        generatedAt: deal.turnCarsCache.generatedAt,
        options: deal.turnCarsCache.options,
        facets: deal.turnCarsCache.facets || { bodyType: [] },
      };
      memory.set(String(deal._id), stored);
      return stored;
    }
  }

  const before = {
    count: Number(deal?.turnCar?.optionsCount) || (deal?.turnCarsCache?.options || []).length || 0,
    lowestPayment: deal?.turnCar?.lowestPayment ?? lowestTurnCarPayment(deal?.turnCarsCache?.options || []),
  };
  const options = buildTurnCarOptions(deal, inventory, lenders, current);
  const facets = { bodyType: [...new Set(options.map((row) => row.bodyType).filter(Boolean) as string[])].sort() };
  const cache: TurnCarsCache = { fingerprint, generatedAt: new Date(), options, facets };
  if (!persist) return cache;

  memory.set(String(deal._id), cache);
  const lowest = lowestTurnCarPayment(options);
  const changed = turnCarsListChanged(before, { count: options.length, lowestPayment: lowest });
  const nextVersion = (Number(deal?.turnCarsLink?.version) || 0) + (changed && deal?.turnCarsLink?.createdAt ? 1 : 0);
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $set: {
        turnCarsCache: cache,
        'turnCar.optionsCount': options.length,
        'turnCar.lowestPayment': lowest,
        'turnCar.offeredAt': deal?.turnCar?.offeredAt || (options.length ? new Date() : deal?.turnCar?.offeredAt),
        'turnCar.originalVehicle': deal?.turnCar?.originalVehicle || {
          stockNumber: deal?.vehicle?.stockNumber || null,
          vin: deal?.vehicle?.vin || null,
          year: deal?.vehicle?.year ?? null,
          make: deal?.vehicle?.make || null,
          model: deal?.vehicle?.model || null,
          trim: deal?.vehicle?.trim || null,
          price: deal?.vehicle?.price ?? deal?.fourSquare?.salePrice ?? null,
        },
        ...(deal?.turnCarsLink?.createdAt && changed
          ? { 'turnCarsLink.version': nextVersion || 1, 'turnCarsLink.updatedAt': new Date() }
          : {}),
      },
    },
  );
  if (opts?.notify !== false && options.length && !deal?.turnCar?.notifiedAt) {
    const fresh = (await DealDeskDeal.findById(deal._id).lean()) || deal;
    await notifyTurnCars(fresh, options);
  } else if (opts?.notify !== false && deal?.turnCar?.notifiedAt && changed) {
    const fresh = (await DealDeskDeal.findById(deal._id).lean()) || deal;
    await notifyTurnCarsUpdated(fresh, options);
  }
  return cache;
}

export async function getTurnCars(deal: any, query: Record<string, unknown> = {}) {
  if (!turnCarsEnabled()) return { enabled: false as const, options: [], total: 0, page: 1, limit: 50, facets: { bodyType: [] } };
  const cache = (await computeTurnCars(deal, { notify: true })) || { fingerprint: '', generatedAt: new Date(), options: [], facets: { bodyType: [] } };
  const sortRaw = String(query.sort || 'fit');
  const sort = (['payment', 'down', 'rate', 'fit'] as const).includes(sortRaw as any) ? (sortRaw as 'payment' | 'down' | 'rate' | 'fit') : 'fit';
  const desired = Number(deal?.fourSquare?.desiredPayment) || null;
  const originalBody = bodyTypeOf({ bodyType: deal?.vehicle?.bodyStyle || deal?.vehicle?.vehicleType || null });
  const filtered = filterTurnCarOptions(cache.options, query);
  const sorted = sortTurnCarOptions(filtered, originalBody, desired, sort);
  const page = paginateTurnCars(sorted, query.page, query.limit);
  return {
    enabled: true as const,
    generatedAt: cache.generatedAt,
    facets: cache.facets,
    ...page,
    top: sorted.slice(0, 3),
  };
}

export async function selectTurnCar(deal: any, actor: Actor, vehicleId: unknown, source: 'staff' | 'customer_pick' = 'staff') {
  if (!turnCarsEnabled()) throw new ApiError(409, 'Turn cars are turned off.');
  const unit = await findInventoryUnit(deal.organizationId, { vehicleId });
  if (!unit) throw new ApiError(404, 'That vehicle is not in inventory.');
  if (!isInStock(unit)) throw new ApiError(409, `Stock ${unit.stockNumber || unit.vin} is sold or unavailable.`);

  const cache = await computeTurnCars(deal, { notify: false, force: true });
  const optionsCount = cache?.options.length || deal?.turnCar?.optionsCount || 0;
  const originalVehicle = deal?.turnCar?.originalVehicle || {
    stockNumber: deal?.vehicle?.stockNumber || null,
    vin: deal?.vehicle?.vin || null,
    year: deal?.vehicle?.year ?? null,
    make: deal?.vehicle?.make || null,
    model: deal?.vehicle?.model || null,
    trim: deal?.vehicle?.trim || null,
    price: deal?.vehicle?.price ?? deal?.fourSquare?.salePrice ?? null,
  };

  deal.set('vehicle.vin', unit.vin || undefined);
  deal.set('vehicle.stockNumber', unit.stockNumber || undefined);
  deal.set('vehicle.year', unit.year ?? undefined);
  deal.set('vehicle.make', unit.make || undefined);
  deal.set('vehicle.model', unit.model || undefined);
  deal.set('vehicle.trim', unit.trim || undefined);
  deal.set('vehicle.mileage', unit.miles ?? undefined);
  deal.set('vehicle.price', unit.price ?? undefined);
  if (unit.price != null) deal.set('fourSquare.salePrice', unit.price);
  if (unit.condition) deal.set('vehicle.condition', unit.condition);
  if (deal.vehicleSold?.at) deal.set('vehicleSold.resolvedAt', new Date());
  deal.set('turnCar', {
    ...(typeof deal.turnCar?.toObject === 'function' ? deal.turnCar.toObject() : deal.turnCar || {}),
    originalVehicle,
    chosenVehicleId: unit.vehicleId,
    optionsCount,
    chosenAt: new Date(),
    chosenBy: { id: actor.id, name: actor.name },
    source,
    sold: deal?.turnCar?.sold ?? null,
  });
  deal.lastActivityAt = new Date();
  await deal.save();
  invalidateTurnCarsCache(deal._id);

  let fresh: any = deal;
  try {
    const { recomputeNumbers } = await import('./pipeline');
    const liveStage = deal.stage === 'follow_up' ? deal.followUpFromStatus : deal.stage;
    if (deal.analysis?.computedAt || ['picked_up', 'structured', 'ready_for_fi', 'working', 'in_fi'].includes(liveStage)) {
      fresh = (await recomputeNumbers(String(deal._id))) || deal;
    }
  } catch (err) {
    logger.warn({ err, dealId: String(deal._id) }, '[deal-desk] recompute after turn-car select failed');
  }

  await logEvent(fresh, actor, 'turn_car_selected', { vehicleId: unit.vehicleId, stockNumber: unit.stockNumber, source, optionsCount });
  await postSystemMessage(
    fresh,
    `${actor.name} switched the deal to stock ${unit.stockNumber || unit.vin} (${[unit.year, unit.make, unit.model].filter(Boolean).join(' ')})${source === 'customer_pick' ? ' after the customer picked it' : ''}.`,
  );
  emitDealChanged(fresh, 'turn_car_selected');
  return fresh;
}

export async function recordTurnCarOutcome(deal: any, sold: boolean) {
  if (!deal?.turnCar?.chosenVehicleId && !deal?.turnCar?.optionsCount) return;
  await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { 'turnCar.sold': sold } });
}

export async function turnCarMetrics(organizationId: unknown) {
  const rows: any[] = await DealDeskDeal.find({
    organizationId,
    'duplicateOf.at': null,
    $or: [{ 'turnCar.optionsCount': { $gt: 0 } }, { 'turnCar.chosenVehicleId': { $type: 'string' } }, { 'turnCarsLink.tokenHash': { $type: 'string' } }],
  })
    .select('turnCar turnCarsLink customerPick selectedLender stage dead')
    .lean();

  let offered = 0;
  let chosen = 0;
  let sold = 0;
  let linkViews = 0;
  let picks = 0;
  let linksCreated = 0;
  const byMethod = { text: 0, copy: 0, in_person: 0, unshared: 0 };
  const byLender = new Map<string, { lenderId: string | null; lenderName: string | null; offered: number; chosen: number; sold: number }>();

  for (const deal of rows) {
    if ((deal.turnCar?.optionsCount || 0) > 0 || deal.turnCar?.offeredAt) offered += 1;
    if (deal.turnCar?.chosenVehicleId) chosen += 1;
    if (deal.turnCar?.sold === true) sold += 1;
    if (deal.turnCarsLink?.createdAt || deal.turnCarsLink?.tokenHash) {
      linksCreated += 1;
      const method = deal.turnCarsLink?.shareMethod;
      if (method === 'text' || method === 'copy' || method === 'in_person') byMethod[method as 'text' | 'copy' | 'in_person'] += 1;
      else byMethod.unshared += 1;
    }
    linkViews += Number(deal.turnCarsLink?.views) || 0;
    if (deal.customerPick?.vehicleId) picks += 1;
    const lenderId = deal.selectedLender?.lenderId ? String(deal.selectedLender.lenderId) : deal.turnCar?.bestLenderId || null;
    const lenderName = deal.selectedLender?.name || deal.turnCar?.bestLenderName || null;
    const key = lenderId || lenderName || 'none';
    const bucket = byLender.get(key) || { lenderId, lenderName, offered: 0, chosen: 0, sold: 0 };
    if ((deal.turnCar?.optionsCount || 0) > 0 || deal.turnCar?.offeredAt) bucket.offered += 1;
    if (deal.turnCar?.chosenVehicleId) bucket.chosen += 1;
    if (deal.turnCar?.sold === true) bucket.sold += 1;
    byLender.set(key, bucket);
  }

  return {
    offered,
    chosen,
    sold,
    rate: offered ? Math.round((sold / offered) * 1000) / 10 : 0,
    byLender: [...byLender.values()].map((row) => ({
      ...row,
      rate: row.offered ? Math.round((row.sold / row.offered) * 1000) / 10 : 0,
    })),
    customerLink: {
      created: linksCreated,
      views: linkViews,
      picks,
      soldAfterPick: rows.filter((deal) => deal.customerPick?.vehicleId && deal.turnCar?.sold === true).length,
      byMethod,
    },
  };
}

export async function maybeComputeTurnCarsAfterBuilder(deal: any) {
  if (!turnCarsEnabled()) return;
  try {
    await computeTurnCars(deal, { notify: true });
  } catch (err) {
    logger.warn({ err, dealId: String(deal?._id) }, '[deal-desk] turn cars after builder failed');
  }
}

export interface TurnCarRecalcInput {
  downPayment?: number;
  targetPayment?: number;
  tradeIn?: Record<string, unknown>;
  coSigner?: true | Record<string, unknown>;
}

function plainDeal(deal: any) {
  return typeof deal?.toObject === 'function' ? deal.toObject() : { ...deal, vehicle: { ...(deal.vehicle || {}) }, fourSquare: { ...(deal.fourSquare || {}) }, creditApp: { ...(deal.creditApp || {}) }, coBuyer: { ...(deal.coBuyer || {}) }, tradeIn: { ...(deal.tradeIn || {}) } };
}

export function applyTurnCarRecalcInputs(deal: any, input: TurnCarRecalcInput): { next: any; changes: string[] } {
  const next = plainDeal(deal);
  const changes: string[] = [];
  if (input.downPayment != null && Number.isFinite(Number(input.downPayment))) {
    const before = next.fourSquare?.downPayment;
    next.fourSquare = { ...(next.fourSquare || {}), downPayment: Number(input.downPayment) };
    changes.push(`down payment ${before ?? 'none'} → ${input.downPayment}`);
  }
  if (input.targetPayment != null && Number.isFinite(Number(input.targetPayment))) {
    const before = next.fourSquare?.desiredPayment;
    next.fourSquare = { ...(next.fourSquare || {}), desiredPayment: Number(input.targetPayment) };
    changes.push(`payment target ${before ?? 'none'} → ${input.targetPayment}`);
  }
  if (input.tradeIn && typeof input.tradeIn === 'object') {
    next.tradeIn = { ...(next.tradeIn || {}), ...input.tradeIn, present: input.tradeIn.present !== false };
    changes.push('trade-in');
  }
  if (input.coSigner === true) {
    next.coBuyer = { ...(next.coBuyer || {}), present: true };
    changes.push('co-signer added');
  } else if (input.coSigner && typeof input.coSigner === 'object') {
    const src = input.coSigner;
    const income = src.income ?? src.grossMonthlyIncome;
    next.coBuyer = {
      ...(next.coBuyer || {}),
      present: true,
      ...(src.firstName != null ? { firstName: src.firstName } : {}),
      ...(src.lastName != null ? { lastName: src.lastName } : {}),
      ...(income != null ? { grossMonthlyIncome: Number(income) } : {}),
      ...(src.otherMonthlyIncome != null ? { otherMonthlyIncome: Number(src.otherMonthlyIncome) } : {}),
      ...(src.creditScore != null ? { creditScore: Number(src.creditScore) } : {}),
      ...(src.employer != null ? { employer: src.employer } : {}),
      ...(src.employmentMonths != null ? { employmentMonths: Number(src.employmentMonths) } : {}),
    };
    changes.push('co-signer');
  }
  return { next, changes };
}

export async function recalculateTurnCars(deal: any, actor: Actor, input: TurnCarRecalcInput, preview = false) {
  if (!turnCarsEnabled()) throw new ApiError(409, 'Turn cars are turned off.');
  const beforeCache = await computeTurnCars(deal, { notify: false });
  const beforeCount = beforeCache?.options.length || 0;
  const beforeLowest = lowestTurnCarPayment(beforeCache?.options || []);
  const { next, changes } = applyTurnCarRecalcInputs(deal, input);
  if (!changes.length) throw new ApiError(400, 'Send a down payment, co-signer, payment target, or trade change.');

  if (preview) {
    const cache = await computeTurnCars(next, { notify: false, force: true, persist: false });
    const options = cache?.options || [];
    return {
      preview: true,
      persisted: false,
      options,
      total: options.length,
      diff: {
        beforeCount,
        afterCount: options.length,
        newlyQualified: Math.max(0, options.length - beforeCount),
        lowestPaymentBefore: beforeLowest,
        lowestPaymentAfter: lowestTurnCarPayment(options),
        summary: turnCarsDiffSummary(beforeCount, options.length, lowestTurnCarPayment(options)),
      },
    };
  }

  if (input.downPayment != null) deal.set('fourSquare.downPayment', Number(input.downPayment));
  if (input.targetPayment != null) deal.set('fourSquare.desiredPayment', Number(input.targetPayment));
  if (input.tradeIn) {
    for (const [key, value] of Object.entries(next.tradeIn || {})) deal.set(`tradeIn.${key}`, value);
  }
  if (input.coSigner) {
    for (const [key, value] of Object.entries(next.coBuyer || {})) deal.set(`coBuyer.${key}`, value);
  }
  deal.lastActivityAt = new Date();
  await deal.save();
  invalidateTurnCarsCache(deal._id);

  let fresh: any = deal;
  try {
    const { recomputeNumbers } = await import('./pipeline');
    fresh = (await recomputeNumbers(String(deal._id))) || deal;
  } catch (err) {
    logger.warn({ err, dealId: String(deal._id) }, '[deal-desk] recompute after turn-car recalc failed');
  }

  const cache = await computeTurnCars(fresh, { notify: true, force: true });
  const options = cache?.options || [];
  const afterLowest = lowestTurnCarPayment(options);
  const summary = turnCarsDiffSummary(beforeCount, options.length, afterLowest);
  await logEvent(fresh, actor, 'turn_cars_recalculated', { changes, summary });
  await postSystemMessage(fresh, `${actor.name} updated ${changes.join(', ')}. ${summary}`);
  return {
    preview: false,
    persisted: true,
    options,
    total: options.length,
    diff: {
      beforeCount,
      afterCount: options.length,
      newlyQualified: Math.max(0, options.length - beforeCount),
      lowestPaymentBefore: beforeLowest,
      lowestPaymentAfter: afterLowest,
      summary,
    },
  };
}
