/**
 * Plan limits (Phase 2a, decisions of 2026-11-27): the features a plan
 * includes, and its seats and locations. Nothing is locked until a super
 * admin sets the date the limits start (plan_limits in the system settings);
 * dealerships are told when it's set.
 *
 * One shared helper per module in the shared route list (planGatesFor) does
 * the checks, so no module's own code changes. It runs the module's own
 * sign-in check again (unchanged; it only reads) to know the dealership,
 * then the plan. Whatever goes wrong inside the helper lets the request
 * through to the module as before: a plan check never breaks a module.
 *
 * - Super admins, drivers and customers are never stopped (drivers keep the
 *   loads already assigned to them; customer features are open on every plan).
 * - Seats: one per person. A website staff account and the CRM account with
 *   the same email count once; the owner counts; staff invites still waiting
 *   count; drivers and customers never do. Everyone already there keeps
 *   working; only adding someone new is refused when the seats are used.
 * - Locations: active CRM locations.
 * - Counted caps (Phase 2b, 2026-11-28): active leads (only adding one by hand
 *   is refused; customers' inquiries always come in), projects (project
 *   groups) and Suprah Space channels (staff group chats). Existing ones all
 *   keep working; only adding a new one past the plan is refused. Car
 *   listings: adding a car by hand stops at the cap, and cars from the feed
 *   still come in but only the plan's number show in Shop (planListings.service).
 */
import { NextFunction, Request, RequestHandler, Response } from 'express';
import mongoose from 'mongoose';
import Organization, { SubscriptionTier } from '../models/Organization.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import CrmLocation from '../models/CrmLocation.model';
import Invitation from '../models/Invitation.model';
import Lead from '../models/lead.model';
import ProjectGroup from '../models/ProjectGroup.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import Vehicle from '../models/Vehicle.model';
import { LIFECYCLE_ACTIVE_STATUSES } from '../constants/leadStatus';
import { LEAD_SOURCE } from '../constants/leadSource';
import { MARKETPLACE_VEHICLE_FILTER } from '../utils/marketplaceVehicle';
import SystemConfig from '../models/SystemConfig.model';
import AuditLog from '../models/AuditLog.model';
import auth from '../middleware/auth.middleware';
import crmAuth from '../middleware/crmAuth.middleware';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { notifyOrgAdmins } from '../utils/safeNotification';
import {
  TIER_CHANNEL_LIMITS,
  TIER_LABELS,
  TIER_LEAD_LIMITS,
  TIER_LISTING_LIMITS,
  TIER_LOCATION_LIMITS,
  TIER_PROJECT_LIMITS,
  TIER_SEAT_LIMITS,
  isValidTier,
} from '../config/subscriptionTiers';
import {
  PLAN_FEATURE_LABELS,
  PLAN_FEATURE_MIN_TIER,
  PLAN_GATED_ROUTES,
  PlanFeature,
  SignInKind,
  lockedFeaturesFor,
  routeMatches,
  tierIncludes,
} from '../utils/planFeatures';

export const PLAN_LIMITS_CONFIG_KEY = 'plan_limits';
/** The code the website reads to show "Your plan doesn't include this". */
export const PLAN_LOCKED_CODE = 'PLAN_LOCKED';
export const PLAN_LIMIT_CODE = 'PLAN_LIMIT';

const SETTING_CACHE_MS = 30_000;
const TIER_CACHE_MS = 60_000;
const LOCK_MS = 15_000;

// ─── When the limits start ────────────────────────────────────────────────────

let startCache: { at: number; value: Date | null } | null = null;

export function clearPlanLimitsCache() {
  startCache = null;
  tierCache.clear();
}

/**
 * Testing on a developer's computer only (never in production): limits on
 * without saving a date or telling any dealership, because local testing uses
 * the live database. PLAN_LIMITS_TEST_START = "now" or a YYYY-MM-DD day.
 */
function testStart(): Date | null {
  if (process.env.NODE_ENV === 'production') return null;
  const raw = (process.env.PLAN_LIMITS_TEST_START ?? '').trim();
  if (!raw) return null;
  return raw.toLowerCase() === 'now' ? new Date(0) : utahMidnight(raw);
}

