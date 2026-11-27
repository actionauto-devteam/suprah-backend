/**
 * What each plan includes (Phase 2a, decisions of 2026-11-27), from the Plans
 * page. Only the on/off features are here; counted caps (leads, listings,
 * projects, Suprah Space channels) come in Phase 2b, and the level items
 * (Autrix AI amounts, HR, Reports, Support) once the stakeholders define them.
 *
 * Customer features (saved cars, compare, test drive and service booking,
 * Drivers Club) are never locked (2026-11-27). Customer conversations,
 * including texts, stay open on every plan; calls, call recordings, phone
 * numbers, IVR and bulk SMS start at Premium. Every Autrix AI tool starts at
 * Premium. Transportation, Driver Tracker and SuprahPay driver payouts start
 * at Premium Pro; customers' shipping quote requests still reach the
 * dealership, but turning one into a load needs Transportation.
 */
import type { SubscriptionTier } from '../models/Organization.model';
import { TIER_RANK } from '../config/subscriptionTiers';

export type PlanFeature =
  | 'calling'
  | 'sms_campaigns'
  | 'autrix_ai'
  | 'suprah_mail'
  | 'team_pulse_leaderboard'
  | 'team_pulse_pro'
  | 'transportation'
  | 'driver_tracker'
  | 'driver_payouts'
  | 'security_module';

/** The smallest plan that includes each feature. */
export const PLAN_FEATURE_MIN_TIER: Record<PlanFeature, SubscriptionTier> = {
  calling: 'suprah_premium',
  sms_campaigns: 'suprah_premium',
  autrix_ai: 'suprah_premium',
  suprah_mail: 'suprah_premium',
  team_pulse_leaderboard: 'suprah_premium',
  team_pulse_pro: 'suprah_premium_pro',
  transportation: 'suprah_premium_pro',
  driver_tracker: 'suprah_premium_pro',
  driver_payouts: 'suprah_premium_pro',
  security_module: 'suprah_premium_pro',
};

/** How the feature is named to people (the Plans page's words). */
export const PLAN_FEATURE_LABELS: Record<PlanFeature, string> = {
  calling: 'calling',
  sms_campaigns: 'SMS campaigns',
  autrix_ai: 'Autrix AI',
  suprah_mail: 'Suprah Mail',
  team_pulse_leaderboard: 'the Team Pulse leaderboard',
  team_pulse_pro: 'Team Pulse Performance, the Deals Board and the Shift Scheduler',
  transportation: 'Transportation',
  driver_tracker: 'Driver Tracker',
  driver_payouts: 'SuprahPay driver payouts',
  security_module: 'the Security module',
};

export const ALL_PLAN_FEATURES = Object.keys(PLAN_FEATURE_MIN_TIER) as PlanFeature[];

/** Whether a plan includes a feature. Suprah Origin and Premium Ultra include everything. */
export function tierIncludes(tier: SubscriptionTier | null | undefined, feature: PlanFeature): boolean {
  const rank = TIER_RANK[(tier ?? 'suprah_go') as SubscriptionTier] ?? 0;
  return rank >= TIER_RANK[PLAN_FEATURE_MIN_TIER[feature]];
}

/** The features a plan doesn't include. */
export function lockedFeaturesFor(tier: SubscriptionTier | null | undefined): PlanFeature[] {
  return ALL_PLAN_FEATURES.filter((feature) => !tierIncludes(tier, feature));
}

/** Which sign-in a module's routes use (their own checks run again, unchanged, to know the dealership). */
export type SignInKind = 'site' | 'crm';

export interface GatedRoute {
  /** The module's path in the shared route list (after /api). */
  prefix: string;
  signIn: SignInKind;
  feature: PlanFeature;
  /** Only these paths inside the module (start of the path, or a pattern); all of it when left out. */
  paths?: Array<string | RegExp>;
  /** Only these methods; all when left out. */
  methods?: string[];
}

/**
 * The modules (or parts of them) each feature locks. Anything not listed is
 * never locked. Requests without a staff sign-in (public pages, webhooks,
 * the passkey and key sign-in steps) pass through to the module's own checks.
 */
export const PLAN_GATED_ROUTES: GatedRoute[] = [
  // Transportation: loads, dispatch chat and driver requests. Customers'
  // shipping quotes stay readable; only turning one into a load is locked.
  { prefix: '/loads', signIn: 'site', feature: 'transportation' },
  { prefix: '/dispatch-channels', signIn: 'site', feature: 'transportation' },
  { prefix: '/driver-requests', signIn: 'site', feature: 'transportation' },
  { prefix: '/quotes', signIn: 'site', feature: 'transportation', methods: ['POST'], paths: [/^\/[^/]+\/convert-to-load(?:\/|$)/] },
  { prefix: '/driver-tracking', signIn: 'site', feature: 'driver_tracker' },
  { prefix: '/driver-payouts', signIn: 'site', feature: 'driver_payouts' },
  // Calls (not conversations or texts), call recordings, phone numbers, IVR.
  {
    prefix: '/crm/communications',
    signIn: 'crm',
    feature: 'calling',
    paths: ['/calls', '/rtc', '/recordings', '/recording-', '/ivr-configs'],
  },
  { prefix: '/crm/phone-numbers', signIn: 'crm', feature: 'calling' },
  { prefix: '/crm/my-call-phone', signIn: 'crm', feature: 'calling' },
  { prefix: '/customer-call', signIn: 'crm', feature: 'calling' },
  { prefix: '/crm/sms-campaigns', signIn: 'crm', feature: 'sms_campaigns' },
  // Every Autrix AI tool.
  { prefix: '/supraleo', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-agent-tasks', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-coaching', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-modes', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-shadow-drafts', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-training', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/knowledge-base', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/communications', signIn: 'crm', feature: 'autrix_ai', paths: [/^\/leads\/[^/]+\/ai-(?:pause|resume)(?:\/|$)/] },
  { prefix: '/mail', signIn: 'crm', feature: 'suprah_mail' },
  { prefix: '/team-pulse', signIn: 'site', feature: 'team_pulse_leaderboard', paths: ['/leaderboard'] },
  { prefix: '/team-pulse', signIn: 'site', feature: 'team_pulse_pro', paths: ['/performance'] },
  { prefix: '/deal-board', signIn: 'site', feature: 'team_pulse_pro' },
  { prefix: '/schedules', signIn: 'site', feature: 'team_pulse_pro' },
  // Passkeys and keys: setting them up is locked; signing in with them never is.
  { prefix: '/crm/biometric', signIn: 'crm', feature: 'security_module' },
];

/** Whether a request inside a module (path after the module's prefix) is one this entry locks. */
export function routeMatches(entry: GatedRoute, method: string, path: string): boolean {
  if (entry.methods && !entry.methods.includes(method.toUpperCase())) return false;
  if (!entry.paths) return true;
  const clean = path.split('?')[0] || '/';
  return entry.paths.some((p) =>
    typeof p === 'string' ? clean === p || clean.startsWith(p.endsWith('-') ? p : `${p}/`) || clean.startsWith(`${p}?`) : p.test(clean),
  );
}

/** The plan's seats and locations (null = unlimited). */
export interface PlanCounts {
  seats: number | null;
  locations: number | null;
}
