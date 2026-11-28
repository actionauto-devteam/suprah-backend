/**
 * The core of plan limits (moved here 2026-11-29): whether limits are on, and
 * which plan a dealership is on, kept briefly. It's kept apart from
 * planLimits.service so code that must stay light, like the AI's own settings
 * check, can ask without loading anything that sends notices.
 * planLimits.service re-exports all of it, so nothing else changes.
 */
import mongoose from 'mongoose';
import Organization, { SubscriptionTier } from '../models/Organization.model';
import SystemConfig from '../models/SystemConfig.model';
import logger from '../utils/logger';
import { isValidTier } from '../config/subscriptionTiers';
import { tierIncludes } from '../utils/planFeatures';

export const PLAN_LIMITS_CONFIG_KEY = 'plan_limits';

const SETTING_CACHE_MS = 30_000;
const TIER_CACHE_MS = 60_000;

let startCache: { at: number; value: Date | null } | null = null;
const tierCache = new Map<string, { at: number; tier: SubscriptionTier }>();

export function clearPlanLimitsCache() {
  startCache = null;
  tierCache.clear();
}

// ─── When the limits start ────────────────────────────────────────────────────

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

// ─── The dealership's plan, kept briefly ──────────────────────────────────────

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
