/**
 * Vehicle sold guard. When a unit is sold on another deal or leaves
 * inventory, every other open deal or draft on that stock/VIN is flagged
 * until someone reassigns the car or marks the deal Dead.
 *
 * On unless DEAL_DESK_VEHICLE_SOLD_GUARD is false, 0, off, or no.
 */
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Notification from '../../models/Notification.model';
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import CrmPushService from '../crmPush.service';
import { ApiError } from '../../utils/ApiError';
import { emitToCrmUser, emitToUser } from '../../utils/socketEmitter';
import logger from '../../utils/logger';
import { CLOSED_STAGES, STOCK_HOLDING_STAGES } from './constants';
import { normalizeStockNumber } from './duplicateStock';
import { vehicleSoldGuardEnabled, reassignPriceBandPercent } from './flags';
import {
  evaluateUnitFit,
  findInventoryByKeys,
  findInventoryUnit,
  inventorySoldSource,
  isInStock,
  loadOrgInventory,
  normalizeVin,
  similarUnits,
  sortByClosenessThenRate,
  closenessScore,
  type InventoryUnit,
} from './inventoryMatcher';
import { attachStoredEligibilityRules } from './lenderRuleLookup';
import { DealDeskLender } from '../../models/DealDeskSupport.model';
import { logEvent, postSystemMessage } from './queue';
import { emitDealChanged } from './realtime';
import type { Actor } from './access';
import { unresolvedVehicleSold, type VehicleSoldFlag } from './vehicleSoldFlag';

export type { VehicleSoldFlag } from './vehicleSoldFlag';
export type VehicleSoldSource = VehicleSoldFlag['source'];
export { soldVehicleDto, unresolvedVehicleSold } from './vehicleSoldFlag';

const OPEN_OR_DRAFT = STOCK_HOLDING_STAGES.filter((stage) => stage !== 'signed');
const SOLD_STAGES = ['signed', 'funded'] as const;
const LINEAGE_FIELDS = [
  'duplicatedFrom',
  'duplicatedFromDealId',
  'mergedFrom',
  'mergedFromDealId',
  'sourceDealId',
  'previousDealId',
  'reopenedFrom',
  'copiedFrom',
  'copiedFromDealId',
] as const;

export const VEHICLE_SOLD_PUSH_CAP_MS = 24 * 60 * 60 * 1000;
export const VEHICLE_SOLD_PUSH_TYPE = 'deal_desk_vehicle_sold';

/** Stable per affected deal + stock. Sold-on deal is recorded separately so a flip cannot re-arm the alert. */
export function vehicleSoldNotifyKey(flag: Pick<VehicleSoldFlag, 'stockNumber' | 'vin' | 'soldOnDealId' | 'source'>): string {
  return [normalizeStockNumber(flag.stockNumber), normalizeVin(flag.vin), flag.source].join('|');
}

export function vehicleSoldSentKey(flag: Pick<VehicleSoldFlag, 'stockNumber' | 'vin' | 'soldOnDealId' | 'source'>): string {
  return [normalizeStockNumber(flag.stockNumber), normalizeVin(flag.vin), flag.soldOnDealId || '', flag.source].join('|');
}