/** The moment plan limits start, or null when a super admin hasn't set it (limits off). */
export async function planLimitsStart(): Promise<Date | null> {
  const local = testStart();
  if (local) return local;
  if (startCache && Date.now() - startCache.at < SETTING_CACHE_MS) return startCache.value;
  const doc = await SystemConfig.findOne({ key: PLAN_LIMITS_CONFIG_KEY }).select('value').lean();
  const raw = (doc as { value?: { startsAt?: unknown } } | null)?.value?.startsAt;
  const date = raw ? new Date(raw as string) : null;
  const value = date && !Number.isNaN(date.getTime()) ? date : null;
  startCache = { at: Date.now(), value };
  return value;
}

export async function limitsActive(now = new Date()): Promise<boolean> {
  const start = await planLimitsStart();
  return !!start && start.getTime() <= now.getTime();
}

/** Midnight Utah time on a YYYY-MM-DD day. */
export function utahMidnight(day: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [, y, m, d] = match.map(Number) as unknown as [number, number, number, number];
  const utcGuess = new Date(Date.UTC(y, m - 1, d, 7, 0, 0));
  if (Number.isNaN(utcGuess.getTime()) || utcGuess.getUTCDate() !== d) return null;
  // Utah is 7 hours behind UTC in winter and 6 in summer: take the real offset that day.
  const offsetText = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', timeZoneName: 'longOffset' })
    .formatToParts(utcGuess)
    .find((part) => part.type === 'timeZoneName')?.value;
  const offset = /GMT([+-])(\d{2}):(\d{2})/.exec(offsetText ?? '');
  const hours = offset ? (offset[1] === '-' ? 1 : -1) * Number(offset[2]) : 7;
  return new Date(Date.UTC(y, m - 1, d, hours, 0, 0));
}

/**
 * A super admin sets (or clears) the day plan limits start. Dealerships'
 * owners and admins are told, so nobody is surprised.
 */
export async function savePlanLimitsStart(rawDay: unknown, actorId: string): Promise<Date | null> {
  let startsAt: Date | null = null;
  if (rawDay !== null && rawDay !== undefined && rawDay !== '') {
    startsAt = typeof rawDay === 'string' ? utahMidnight(rawDay.trim()) : null;
    if (!startsAt) throw new ApiError(400, 'Choose the day plan limits start, for example 2027-01-15.');
    const twoYears = Date.now() + 2 * 365 * 24 * 60 * 60 * 1000;
    if (startsAt.getTime() > twoYears) throw new ApiError(400, 'Choose a day within the next two years.');
  }
  const before = await planLimitsStart();
  await SystemConfig.findOneAndUpdate(
    { key: PLAN_LIMITS_CONFIG_KEY },
    {
      $set: {
        value: { startsAt: startsAt ? startsAt.toISOString() : null, setAt: new Date().toISOString() },
        description: 'Plan limits: the day seat, location and feature limits start (super admins)',
      },
    },
    { upsert: true, new: true },
  );
  clearPlanLimitsCache();
  Promise.resolve(
    AuditLog.create({
      entityType: 'System',
      entityId: PLAN_LIMITS_CONFIG_KEY,
      action: 'UPDATE',
      reason: startsAt ? 'Plan limits start date set' : 'Plan limits switched off',
      ...(mongoose.isValidObjectId(actorId) ? { performedBy: actorId } : {}),
      changes: { before: before?.toISOString() ?? null, after: startsAt?.toISOString() ?? null },
    }),
  ).catch(() => undefined);
  // Told in the background (the super admin isn't kept waiting), and only
  // when the day really changed, so saving the same day again sends nothing.
  if ((before?.getTime() ?? null) !== (startsAt?.getTime() ?? null)) void tellDealerships(startsAt);
  return startsAt;
}

