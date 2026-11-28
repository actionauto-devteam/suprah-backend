/**
 * Car listings on plans with a listing cap (Phase 2b, decisions of 2026-11-28).
 * Suprah Go shows customers 50 cars ready for sale: the 50 listed longest
 * (the day the car came into stock, else the day it was added to Suprah, the
 * same date inventory's days in stock uses). Cars beyond that, feed cars
 * included, wait hidden and show in that order as listed cars sell or are
 * removed. Staff keep seeing every car.
 *
 * No car record changes: which cars show is worked out here, kept for a
 * minute, and only once plan limits start. Anything that goes wrong here
 * shows every car, as before: a plan check never empties Shop.
 */
import { createHash } from 'crypto';
import mongoose from 'mongoose';
import Organization from '../models/Organization.model';
import Vehicle from '../models/Vehicle.model';
import logger from '../utils/logger';
import { TIER_IDS, isValidTier } from '../config/subscriptionTiers';
import { MARKETPLACE_VEHICLE_FILTER } from '../utils/marketplaceVehicle';
import { capOf, limitsActive, planDatabase } from './planLimits.service';

const RULE_CACHE_MS = 60_000;
const RETRY_AFTER_ERROR_MS = 10_000;

/** A dealership with more cars ready for sale than its plan shows. */
interface CappedDealership {
  limit: number;
  ready: number;
  shown: string[];
}

interface ListingRule {
  capped: Map<string, CappedDealership>;
  shown: Set<string>;
}

let cache: { until: number; rule: ListingRule | null } | null = null;

/** Whether the database is connected: the same check as the other plan limits. */
export const listingDatabase = planDatabase;
let building: Promise<ListingRule | null> | null = null;

export function forgetPlanListings() {
  cache = null;
}

/** Cars customers can see when no plan limits them (the marketplace's own rule). */
const FOR_SALE = { isDeleted: false, ...MARKETPLACE_VEHICLE_FILTER };

async function buildRule(): Promise<ListingRule | null> {
  if (!(await limitsActive())) return null;
  const unlimited = TIER_IDS.filter((tier) => capOf('listings', tier) === null);
  // A dealership without a valid plan counts as Suprah Go, as everywhere else.
  const orgs = await Organization.find({ 'subscription.tier': { $nin: unlimited } })
    .select('_id subscription.tier')
    .lean<Array<{ _id: unknown; subscription?: { tier?: string } }>>();
  const limits = new Map<string, number>();
  for (const org of orgs) {
    const tier = isValidTier(org.subscription?.tier) ? org.subscription!.tier! : 'suprah_go';
    const limit = capOf('listings', tier as (typeof TIER_IDS)[number]);
    if (typeof limit === 'number') limits.set(String(org._id), limit);
  }
  if (!limits.size) return null;

  const counts = await Vehicle.aggregate<{ _id: unknown; ready: number }>([
    { $match: { ...FOR_SALE, organizationId: { $in: [...limits.keys()] } } },
    { $group: { _id: '$organizationId', ready: { $sum: 1 } } },
  ]);
  const capped = new Map<string, CappedDealership>();
  const shown = new Set<string>();
  for (const row of counts) {
    const orgId = String(row._id);
    const limit = limits.get(orgId);
    if (limit === undefined || row.ready <= limit) continue;
    // A limit of 0 (only the computer-only test switch sets one) shows none.
    const first =
      limit > 0
        ? await Vehicle.aggregate<{ _id: unknown }>([
            { $match: { ...FOR_SALE, organizationId: orgId } },
            { $addFields: { listedSince: { $ifNull: ['$dateAdded', '$createdAt'] } } },
            { $sort: { listedSince: 1, _id: 1 } },
            { $limit: limit },
            { $project: { _id: 1 } },
          ])
        : [];
    const ids = first.map((car) => String(car._id));
    ids.forEach((id) => shown.add(id));
    capped.set(orgId, { limit, ready: row.ready, shown: ids });
  }
  return capped.size ? { capped, shown } : null;
}

/** Which dealerships are capped and which of their cars show (null: nothing is hidden). */
export async function planListingRule(): Promise<ListingRule | null> {
  if (cache && Date.now() < cache.until) return cache.rule;
  // While the database is (re)connecting nothing is hidden, so Shop never waits on this check.
  if (!listingDatabase.connected()) return null;
  if (!building) {
    building = buildRule()
      .then((rule) => {
        cache = { until: Date.now() + RULE_CACHE_MS, rule };
        return rule;
      })
      .catch((error) => {
        logger.warn({ err: (error as Error)?.message }, 'Plan listings check skipped; every car shows');
        cache = { until: Date.now() + RETRY_AFTER_ERROR_MS, rule: null };
        return null;
      })
      .finally(() => {
        building = null;
      });
  }
  return building;
}

/**
 * A short tag that changes whenever the cars shown change ("all" when nothing
 * is hidden), so a saved copy of what customers see (Shop's filter lists) is
 * made again as soon as the plan's rule changes (2026-11-29).
 */
export async function planListingVersion(): Promise<string> {
  const rule = await planListingRule();
  if (!rule) return 'all';
  const text = `${[...rule.capped.keys()].sort().join(',')}|${[...rule.shown].sort().join(',')}`;
  return createHash('sha1').update(text).digest('hex').slice(0, 12);
}

/** The condition a customer car search adds (null: nothing to add). */
export async function planListingCondition(): Promise<Record<string, unknown> | null> {
  const rule = await planListingRule();
  if (!rule) return null;
  return {
    $or: [
      { organizationId: { $nin: [...rule.capped.keys()] } },
      { _id: { $in: [...rule.shown].map((id) => new mongoose.Types.ObjectId(id)) } },
    ],
  };
}

/** For a car query that has no $and of its own: spread it in ({} when nothing is hidden). */
export async function planListingQuery(): Promise<Record<string, unknown>> {
  const condition = await planListingCondition();
  return condition ? { $and: [condition] } : {};
}

/** A customer car search with the plan's listing rule added (kept with any $and it has). */
export async function withPlanListings<T extends Record<string, unknown>>(filter: T): Promise<T> {
  const condition = await planListingCondition();
  if (!condition) return filter;
  const and = Array.isArray(filter.$and) ? (filter.$and as unknown[]) : [];
  return { ...filter, $and: [...and, condition] };
}

type ListedCar = { _id?: unknown; organizationId?: unknown } | null | undefined;

/** A check for single cars (a saved car, asking about a car): true when customers can see it. */
export async function planShowsCheck(): Promise<(vehicle: ListedCar) => boolean> {
  const rule = await planListingRule();
  if (!rule) return () => true;
  return (vehicle) => {
    const orgId = vehicle?.organizationId == null ? '' : String(vehicle.organizationId);
    return !rule.capped.has(orgId) || rule.shown.has(String(vehicle?._id));
  };
}

export async function planShows(vehicle: ListedCar): Promise<boolean> {
  return (await planShowsCheck())(vehicle);
}

/**
 * What a dealership's staff see on Inventory when some of its cars wait: how
 * many customers see, how many are ready for sale, and which show. Null when
 * nothing of theirs waits.
 */
export async function planListingsFor(orgId: string): Promise<{ limit: number; ready: number; shownIds: string[] } | null> {
  const capped = (await planListingRule())?.capped.get(String(orgId));
  return capped ? { limit: capped.limit, ready: capped.ready, shownIds: capped.shown } : null;
}