function soldAtMs(deal: { stage?: string; timestamps?: { fundedAt?: Date | string; signedAt?: Date | string }; stageEnteredAt?: Date | string; updatedAt?: Date | string; createdAt?: Date | string }): number {
  const raw = deal?.timestamps?.fundedAt || deal?.timestamps?.signedAt || deal?.stageEnteredAt || deal?.updatedAt || deal?.createdAt;
  const ms = raw ? new Date(raw).getTime() : Number.POSITIVE_INFINITY;
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

/** Funded beats signed. Otherwise the earliest sold timestamp, then the lowest deal number. */
export function pickCanonicalSoldDeal<T extends { _id?: unknown; stage?: string; dealNumber?: number; dead?: { at?: unknown } | null; heldCarReleased?: { at?: unknown } | null }>(deals: T[]): T | null {
  const live = deals.filter((deal) => deal && SOLD_STAGES.includes(deal.stage as (typeof SOLD_STAGES)[number]) && !(deal as any).dead?.at && !(deal as any).duplicateOf?.at && !(deal as any).heldCarReleased?.at);
  if (!live.length) return null;
  return [...live].sort((a, b) => {
    const funded = (a.stage === 'funded' ? 0 : 1) - (b.stage === 'funded' ? 0 : 1);
    if (funded) return funded;
    const when = soldAtMs(a as any) - soldAtMs(b as any);
    if (when) return when;
    return (Number(a.dealNumber) || 0) - (Number(b.dealNumber) || 0);
  })[0];
}

export function dealLineageIds(deal: any): string[] {
  const ids: string[] = [];
  for (const field of LINEAGE_FIELDS) {
    const value = deal?.[field];
    if (!value) continue;
    if (Array.isArray(value)) {
      for (const item of value) ids.push(String(item?._id || item));
    } else {
      ids.push(String(value?._id || value));
    }
  }
  return ids.filter(Boolean);
}

export function isClosedOrDeadDeal(deal: { stage?: string; dead?: { at?: unknown } | null } | null | undefined): boolean {
  if (!deal) return true;
  if (deal.dead?.at) return true;
  if ((deal as { duplicateOf?: { at?: unknown } | null }).duplicateOf?.at) return true;
  return CLOSED_STAGES.includes(deal.stage as (typeof CLOSED_STAGES)[number]);
}

export function shouldSkipSoldFlag(affected: any, soldDealId?: string | null): boolean {
  if (!affected || isClosedOrDeadDeal(affected)) return true;
  if (!soldDealId) return false;
  if (String(affected._id) === String(soldDealId)) return true;
  return dealLineageIds(affected).includes(String(soldDealId));
}

export function vehicleSoldPushEnabled(prefs: { vehicleSoldPush?: boolean; mutedTypes?: string[]; crm?: boolean } | null | undefined): boolean {
  if (!prefs) return true;
  if (prefs.vehicleSoldPush === false) return false;
  if (Array.isArray(prefs.mutedTypes) && prefs.mutedTypes.includes(VEHICLE_SOLD_PUSH_TYPE)) return false;
  return true;
}

export function vehicleSoldPushCapped(deal: { vehicleSoldLastPushAt?: Date | string | null; vehicleSold?: { lastPushAt?: Date | string | null } | null }, now = Date.now()): boolean {
  const raw = deal?.vehicleSoldLastPushAt || deal?.vehicleSold?.lastPushAt;
  if (!raw) return false;
  const at = new Date(raw).getTime();
  return Number.isFinite(at) && now - at < VEHICLE_SOLD_PUSH_CAP_MS;
}

export function vehicleSoldMessage(dealNumber: number, stock: string | null, soldOnDealNumber: number | null): string {
  const unit = stock || 'this unit';
  if (soldOnDealNumber) {
    return `Deal #${dealNumber}: stock ${unit} sold on Deal #${soldOnDealNumber}. Pick a new unit or mark the deal Dead if the customer is out.`;
  }
  return `Deal #${dealNumber}: stock ${unit} is sold or no longer in inventory. Pick a new unit or mark the deal Dead if the customer is out.`;
}

export function fiBlockMessage(deal: { dealNumber?: number; vehicleSold?: VehicleSoldFlag | null; vehicle?: { stockNumber?: string | null } | null }): string {
  const flag = unresolvedVehicleSold(deal);
  const stock = flag?.stockNumber || deal.vehicle?.stockNumber || 'this unit';
  if (flag?.soldOnDealNumber) {
    return `Stock ${stock} sold on Deal #${flag.soldOnDealNumber}. Reassign a vehicle or mark Deal #${deal.dealNumber} Dead before moving to F&I.`;
  }
  return `Stock ${stock} is sold or unavailable. Reassign a vehicle or mark Deal #${deal.dealNumber} Dead before moving to F&I.`;
}

export function assertFiNotBlockedBySoldVehicle(deal: any, to: string) {
  // Kept for callers; sold / missing inventory is a warning, not a hard block.
  void deal;
  void to;
  if (!vehicleSoldGuardEnabled()) return;
}

/** Soft warning for Signed / F&I when the unit left inventory or sits on another sold deal. Never throws. */
export async function signedVehicleSoftWarning(deal: any): Promise<string | null> {
  if (!vehicleSoldGuardEnabled()) return null;
  const stock = deal?.vehicle?.stockNumber;
  const vin = deal?.vehicle?.vin;
  const flag = unresolvedVehicleSold(deal);
  if (!normalizeStockNumber(stock) && !normalizeVin(vin) && !flag) return null;

  const check = await inspectVehicleAvailability({
    organizationId: deal.organizationId,
    stockNumber: stock,
    vin,
    excludeDealId: deal._id,
  });
  const label = check.stockNumber || stock || vin || 'this unit';
  if (check.soldOnDealNumber) {
    return `Stock ${label} is already on Signed or Funded Deal #${check.soldOnDealNumber}. The deal can still be marked Signed.`;
  }
  if (!check.available || flag) {
    return `Stock ${label} is sold or no longer in inventory. The deal can still be marked Signed.`;
  }
  if (!check.unit && (normalizeStockNumber(stock) || normalizeVin(vin))) {
    return `Stock ${label} is no longer in the active inventory feed. The deal can still be marked Signed.`;
  }
  return null;
}

function keysOf(deal: any): { stock: string; vin: string } {
  return {
    stock: normalizeStockNumber(deal?.vehicle?.stockNumber),
    vin: normalizeVin(deal?.vehicle?.vin),
  };
}

function sameKeys(a: { stock: string; vin: string }, b: { stock: string; vin: string }): boolean {
  return !!((a.stock && b.stock && a.stock === b.stock) || (a.vin && b.vin && a.vin === b.vin));
}

export function otherOpenDealFilter(organizationId: unknown, keys: { stock: string; vin: string }, excludeDealId?: unknown) {
  const or: Record<string, unknown>[] = [];
  if (keys.stock) {
    or.push({ 'vehicle.stockKey': keys.stock });
    or.push({ 'vehicle.stockNumber': new RegExp(`^${keys.stock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
  }
  if (keys.vin) or.push({ 'vehicle.vin': keys.vin });
  const filter: Record<string, unknown> = {
    organizationId,
    stage: { $in: OPEN_OR_DRAFT },
    'dead.at': null, 'duplicateOf.at': null,
    $or: or.length ? or : [{ _id: null }],
  };
  if (excludeDealId) filter._id = { $ne: excludeDealId };
  return filter;
}

async function loadLenders(organizationId: unknown) {
  return attachStoredEligibilityRules(
    organizationId,
    await DealDeskLender.find({ organizationId, active: true }).lean(),
  );
}

export async function suggestedAlternatives(deal: any, limit?: number): Promise<Record<string, unknown>[]> {
  const inventory = await loadOrgInventory(deal.organizationId);
  const current = await findInventoryUnit(deal.organizationId, { stockNumber: deal?.vehicle?.stockNumber, vin: deal?.vehicle?.vin });
  const price = Number(deal?.fourSquare?.salePrice || deal?.vehicle?.price || current?.price || 0);
  const bodyType = current?.bodyType || deal?.vehicle?.bodyStyle || deal?.vehicle?.vehicleType || null;
  const similar = similarUnits(
    inventory,
    { stockNumber: deal?.vehicle?.stockNumber, vin: deal?.vehicle?.vin, bodyType, price },
    reassignPriceBandPercent(),
  );
  const lenders = (await loadLenders(deal.organizationId)) as any[];
  const desired = Number(deal?.fourSquare?.desiredPayment) || null;
  const ranked = sortByClosenessThenRate(
    similar.flatMap((unit) => {
      const fit = evaluateUnitFit(deal, { ...unit, bookValue: unit.bookValue ?? deal?.vehicle?.bookValue ?? null }, lenders, {
        requirePayment: !!desired,
        allowExtraDown: false,
      });
      if (!fit) return [];
      return [
        {
          vehicleId: unit.vehicleId,
          stockNumber: unit.stockNumber,
          year: unit.year,
          make: unit.make,
          model: unit.model,
          trim: unit.trim,
          bodyType: unit.bodyType,
          miles: unit.miles,
          price: unit.price,
          photoUrl: unit.photoUrl,
          rate: fit.rate,
          payment: fit.payment,
          closeness: closenessScore({
            unit,
            original: { bodyType, price },
            payment: fit.payment,
            desiredPayment: desired,
          }),
        },
      ];
    }),
  );
  const rows = ranked.map(({ closeness: _c, ...row }) => row);
  return typeof limit === 'number' ? rows.slice(0, limit) : rows;
}

export async function inspectVehicleAvailability(input: {
  organizationId: unknown;
  stockNumber?: unknown;
  vin?: unknown;
  excludeDealId?: unknown;
}): Promise<{
  available: boolean;
  source: VehicleSoldSource | null;
  soldOnDealId: string | null;
  soldOnDealNumber: number | null;
  stockNumber: string | null;
  vin: string | null;
  unit: InventoryUnit | null;
}> {
  const stock = normalizeStockNumber(input.stockNumber);
  const vin = normalizeVin(input.vin);
  const empty = {
    available: true,
    source: null,
    soldOnDealId: null,
    soldOnDealNumber: null,
    stockNumber: stock || null,
    vin: vin || null,
    unit: null as InventoryUnit | null,
  };
  if (!stock && !vin) return empty;

  const unit = await findInventoryUnit(input.organizationId, { stockNumber: stock, vin });
  const soldElsewhere = await findCanonicalSoldDeal(input.organizationId, { stock, vin }, input.excludeDealId);

  if (soldElsewhere) {
    return {
      available: false,
      source: 'deal',
      soldOnDealId: String((soldElsewhere as any)._id),
      soldOnDealNumber: Number((soldElsewhere as any).dealNumber) || null,
      stockNumber: stock || (soldElsewhere as any).vehicle?.stockNumber || null,
      vin: vin || (soldElsewhere as any).vehicle?.vin || null,
      unit,
    };
  }

  const inventorySource = unit ? inventorySoldSource(unit) : null;
  if (unit && inventorySource) {
    return {
      available: false,
      source: inventorySource,
      soldOnDealId: null,
      soldOnDealNumber: null,
      stockNumber: stock || unit.stockNumber,
      vin: vin || unit.vin,
      unit,
    };
  }
  if (!unit && (stock || vin)) {
    // A typed stock that is not in inventory yet is allowed; only a known sold/removed unit is blocked.
    return { ...empty, unit: null };
  }
  if (unit && !isInStock(unit) && inventorySoldSource(unit)) {
    return {
      available: false,
      source: inventorySoldSource(unit),
      soldOnDealId: null,
      soldOnDealNumber: null,
      stockNumber: stock || unit.stockNumber,
      vin: vin || unit.vin,
      unit,
    };
  }
  return { ...empty, unit, available: true };
}

export async function assertVehicleAssignable(dealLike: any, opts: { override?: boolean; isManager?: boolean; excludeDealId?: unknown } = {}) {
  if (!vehicleSoldGuardEnabled()) return;
  const stock = dealLike?.vehicle?.stockNumber ?? dealLike?.stockNumber;
  const vin = dealLike?.vehicle?.vin ?? dealLike?.vin;
  if (!normalizeStockNumber(stock) && !normalizeVin(vin)) return;
  const check = await inspectVehicleAvailability({
    organizationId: dealLike.organizationId,
    stockNumber: stock,
    vin,
    excludeDealId: opts.excludeDealId,
  });
  if (check.available) return;
  if (opts.override && opts.isManager) return;
  const alternatives = await suggestedAlternatives({ ...dealLike, organizationId: dealLike.organizationId, vehicle: { stockNumber: stock, vin, price: dealLike?.vehicle?.price || dealLike?.fourSquare?.salePrice } });
  const stockLabel = check.stockNumber || stock || 'this unit';
  const message = check.soldOnDealNumber
    ? `Stock ${stockLabel} sold on Deal #${check.soldOnDealNumber}. Pick a different unit.`
    : `Stock ${stockLabel} is sold or unavailable. Pick a different unit.`;
  const err = new ApiError(409, message);
  err.errors = [{ code: 'VEHICLE_UNAVAILABLE', source: check.source, soldOnDealId: check.soldOnDealId, soldOnDealNumber: check.soldOnDealNumber, alternatives }];
  throw err;
}

function alreadyNotifiedForStock(deal: any, flag: VehicleSoldFlag): boolean {
  const current = deal?.vehicleSold;
  if (!current?.at || current.resolvedAt) return false;
  if (!current.notifiedAt && !(current.notifiedKeys || []).length) return false;
  const stockMatch = normalizeStockNumber(current.stockNumber) && normalizeStockNumber(current.stockNumber) === normalizeStockNumber(flag.stockNumber);
  const vinMatch = normalizeVin(current.vin) && normalizeVin(current.vin) === normalizeVin(flag.vin);
  if (!stockMatch && !vinMatch && (normalizeStockNumber(current.stockNumber) || normalizeVin(current.vin))) return false;
  return true;
}

async function loadPushPreferences(userId: string) {
  const crm = await CrmUser.findById(userId).select('notificationPreferences').lean();
  if (crm) return (crm as any).notificationPreferences || null;
  const user = await User.findById(userId).select('notificationPreferences').lean();
  return (user as any)?.notificationPreferences || null;
}

async function notifyConflict(deal: any, flag: VehicleSoldFlag) {
  const key = vehicleSoldNotifyKey(flag);
  const sentKey = vehicleSoldSentKey(flag);
  if (deal?.vehicleSold?.resolvedAt) return;
  if (alreadyNotifiedForStock(deal, flag)) return;
  if ((deal?.vehicleSold?.notifiedKeys || []).includes(sentKey) || (deal?.vehicleSold?.notifiedKeys || []).includes(key)) return;
  if (vehicleSoldPushCapped(deal) && deal?.vehicleSold?.notifiedAt) return;

  const now = new Date();
  const capSince = new Date(now.getTime() - VEHICLE_SOLD_PUSH_CAP_MS);
  const claimed = await DealDeskDeal.updateOne(
    {
      _id: deal._id,
      'vehicleSold.at': { $ne: null },
      $and: [
        { $or: [{ 'vehicleSold.resolvedAt': null }, { 'vehicleSold.resolvedAt': { $exists: false } }] },
        { $or: [{ 'vehicleSold.notifiedAt': null }, { 'vehicleSold.notifiedAt': { $exists: false } }] },
        {
          $or: [
            { vehicleSoldLastPushAt: null },
            { vehicleSoldLastPushAt: { $exists: false } },
            { vehicleSoldLastPushAt: { $lt: capSince } },
          ],
        },
      ],
    },
    {
      $set: {
        'vehicleSold.notifyKey': key,
        'vehicleSold.notifiedAt': now,
        'vehicleSold.lastPushAt': now,
        vehicleSoldLastPushAt: now,
      },
      $addToSet: { 'vehicleSold.notifiedKeys': { $each: [key, sentKey] } },
    },
  );
  if (!claimed.modifiedCount) return;

  const message = vehicleSoldMessage(deal.dealNumber, flag.stockNumber, flag.soldOnDealNumber);
  await postSystemMessage(deal, message);
  const recipients = [...new Set([deal.salesperson?.id, deal.financeManager?.id].filter(Boolean).map((id) => String(id)))];
  const route = `/crm/deal-desk/${deal._id}`;
  const frontend = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const url = frontend ? `${frontend}${route}` : route;
  await Promise.allSettled(
    recipients.map(async (userId) => {
      try {
        const notification = await Notification.create({
          userId,
          organizationId: String(deal.organizationId),
          type: VEHICLE_SOLD_PUSH_TYPE,
          category: 'crm',
          title: `Deal #${deal.dealNumber}: vehicle sold`,
          message,
          metadata: { dealId: String(deal._id), route },
        });
        try { emitToCrmUser(userId, 'crm:notification:new', notification); } catch { /* optional */ }
        try { emitToUser(userId, 'notification:new', notification); } catch { /* optional */ }
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] vehicle-sold notification failed');
      }
      let pushOk = true;
      try {
        pushOk = vehicleSoldPushEnabled(await loadPushPreferences(userId));
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] vehicle-sold mute lookup failed');
      }
      if (!pushOk) return;
      try {
        await CrmPushService.sendToUsers([userId], {
          title: `Deal #${deal.dealNumber}: vehicle sold`,
          body: message,
          tag: `deal-sold:${deal._id}:${key}`,
          data: { url, dealId: String(deal._id) },
        });
      } catch (err) {
        logger.warn({ err, userId }, '[deal-desk] vehicle-sold push failed');
      }
    }),
  );
}

async function findCanonicalSoldDeal(organizationId: unknown, keys: { stock: string; vin: string }, excludeDealId?: unknown) {
  if (!keys.stock && !keys.vin) return null;
  const rows = await DealDeskDeal.find({
    organizationId,
    stage: { $in: [...SOLD_STAGES] },
    'dead.at': null, 'duplicateOf.at': null,
    'heldCarReleased.at': null,
    ...(excludeDealId ? { _id: { $ne: excludeDealId } } : {}),
    $or: [
      ...(keys.stock ? [{ 'vehicle.stockKey': keys.stock }, { 'vehicle.stockNumber': new RegExp(`^${keys.stock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }] : []),
      ...(keys.vin ? [{ 'vehicle.vin': keys.vin }] : []),
    ],
  })
    .select('_id dealNumber stage vehicle timestamps stageEnteredAt dead createdAt updatedAt heldCarReleased')
    .lean();
  return pickCanonicalSoldDeal(rows as any[]);
}

export async function flagDealVehicleSold(deal: any, flag: Omit<VehicleSoldFlag, 'at'> & { at?: Date }) {
  if (!vehicleSoldGuardEnabled()) return null;
  if (shouldSkipSoldFlag(deal, flag.soldOnDealId)) return null;
  const existing = unresolvedVehicleSold(deal);
  const sameStock =
    !!existing &&
    ((normalizeStockNumber(existing.stockNumber) && normalizeStockNumber(existing.stockNumber) === normalizeStockNumber(flag.stockNumber || deal?.vehicle?.stockNumber)) ||
      (normalizeVin(existing.vin) && normalizeVin(existing.vin) === normalizeVin(flag.vin || deal?.vehicle?.vin)));
  const keepSoldOn = sameStock && existing?.soldOnDealId;
  const next: VehicleSoldFlag = {
    stockNumber: flag.stockNumber || deal?.vehicle?.stockNumber || null,
    vin: flag.vin || deal?.vehicle?.vin || null,
    soldOnDealId: keepSoldOn ? existing!.soldOnDealId : flag.soldOnDealId || null,
    soldOnDealNumber: keepSoldOn ? existing!.soldOnDealNumber : flag.soldOnDealNumber ?? null,
    source: sameStock && existing?.source === 'deal' ? 'deal' : flag.source,
    at: sameStock && existing?.at ? (existing.at as Date) : flag.at || new Date(),
    resolvedAt: null,
    notifiedAt: sameStock ? existing?.notifiedAt || null : null,
    notifyKey: sameStock ? existing?.notifyKey || null : null,
    notifiedKeys: sameStock ? existing?.notifiedKeys || [] : [],
    lastPushAt: sameStock ? existing?.lastPushAt || null : deal?.vehicleSoldLastPushAt || null,
  };
  const already = sameStock && existing?.soldOnDealId === next.soldOnDealId && existing?.source === next.source;
  if (!already) {
    await DealDeskDeal.updateOne(
      { _id: deal._id },
      {
        $set: {
          vehicleSold: next,
          autoAdvanceHold: {
            reasons: [
              {
                code: next.source === 'deal' ? 'stock_conflict' : 'vehicle_unavailable',
                label: next.soldOnDealNumber
                  ? `Stock or VIN sold on deal #${next.soldOnDealNumber}`
                  : 'The vehicle is sold or pending sold',
              },
            ],
            at: new Date(),
          },
        },
      },
    );
  }
  const fresh = (await DealDeskDeal.findById(deal._id)) || deal;
  if (!alreadyNotifiedForStock(fresh, next) && !alreadyNotifiedForStock({ ...deal, vehicleSold: next }, next)) {
    await notifyConflict(fresh, next);
  }
  emitDealChanged(fresh, 'vehicle_sold');
  return next;
}

export async function propagateSoldFromDeal(soldDeal: any) {
  if (!vehicleSoldGuardEnabled()) return 0;
  if (!soldDeal || !SOLD_STAGES.includes(soldDeal.stage) || soldDeal?.dead?.at || soldDeal?.duplicateOf?.at || soldDeal?.heldCarReleased?.at) return 0;
  const keys = keysOf(soldDeal);
  if (!keys.stock && !keys.vin) return 0;
  const canonical = (await findCanonicalSoldDeal(soldDeal.organizationId, keys)) || soldDeal;
  const others = await DealDeskDeal.find(otherOpenDealFilter(soldDeal.organizationId, keys, canonical._id)).lean();
  let n = 0;
  for (const other of others) {
    if (!sameKeys(keys, keysOf(other))) continue;
    if (shouldSkipSoldFlag(other, String(canonical._id))) continue;
    await flagDealVehicleSold(other, {
      stockNumber: keys.stock || other.vehicle?.stockNumber || null,
      vin: keys.vin || other.vehicle?.vin || null,
      soldOnDealId: String(canonical._id),
      soldOnDealNumber: Number(canonical.dealNumber) || null,
      source: 'deal',
    });
    n += 1;
  }
  return n;
}

export async function resolveVehicleSold(deal: any, actor?: Actor | null) {
  if (!deal?.vehicleSold?.at || deal.vehicleSold.resolvedAt) return deal;
  const now = new Date();
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    { $set: { 'vehicleSold.resolvedAt': now, lastActivityAt: now } },
  );
  if (actor) await logEvent(deal, actor, 'vehicle_sold_resolved', { stockNumber: deal.vehicleSold.stockNumber });
  return DealDeskDeal.findById(deal._id);
}

const UNRESOLVED_SOLD = [{ 'vehicleSold.resolvedAt': null }, { 'vehicleSold.resolvedAt': { $exists: false } }];

/** A deal only makes its unit "sold" for other deals while it is Signed or Funded and not Dead. */
export function dealCountsAsSold(deal: { stage?: string; dead?: { at?: unknown } | null; duplicateOf?: { at?: unknown } | null; heldCarReleased?: { at?: unknown } | null } | null | undefined): boolean {
  if (!deal || deal.dead?.at || deal.duplicateOf?.at || deal.heldCarReleased?.at) return false;
  return SOLD_STAGES.includes(String(deal.stage || '') as (typeof SOLD_STAGES)[number]);
}

/** Hold text when inventory (not another deal) says the unit is sold. DealersCloud removals say so by name. */
export function inventorySoldHoldLabel(source: string | null | undefined): string {
  return source === 'dealerscloud' ? 'Vehicle is sold in DealersCloud' : 'The vehicle is sold or pending sold';
}

function isSoldHoldReason(row: { code?: unknown; label?: unknown }): boolean {
  const code = String(row?.code || '');
  const label = String(row?.label || '');
  if (code === 'stock_conflict' && /^Stock or VIN sold on deal #/i.test(label)) return true;
  if (code === 'vehicle_unavailable' && (/^Stock .* sold on Deal #/i.test(label) || label === 'The vehicle is sold or pending sold')) return true;
  return false;
}

/** Drop the auto-advance hold reasons that flagDealVehicleSold / the sold flag added, keeping any other reasons. */
async function clearSoldHoldReasons(dealId: unknown, relabel?: { code: string; label: string }) {
  const current: any = await DealDeskDeal.findById(dealId).select('autoAdvanceHold autoAdvance.hold').lean();
  if (!current) return;
  const update: Record<string, any> = {};
  for (const path of ['autoAdvanceHold', 'autoAdvance.hold']) {
    const hold = path === 'autoAdvanceHold' ? current.autoAdvanceHold : current.autoAdvance?.hold;
    if (!hold || !Array.isArray(hold.reasons)) continue;
    let kept = hold.reasons.filter((row: any) => !isSoldHoldReason(row));
    const removed = kept.length !== hold.reasons.length;
    // Inventory still says sold: keep a hold, but name inventory instead of the cancelled deal.
    if (relabel && removed && !kept.some((row: any) => row?.label === relabel.label)) kept = [...kept, relabel];
    if (!removed) continue;
    if (!update.$set) update.$set = {};
    if (!update.$unset) update.$unset = {};
    if (kept.length) update.$set[path] = { ...hold, reasons: kept };
    else update.$unset[path] = '';
  }
  if (!update.$set && !update.$unset) return;
  if (update.$set && !Object.keys(update.$set).length) delete update.$set;
  if (update.$unset && !Object.keys(update.$unset).length) delete update.$unset;
  await DealDeskDeal.updateOne({ _id: dealId }, update);
}

/**
 * Re-check a stored "sold on another deal" flag against the deals as they are now.
 * The flag is written once when another deal is Signed/Funded and was only ever
 * cleared by reassigning the car, so a blocking deal that was moved back,
 * cancelled, or marked Dead kept blocking. Returns the deal (reloaded if changed).
 */
export async function refreshStaleVehicleSold(deal: any): Promise<any> {
  if (!vehicleSoldGuardEnabled() || !deal) return deal;
  const flag = unresolvedVehicleSold(deal);
  if (!flag || flag.source !== 'deal') return deal;

  const keys = keysOf(deal);
  const flagKeys = { stock: normalizeStockNumber(flag.stockNumber), vin: normalizeVin(flag.vin) };
  const vehicleChanged = !!(flagKeys.stock || flagKeys.vin) && !!(keys.stock || keys.vin) && !sameKeys(keys, flagKeys);

  if (!vehicleChanged && flag.soldOnDealId) {
    const soldOn: any = await DealDeskDeal.findById(flag.soldOnDealId).select('stage dead vehicle heldCarReleased').lean();
    // Still Signed/Funded on the same unit: the flag stands.
    if (soldOn && dealCountsAsSold(soldOn) && sameKeys(keys, keysOf(soldOn))) return deal;
    // Sold-on deal deleted: fall through and look for any other sold deal.
  } else if (!vehicleChanged && !flag.soldOnDealId) {
    return deal;
  }

  const now = new Date();
  const canonical: any = keys.stock || keys.vin ? await findCanonicalSoldDeal(deal.organizationId, keys, deal._id) : null;
  if (canonical && !shouldSkipSoldFlag(deal, String(canonical._id))) {
    const soldOnDealId = String(canonical._id);
    if (soldOnDealId === String(flag.soldOnDealId || '') && !vehicleChanged) return deal;
    await DealDeskDeal.updateOne(
      { _id: deal._id, 'vehicleSold.at': { $ne: null }, $or: UNRESOLVED_SOLD },
      {
        $set: {
          'vehicleSold.soldOnDealId': soldOnDealId,
          'vehicleSold.soldOnDealNumber': Number(canonical.dealNumber) || null,
          'vehicleSold.stockNumber': keys.stock || deal.vehicle?.stockNumber || null,
          'vehicleSold.vin': keys.vin || deal.vehicle?.vin || null,
        },
      },
    );
    const fresh = (await DealDeskDeal.findById(deal._id)) || deal;
    emitDealChanged(fresh, 'vehicle_sold');
    return fresh;
  }

  // No Signed/Funded deal holds this unit any more. Keep the flag only if inventory itself says sold.
  const unit = keys.stock || keys.vin ? await findInventoryUnit(deal.organizationId, { stockNumber: keys.stock, vin: keys.vin }) : null;
  const inventorySource = unit ? inventorySoldSource(unit) : null;
  if (inventorySource) {
    await DealDeskDeal.updateOne(
      { _id: deal._id, 'vehicleSold.at': { $ne: null }, $or: UNRESOLVED_SOLD },
      { $set: { 'vehicleSold.source': inventorySource, 'vehicleSold.soldOnDealId': null, 'vehicleSold.soldOnDealNumber': null } },
    );
    await clearSoldHoldReasons(deal._id, { code: 'vehicle_unavailable', label: inventorySoldHoldLabel(inventorySource) });
  } else {
    await DealDeskDeal.updateOne(
      { _id: deal._id, 'vehicleSold.at': { $ne: null }, $or: UNRESOLVED_SOLD },
      { $set: { 'vehicleSold.resolvedAt': now, lastActivityAt: now } },
    );
    await clearSoldHoldReasons(deal._id);
    try {
      await logEvent(deal, null, 'vehicle_sold_released', {
        stockNumber: flag.stockNumber,
        soldOnDealId: flag.soldOnDealId,
        soldOnDealNumber: flag.soldOnDealNumber,
        reason: 'sold_on_deal_no_longer_sold',
      });
    } catch {
      /* audit only */
    }
  }
  const fresh = (await DealDeskDeal.findById(deal._id)) || deal;
  emitDealChanged(fresh, 'vehicle_sold_released');
  return fresh;
}

/** Re-check every open deal flagged as sold on this deal, after this deal stops being Signed/Funded or is marked Dead. */
export async function releaseSoldFlagsFromDeal(changedDeal: any): Promise<number> {
  if (!vehicleSoldGuardEnabled() || !changedDeal?._id) return 0;
  if (dealCountsAsSold(changedDeal)) return 0;
  const rows: any[] = await DealDeskDeal.find({
    organizationId: changedDeal.organizationId,
    'vehicleSold.soldOnDealId': String(changedDeal._id),
    'vehicleSold.at': { $ne: null },
    $or: UNRESOLVED_SOLD,
  })
    .limit(500)
    .lean();
  let released = 0;
  for (const row of rows) {
    try {
      const before = unresolvedVehicleSold(row);
      const after = await refreshStaleVehicleSold(row);
      const still = unresolvedVehicleSold(after);
      if (before && (!still || String(still.soldOnDealId || '') !== String(before.soldOnDealId || '') || still.source !== before.source)) released += 1;
    } catch (err) {
      logger.warn({ err, dealId: String(row._id) }, '[deal-desk] releasing stale sold flag failed');
    }
  }
  return released;
}

/** Sweep step: clear or retarget stored deal-sold flags whose sold-on deal is no longer Signed/Funded. */
async function refreshStaleSoldFlags(organizationId?: unknown) {
  const rows: any[] = await DealDeskDeal.find({
    ...(organizationId ? { organizationId } : {}),
    stage: { $nin: ['cancelled'] },
    'vehicleSold.at': { $ne: null },
    'vehicleSold.source': 'deal',
    $or: UNRESOLVED_SOLD,
  })
    .limit(4000)
    .lean();
  let changed = 0;
  for (const row of rows) {
    try {
      const before = unresolvedVehicleSold(row);
      const after = await refreshStaleVehicleSold(row);
      const still = unresolvedVehicleSold(after);
      if (before && (!still || String(still.soldOnDealId || '') !== String(before.soldOnDealId || '') || still.source !== before.source)) changed += 1;
    } catch (err) {
      logger.warn({ err, dealId: String(row._id) }, '[deal-desk] stale sold flag refresh failed');
    }
  }
  return changed;
}

let sweepInFlight: Promise<{ flagged: number }> | null = null;
const lastSweepAt = new Map<string, number>();
export const VEHICLE_SOLD_SWEEP_MIN_MS = 60_000;

export function resetVehicleSoldSweepThrottle() {
  sweepInFlight = null;
  lastSweepAt.clear();
}

export async function sweepVehicleSold(organizationId?: unknown) {
  if (!vehicleSoldGuardEnabled()) return { flagged: 0 };
  const key = organizationId ? String(organizationId) : '*';
  const last = lastSweepAt.get(key) || 0;
  if (Date.now() - last < VEHICLE_SOLD_SWEEP_MIN_MS && sweepInFlight) return sweepInFlight;
  if (sweepInFlight) return sweepInFlight;
  if (Date.now() - last < VEHICLE_SOLD_SWEEP_MIN_MS) return { flagged: 0 };
  sweepInFlight = (async () => {
    await refreshStaleSoldFlags(organizationId).catch((err) =>
      logger.warn({ err }, '[deal-desk] stale sold flag sweep failed'),
    );
    return runVehicleSoldSweep(organizationId);
  })().finally(() => {
    lastSweepAt.set(key, Date.now());
    sweepInFlight = null;
  });
  return sweepInFlight;
}

async function runVehicleSoldSweep(organizationId?: unknown) {
  try {
    const { sweepDealStockByVin } = await import('./stockSyncByVin');
    await sweepDealStockByVin(organizationId);
  } catch (err) {
    console.error('[deal-desk] stock sync by VIN during sold sweep failed', err);
  }
  const orgFilter = organizationId ? { organizationId } : {};
  const soldDeals = await DealDeskDeal.find({
    ...orgFilter,
    stage: { $in: [...SOLD_STAGES] },
    'dead.at': null, 'duplicateOf.at': null,
    'heldCarReleased.at': null,
    $or: [{ 'vehicle.stockNumber': { $type: 'string', $gt: '' } }, { 'vehicle.vin': { $type: 'string', $gt: '' } }],
  })
    .select('_id organizationId dealNumber stage vehicle dead heldCarReleased')
    .limit(2000)
    .lean();

  const seen = new Set<string>();
  let flagged = 0;
  for (const sold of soldDeals) {
    const keys = keysOf(sold);
    const group = `${sold.organizationId}|${keys.stock || ''}|${keys.vin || ''}`;
    if (seen.has(group)) continue;
    seen.add(group);
    const canonical = pickCanonicalSoldDeal(soldDeals.filter((row) => String(row.organizationId) === String(sold.organizationId) && sameKeys(keys, keysOf(row)))) || sold;
    flagged += await propagateSoldFromDeal(canonical);
  }

  const open = await DealDeskDeal.find({
    ...orgFilter,
    stage: { $in: OPEN_OR_DRAFT },
    'dead.at': null, 'duplicateOf.at': null,
    $or: [{ 'vehicle.stockNumber': { $type: 'string', $gt: '' } }, { 'vehicle.vin': { $type: 'string', $gt: '' } }],
  })
    .select('_id organizationId dealNumber stage vehicle vehicleSold dead salesperson financeManager customer')
    .limit(4000)
    .lean();

  const byOrg = new Map<string, any[]>();
  for (const deal of open) {
    const key = String(deal.organizationId);
    const list = byOrg.get(key) || [];
    list.push(deal);
    byOrg.set(key, list);
  }

  for (const [orgId, deals] of byOrg) {
    const stockNumbers = [...new Set(deals.map((deal) => normalizeStockNumber(deal.vehicle?.stockNumber)).filter(Boolean))];
    const vins = [...new Set(deals.map((deal) => normalizeVin(deal.vehicle?.vin)).filter(Boolean))];
    const units = await findInventoryByKeys(orgId, { stockNumbers, vins });
    for (const deal of deals) {
      const keys = keysOf(deal);
      const unit =
        units.find((row) => keys.vin && row.vin === keys.vin) ||
        units.find((row) => keys.stock && normalizeStockNumber(row.stockNumber) === keys.stock) ||
        null;
      if (!unit) continue;
      const source = inventorySoldSource(unit);
      if (!source) continue;
      if (unresolvedVehicleSold(deal) && deal.vehicleSold?.source === 'deal') continue;
      await flagDealVehicleSold(deal, {
        stockNumber: keys.stock || unit.stockNumber,
        vin: keys.vin || unit.vin,
        soldOnDealId: null,
        soldOnDealNumber: null,
        source,
      });
      flagged += 1;
    }
  }
  return { flagged };
}

export async function listReassignOptions(deal: any, query: { page?: unknown; limit?: unknown } = {}) {
  const inventory = await loadOrgInventory(deal.organizationId);
  const current = await findInventoryUnit(deal.organizationId, {
    vehicleId: undefined,
    stockNumber: deal?.vehicle?.stockNumber,
    vin: deal?.vehicle?.vin,
  });
  const price = Number(deal?.fourSquare?.salePrice || deal?.vehicle?.price || current?.price || 0);
  const bodyType = current?.bodyType || null;
  const similar = similarUnits(
    inventory,
    {
      stockNumber: deal?.vehicle?.stockNumber,
      vin: deal?.vehicle?.vin,
      vehicleId: current?.vehicleId,
      bodyType,
      price,
    },
    reassignPriceBandPercent(),
  );
  const lenders = (await loadLenders(deal.organizationId)) as any[];
  const desired = Number(deal?.fourSquare?.desiredPayment) || null;
  const fitted = sortByClosenessThenRate(
    similar.flatMap((unit) => {
      const withBook = {
        ...unit,
        bookValue: unit.bookValue ?? (current && unit.vehicleId === current.vehicleId ? deal?.vehicle?.bookValue : null) ?? null,
      };
      const fit = evaluateUnitFit(deal, withBook, lenders, { requirePayment: true, allowExtraDown: false });
      if (!fit) return [];
      return [
        {
          vehicleId: unit.vehicleId,
          stockNumber: unit.stockNumber,
          vin: unit.vin,
          year: unit.year,
          make: unit.make,
          model: unit.model,
          trim: unit.trim,
          bodyType: unit.bodyType,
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
          backendRoom: fit.backendRoom,
          backendRoomLimited: !!fit.backendRoomLimited,
          noBackendRoom: !!fit.noBackendRoom,
          ltv: fit.ltv,
          closeness: closenessScore({ unit, original: { bodyType, price }, payment: fit.paymentWithBackend ?? fit.payment, desiredPayment: desired }),
        },
      ];
    }),
  ).map(({ closeness: _c, ...row }) => row);

  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const page = Math.max(Number(query.page) || 1, 1);
  const start = (page - 1) * limit;
  return {
    priceBandPercent: reassignPriceBandPercent(),
    total: fitted.length,
    page,
    limit,
    top: fitted.slice(0, 3),
    options: fitted.slice(start, start + limit),
  };
}

export async function reassignDealVehicle(deal: any, actor: Actor, input: { stockNumber?: unknown; vehicleId?: unknown }) {
  const unit = await findInventoryUnit(deal.organizationId, { vehicleId: input.vehicleId, stockNumber: input.stockNumber });
  if (!unit) throw new ApiError(404, 'That vehicle is not in inventory.');
  if (!isInStock(unit)) throw new ApiError(409, `Stock ${unit.stockNumber || unit.vin} is sold or unavailable.`);
  await assertVehicleAssignable(
    { organizationId: deal.organizationId, vehicle: { stockNumber: unit.stockNumber, vin: unit.vin }, fourSquare: deal.fourSquare },
    { excludeDealId: deal._id },
  );

  const before = {
    stockNumber: deal.vehicle?.stockNumber || null,
    vin: deal.vehicle?.vin || null,
    vehicleId: null as string | null,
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
  deal.lastActivityAt = new Date();
  await deal.save();

  let fresh: any = deal;
  try {
    const { recomputeNumbers } = await import('./pipeline');
    if (deal.analysis?.computedAt) fresh = (await recomputeNumbers(String(deal._id))) || deal;
  } catch (err) {
    logger.warn({ err, dealId: String(deal._id) }, '[deal-desk] recompute after reassign failed');
  }

  await logEvent(fresh, actor, 'vehicle_reassigned', {
    from: before,
    to: { stockNumber: unit.stockNumber, vin: unit.vin, vehicleId: unit.vehicleId },
  });
  await postSystemMessage(
    fresh,
    `${actor.name} reassigned the deal to stock ${unit.stockNumber || unit.vin}${unit.year ? ` (${[unit.year, unit.make, unit.model].filter(Boolean).join(' ')})` : ''}.`,
  );
  emitDealChanged(fresh, 'vehicle_reassigned');
  return fresh;
}

export function vehicleSoldListFilter(enabled: boolean, queryValue: unknown): Record<string, unknown> | null {
  if (!enabled) return null;
  const raw = String(queryValue ?? '').trim().toLowerCase();
  if (raw !== 'true' && raw !== '1' && raw !== 'yes') return null;
  return { 'vehicleSold.at': { $ne: null }, $or: [{ 'vehicleSold.resolvedAt': null }, { 'vehicleSold.resolvedAt': { $exists: false } }] };
}