async function tellDealerships(startsAt: Date | null) {
  try {
    const orgs = await Organization.find({ status: 'active', 'subscription.tier': { $ne: 'suprah_origin' } }).select('_id').lean();
    const day = startsAt?.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Denver' });
    const alreadyOn = !!startsAt && startsAt.getTime() <= Date.now();
    for (const org of orgs) {
      await notifyOrgAdmins(
        String(org._id),
        'general',
        !startsAt ? 'Plan limits are off' : alreadyOn ? 'Plan limits are on' : 'Plan limits start soon',
        startsAt
          ? `${alreadyOn ? 'From today' : `From ${day}`}, your plan's limits apply: features your plan doesn't include are locked; staff, locations, leads added by hand, projects and Suprah Space channels can't be added beyond what your plan allows; and cars ready for sale beyond your plan's listings wait before customers see them in Shop. Everyone already on your team keeps working. See your plan on the Subscription page.`
          : "Plan limits won't start for now. Nothing is locked; Suprah will tell you before that changes.",
        { route: '/subscription' },
      );
    }
  } catch (error) {
    logger.warn({ err: (error as Error)?.message }, 'Dealerships were not all told about the plan limits date');
  }
}

// ─── The dealership's plan, kept briefly ──────────────────────────────────────

const tierCache = new Map<string, { at: number; tier: SubscriptionTier }>();

export function forgetOrgTier(orgId: unknown) {
  tierCache.delete(String(orgId));
}

export async function orgTier(orgId: string): Promise<SubscriptionTier> {
  const hit = tierCache.get(orgId);
  if (hit && Date.now() - hit.at < TIER_CACHE_MS) return hit.tier;
  const org = await Organization.findById(orgId).select('subscription.tier').lean<{ subscription?: { tier?: string } }>();
  const tier = isValidTier(org?.subscription?.tier) ? (org!.subscription!.tier as SubscriptionTier) : 'suprah_go';
  tierCache.set(orgId, { at: Date.now(), tier });
  return tier;
}

// ─── Seats and locations in use ───────────────────────────────────────────────

const emailKey = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/** The people using a seat (by email): staff, CRM accounts, the owner, and staff invites still waiting. */
export async function seatHolders(orgId: string): Promise<Set<string>> {
  const now = new Date();
  const [users, crmUsers, invites, org] = await Promise.all([
    User.find({ organizationId: orgId, role: { $in: ['admin', 'employee'] }, isActive: { $ne: false } }).select('email').lean(),
    CrmUser.find({ organizationId: orgId, isActive: true }).select('email').lean(),
    Invitation.find({ organizationId: orgId, status: 'pending', expiresAt: { $gt: now }, role: { $in: ['admin', 'member'] } })
      .select('email')
      .lean(),
    Organization.findById(orgId).select('ownerId').lean<{ ownerId?: unknown }>(),
  ]);
  const holders = new Set<string>();
  for (const row of [...users, ...crmUsers, ...invites] as Array<{ email?: string }>) {
    const key = emailKey(row.email);
    if (key) holders.add(key);
  }
  if (org?.ownerId && mongoose.isValidObjectId(org.ownerId)) {
    const owner = await User.findById(org.ownerId).select('email role').lean<{ email?: string; role?: string }>();
    if (owner && !['driver', 'customer'].includes(String(owner.role))) {
      const key = emailKey(owner.email);
      if (key) holders.add(key);
    }
  }
  return holders;
}

export async function locationsInUse(orgId: string): Promise<number> {
  return CrmLocation.countDocuments({ organizationId: String(orgId), status: 'active' });
}

/**
 * Active leads (the CRM's own meaning: not closed, sold, lost or Not a Lead,
 * and not combined into another lead). Demo Lab customers don't count.
 */
export async function activeLeadsInUse(orgId: string): Promise<number> {
  return Lead.countDocuments({
    organizationId: orgId,
    status: { $in: LIFECYCLE_ACTIVE_STATUSES },
    'combinedInto.leadId': { $exists: false },
    source: { $ne: LEAD_SOURCE.DEMO },
  });
}

/** Project groups not deleted. */
export async function projectsInUse(orgId: string): Promise<number> {
  return ProjectGroup.countDocuments({ organizationId: orgId, deletedAt: null });
}

/**
 * The channels Suprah Space makes by itself (kept in step with shiftAlerts.service
 * and supraspace.controller); they never count.
 */
export const AUTOMATIC_CHANNEL_NAMES = ['Shift Alerts', 'DayPulse Reports'];

/**
 * Suprah Space channels staff made (group chats). Direct messages, Spaces,
 * customer support and call chats, and the automatic channels don't count.
 */
export async function channelsInUse(orgId: string): Promise<number> {
  const staff = await CrmUser.find({ organizationId: orgId }).select('_id').lean<Array<{ _id: unknown }>>();
  const ids = staff.map((person) => person._id);
  if (!ids.length) return 0;
  return SupraSpaceConversation.countDocuments({
    type: 'group',
    members: { $in: ids },
    createdBy: { $in: ids },
    isActive: { $ne: false },
    deletedAt: null,
    'metadata.type': null,
    name: { $nin: AUTOMATIC_CHANNEL_NAMES },
  });
}

/** Cars ready for sale that customers could see (before the plan's listing cap). */
export async function carsReadyForSale(orgId: string): Promise<number> {
  return Vehicle.countDocuments({ organizationId: String(orgId), isDeleted: false, ...MARKETPLACE_VEHICLE_FILTER });
}

export const seatLimitOf = (tier: SubscriptionTier): number | null => TIER_SEAT_LIMITS[tier] ?? null;
export const locationLimitOf = (tier: SubscriptionTier): number | null => TIER_LOCATION_LIMITS[tier] ?? null;

type CountKind = 'seats' | 'locations' | 'leads' | 'listings' | 'projects' | 'channels';

const CAPS: Record<CountKind, Record<SubscriptionTier, number | null>> = {
  seats: TIER_SEAT_LIMITS,
  locations: TIER_LOCATION_LIMITS,
  leads: TIER_LEAD_LIMITS,
  listings: TIER_LISTING_LIMITS,
  projects: TIER_PROJECT_LIMITS,
  channels: TIER_CHANNEL_LIMITS,
};

const TEST_CAP_KINDS: CountKind[] = ['leads', 'listings', 'projects', 'channels'];

/**
 * Testing on a developer's computer only (never in production): lower the
 * counted caps so a test dealership reaches them without filling the live
 * database, for example PLAN_TEST_CAPS = "leads=3,listings=1,projects=1,channels=1".
 * Only a cap a plan already has is lowered (unlimited stays unlimited); seats
 * and locations can't be changed; nothing is saved.
 */
function testCaps(): Partial<Record<CountKind, number>> {
  if (process.env.NODE_ENV === 'production') return {};
  const caps: Partial<Record<CountKind, number>> = {};
  for (const part of (process.env.PLAN_TEST_CAPS ?? '').split(',')) {
    const [key, value] = part.split('=').map((text) => text.trim().toLowerCase());
    const number = Number(value);
    if (TEST_CAP_KINDS.includes(key as CountKind) && value !== '' && Number.isInteger(number) && number >= 0) {
      caps[key as CountKind] = number;
    }
  }
  return caps;
}

/** The plan's limit for something it counts (null = unlimited). */
export function capOf(kind: CountKind, tier: SubscriptionTier): number | null {
  const cap = CAPS[kind][tier] ?? null;
  if (cap === null) return null;
  const test = testCaps()[kind];
  return test === undefined ? cap : Math.min(cap, test);
}

/** What the Subscription page and the staff menu show about limits. */
export async function planLimitsView(orgId: string, tier: SubscriptionTier) {
  const [start, holders, locations, leads, projects, channels, ready] = await Promise.all([
    planLimitsStart(),
    seatHolders(orgId),
    locationsInUse(orgId),
    activeLeadsInUse(orgId),
    projectsInUse(orgId),
    channelsInUse(orgId),
    carsReadyForSale(orgId),
  ]);
  const active = !!start && start.getTime() <= Date.now();
  const listingLimit = capOf('listings', tier);
  return {
    active,
    startsAt: start ? start.toISOString() : null,
    seats: { used: holders.size, limit: seatLimitOf(tier) },
    locations: { used: locations, limit: locationLimitOf(tier) },
    leads: { used: leads, limit: capOf('leads', tier) },
    projects: { used: projects, limit: capOf('projects', tier) },
    channels: { used: channels, limit: capOf('channels', tier) },
    // Cars ready for sale, and how many customers see in Shop (the rest wait once limits are on).
    listings: {
      ready,
      limit: listingLimit,
      shown: active && listingLimit !== null ? Math.min(ready, listingLimit) : ready,
    },
    lockedFeatures: lockedFeaturesFor(tier).map((feature) => ({ feature, label: PLAN_FEATURE_LABELS[feature] })),
  };
}

/** What the website needs on every page: whether limits apply, and the features this plan doesn't include. */
export async function planAccess(orgId: string) {
  const [start, tier] = await Promise.all([planLimitsStart(), orgTier(orgId)]);
  const active = !!start && start.getTime() <= Date.now();
  return {
    active,
    startsAt: start ? start.toISOString() : null,
    tier,
    locked: active ? lockedFeaturesFor(tier) : [],
  };
}

/**
 * Why a dealership can't move to a smaller plan yet (more staff or locations
 * than it allows, 2026-11-27), or null. Only once limits are on.
 */
export async function downgradeProblem(orgId: string, target: SubscriptionTier): Promise<string | null> {
  if (!(await limitsActive())) return null;
  const seats = seatLimitOf(target);
  if (seats !== null) {
    const used = (await seatHolders(orgId)).size;
    if (used > seats) {
      return `${TIER_LABELS[target]} has ${seats} seats, and your dealership uses ${used} (staff, the owner and waiting invites). Remove ${used - seats} first, then switch.`;
    }
  }
  const places = locationLimitOf(target);
  if (places !== null) {
    const used = await locationsInUse(orgId);
    if (used > places) {
      return `${TIER_LABELS[target]} allows ${places} location${places === 1 ? '' : 's'}, and your dealership has ${used}. Archive ${used - places} first, then switch.`;
    }
  }
  return null;
}

// ─── For code outside the shared route list ───────────────────────────────────

/**
 * Whether the database is connected (tests stand in for it). While it isn't,
 * these checks answer as if no plan limits applied, so nothing waits on them.
 */
export const planDatabase = { connected: () => mongoose.connection.readyState === 1 };

/**
 * Whether the dealership's plan doesn't include Autrix AI, once plan limits are
 * on (2026-11-29). The AI's own settings check asks this, so every automatic AI
 * message stops too, as if the dealership had turned the AI off. Anything that
 * goes wrong here answers no: a plan check never stops a module.
 */
export async function planBlocksAutrixAi(orgId: unknown): Promise<boolean> {
  try {
    const id = orgId == null ? '' : String(orgId);
    if (!mongoose.isValidObjectId(id) || !planDatabase.connected()) return false;
    if (!(await limitsActive())) return false;
    return !tierIncludes(await orgTier(id), 'autrix_ai');
  } catch (error) {
    logger.warn({ err: (error as Error)?.message }, 'Plan check for Autrix AI skipped');
    return false;
  }
}

/**
 * A lead added by hand from outside the CRM's own pages (the Chrome extension,
 * 2026-11-29) is refused past the plan's active leads, like Add Lead. Suprah
 * super admins are never stopped. Null when it can be added.
 */
export async function leadByHandProblem(orgId: unknown, person?: { email?: unknown } | null): Promise<ApiError | null> {
  try {
    const id = orgId == null ? '' : String(orgId);
    if (!mongoose.isValidObjectId(id) || !planDatabase.connected()) return null;
    if (!(await limitsActive())) return null;
    const limit = capOf('leads', await orgTier(id));
    if (limit === null) return null;
    const used = await activeLeadsInUse(id);
    if (used < limit) return null;
    const email = emailKey(person?.email);
    if (email && (await User.exists({ email, role: 'super_admin' }))) return null;
    return new ApiError(403, capMessage('leads', limit, used), [{ code: PLAN_LIMIT_CODE, limit: 'leads' }]);
  } catch (error) {
    logger.warn({ err: (error as Error)?.message }, 'Plan check for a new lead skipped');
    return null;
  }
}

// ─── The shared helper ────────────────────────────────────────────────────────

/** Runs a module's own sign-in check (unchanged) and says whether it passed. */
function signedIn(kind: SignInKind, req: Request, res: Response): Promise<boolean> {
  const check = kind === 'crm' ? crmAuth() : auth();
  return new Promise((resolve) => {
    try {
      Promise.resolve(check(req, res, (error?: unknown) => resolve(!error))).catch(() => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/** Staff of a dealership (not super admins, drivers or customers). */
function staffOrgOf(kind: SignInKind, req: Request): string | null {
  const user = req.user as { role?: string } | undefined;
  if (user?.role === 'super_admin') return null;
  if (kind === 'site' && !['admin', 'employee'].includes(String(user?.role))) return null;
  const orgId = req.orgId;
  return orgId && mongoose.isValidObjectId(orgId) ? String(orgId) : null;
}

/**
 * A Suprah super admin working through the CRM (2026-11-28): the CRM's own
 * sign-in shows them as a dealership admin, so their website account decides.
 * Asked only when something would be refused.
 */
async function isSuperAdminInCrm(kind: SignInKind, req: Request): Promise<boolean> {
  if (kind !== 'crm') return false;
  const email = emailKey((req as Request & { crmUser?: { email?: unknown } }).crmUser?.email);
  if (!email) return false;
  return !!(await User.exists({ email, role: 'super_admin' }));
}

function lockedError(feature: PlanFeature): ApiError {
  const starts = TIER_LABELS[PLAN_FEATURE_MIN_TIER[feature]];
  const label = PLAN_FEATURE_LABELS[feature];
  return new ApiError(
    403,
    `Your dealership's plan doesn't include ${label}. It starts with ${starts}; your dealership owner or an admin can upgrade on the Subscription page.`,
    [{ code: PLAN_LOCKED_CODE, feature }],
  );
}

interface CountCheck {
  prefix: string;
  signIn: SignInKind;
  kind: CountKind;
  method: string;
  path: string | RegExp;
  /** The emails being added (seats); a person already holding a seat doesn't need another. */
  emails?: (req: Request, match: RegExpExecArray | null) => Promise<string[]> | string[];
  /** Not a seat (a driver or customer invite). */
  skip?: (req: Request) => boolean;
}

const notStaffInvite = (req: Request) => {
  const role = String(req.body?.role ?? '').toLowerCase();
  return role === 'driver' || role === 'customer';
};

/** The requests that add a person or a location. */
export const COUNT_CHECKS: CountCheck[] = [
  { prefix: '/invitations', signIn: 'site', kind: 'seats', method: 'POST', path: '/', emails: (req) => [emailKey(req.body?.email)], skip: notStaffInvite },
  {
    prefix: '/invitations',
    signIn: 'site',
    kind: 'seats',
    method: 'POST',
    path: '/bulk',
    emails: (req) => (Array.isArray(req.body?.emails) ? req.body.emails.slice(0, 500).map(emailKey) : []),
    skip: notStaffInvite,
  },
  { prefix: '/crm', signIn: 'crm', kind: 'seats', method: 'POST', path: '/users', emails: (req) => [emailKey(req.body?.email)] },
  {
    prefix: '/crm',
    signIn: 'crm',
    kind: 'seats',
    method: 'POST',
    path: /^\/users\/([^/]+)\/undo-offboard\/?$/,
    emails: async (_req, match) => {
      const id = match?.[1];
      if (!id || !mongoose.isValidObjectId(id)) return [];
      const person = await CrmUser.findById(id).select('email').lean<{ email?: string }>();
      return [emailKey(person?.email)];
    },
  },
  { prefix: '/crm/locations', signIn: 'crm', kind: 'locations', method: 'POST', path: '/' },
  { prefix: '/crm/locations', signIn: 'crm', kind: 'locations', method: 'POST', path: /^\/[^/]+\/restore\/?$/ },
  // Phase 2b (2026-11-28). Leads added by hand: Add Lead, and Start a new lead
  // for a customer whose lead was closed. Customers' inquiries (email, texts,
  // calls, the website, Shop) never go through these and always come in.
  { prefix: '/leads', signIn: 'crm', kind: 'leads', method: 'POST', path: '/' },
  { prefix: '/crm/lead-intake', signIn: 'crm', kind: 'leads', method: 'POST', path: /^\/leads\/[^/]+\/fresh-lead\/?$/ },
  { prefix: '/crm/projects', signIn: 'crm', kind: 'projects', method: 'POST', path: '/groups' },
  { prefix: '/supraspace', signIn: 'crm', kind: 'channels', method: 'POST', path: '/conversations/group' },
  // Adding a car by hand stops at the listing cap; cars from the feed never go through this.
  { prefix: '/vehicles', signIn: 'site', kind: 'listings', method: 'POST', path: '/' },
];

/** In use now, for the counted caps other than seats. */
const IN_USE: Record<Exclude<CountKind, 'seats'>, (orgId: string) => Promise<number>> = {
  locations: locationsInUse,
  leads: activeLeadsInUse,
  listings: carsReadyForSale,
  projects: projectsInUse,
  channels: channelsInUse,
};

/** What the person is told when a counted cap is reached (not seats). */
function capMessage(kind: Exclude<CountKind, 'seats'>, limit: number, used: number): string {
  const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
  switch (kind) {
    case 'locations':
      return `Your plan allows ${limit} ${plural(limit, 'location', 'locations')} and your dealership has ${used}. Archive one or upgrade on the Subscription page to add more.`;
    case 'leads':
      return `Your plan allows ${limit} active leads and your dealership has ${used}, so a lead can't be added by hand. Customers' inquiries still come in as new leads. Close leads you're done with (for example Sold or Bought Elsewhere) or upgrade on the Subscription page.`;
    case 'listings':
      return `Your plan shows ${limit} ${plural(limit, 'car', 'cars')} in Shop and your dealership has ${used} ready for sale, so a car can't be added by hand. Cars from your inventory feed still come in and wait for a spot. Mark sold cars as Sold or upgrade on the Subscription page.`;
    case 'projects':
      return `Your plan allows ${limit} active ${plural(limit, 'project', 'projects')} (project groups) and your dealership has ${used}. Delete one you no longer need or upgrade on the Subscription page to add more.`;
    case 'channels':
      return `Your plan allows ${limit} Suprah Space ${plural(limit, 'channel', 'channels')} and your dealership has ${used}. Direct messages aren't limited. Delete a channel you no longer need or upgrade on the Subscription page to add more.`;
  }
}

const ADDING: Record<CountKind, string> = {
  seats: 'a person',
  locations: 'a location',
  leads: 'a lead',
  listings: 'a car',
  projects: 'a project',
  channels: 'a channel',
};

function countMatch(check: CountCheck, req: Request): { hit: boolean; match: RegExpExecArray | null } {
  if (req.method.toUpperCase() !== check.method) return { hit: false, match: null };
  const path = (req.path || '/').replace(/\/+$/, '') || '/';
  if (typeof check.path === 'string') return { hit: path === check.path, match: null };
  const match = check.path.exec(req.path || '/');
  return { hit: !!match, match };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One add at a time per dealership while the count is checked and the person
 * or location is saved, so two admins at the same moment can't pass the limit.
 * Released when the module answers (or after 15 seconds at most).
 */
async function holdAddLock(orgId: string, res: Response): Promise<boolean> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const now = new Date();
    const until = new Date(now.getTime() + LOCK_MS);
    const held = await Organization.findOneAndUpdate(
      {
        _id: orgId,
        $or: [{ 'planBilling.limitLockUntil': { $exists: false } }, { 'planBilling.limitLockUntil': null }, { 'planBilling.limitLockUntil': { $lt: now } }],
      },
      { $set: { 'planBilling.limitLockUntil': until } },
    );
    if (held) {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        void Organization.updateOne(
          { _id: orgId, 'planBilling.limitLockUntil': until },
          { $unset: { 'planBilling.limitLockUntil': '' } },
        ).catch(() => undefined);
      };
      res.once('finish', release);
      res.once('close', release);
      return true;
    }
    await sleep(250);
  }
  return false;
}

async function countProblem(check: CountCheck, orgId: string, req: Request, match: RegExpExecArray | null): Promise<ApiError | null> {
  const tier = await orgTier(orgId);
  if (check.kind === 'seats') {
    const limit = seatLimitOf(tier);
    if (limit === null) return null;
    const adding = new Set((await check.emails?.(req, match)) ?? []);
    adding.delete('');
    const holders = await seatHolders(orgId);
    const newPeople = [...adding].filter((email) => !holders.has(email)).length;
    if (newPeople === 0 || holders.size + newPeople <= limit) return null;
    const left = Math.max(0, limit - holders.size);
    return new ApiError(
      403,
      left > 0
        ? `Your plan has ${limit} seats and ${holders.size} are used (staff, the owner and waiting invites), so only ${left} more ${left === 1 ? 'person' : 'people'} can be added. Remove someone or upgrade on the Subscription page.`
        : `All ${limit} seats on your plan are used (staff, the owner and waiting invites). Remove someone or upgrade on the Subscription page to add more.`,
      [{ code: PLAN_LIMIT_CODE, limit: 'seats' }],
    );
  }
  const kind = check.kind;
  const limit = capOf(kind, tier);
  if (limit === null) return null;
  const used = await IN_USE[kind](orgId);
  if (used < limit) return null;
  return new ApiError(403, capMessage(kind, limit, used), [{ code: PLAN_LIMIT_CODE, limit: kind }]);
}

/**
 * The plan checks for one module in the shared route list (none for most
 * modules). Wired as: router.use(route.path, ...planGatesFor(route.path), route.route).
 */
export function planGatesFor(prefix: string): RequestHandler[] {
  const features = PLAN_GATED_ROUTES.filter((entry) => entry.prefix === prefix);
  const counts = COUNT_CHECKS.filter((entry) => entry.prefix === prefix);
  if (!features.length && !counts.length) return [];

  const gate: RequestHandler = (req: Request, res: Response, nextStep: NextFunction) => {
    const lockedBy = features.filter((entry) => routeMatches(entry, req.method, req.path || '/'));
    const counted = counts.map((check) => ({ check, ...countMatch(check, req) })).find((c) => c.hit);
    // Most requests aren't locked or counted: straight through, nothing read.
    if (!lockedBy.length && !counted) return nextStep();
    // The request moves on exactly once, whatever happens below.
    let moved = false;
    const next = (error?: unknown) => {
      if (moved) return;
      moved = true;
      nextStep(error as Error | undefined);
    };

    void (async () => {
      try {
        if (!(await limitsActive())) return next();
        const kind = (lockedBy[0] ?? counted!.check).signIn;
        if (!(await signedIn(kind, req, res))) return next(); // the module's own sign-in check answers
        const orgId = staffOrgOf(kind, req);
        if (!orgId) return next();

        const tier = await orgTier(orgId);
        if (lockedBy.length) {
          const blocked = lockedBy.find((entry) => !tierIncludes(tier, entry.feature));
          if (blocked && !(await isSuperAdminInCrm(kind, req))) return next(lockedError(blocked.feature));
        }
        if (counted && !counted.check.skip?.(req)) {
          // Unlimited (Premium Ultra and Origin, or this count on this plan): nothing to count, nothing to hold.
          const limit = capOf(counted.check.kind, tier);
          if (limit !== null && !(await isSuperAdminInCrm(kind, req))) {
            if (!(await holdAddLock(orgId, res))) {
              return next(
                new ApiError(409, `Someone at your dealership is adding ${ADDING[counted.check.kind]} right now. Please try again in a moment.`),
              );
            }
            const problem = await countProblem(counted.check, orgId, req, counted.match);
            if (problem) return next(problem);
          }
        }
        return next();
      } catch (error) {
        // Never break a module because of the plan check itself.
        logger.warn({ prefix, err: (error as Error)?.message }, 'Plan check skipped');
        return next();
      }
    })();
  };
  return [gate];
}
