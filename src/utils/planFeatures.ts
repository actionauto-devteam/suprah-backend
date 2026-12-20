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
 * Premium. Creating new loads starts at Premium Pro (2026-11-28): below it,
 * staff can't create a load or turn a quote into one, but everything for loads
 * already made keeps working (viewing, tracking, Driver Tracker, delivery,
 * paying the driver), so nothing in progress gets stuck. Customers' shipping
 * quote requests still reach the dealership and can be answered.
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
  transportation: 'creating new loads',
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
  /** Paths inside the module that are never locked, even when the rest is. */
  except?: Array<string | RegExp>;
}

/**
 * The modules (or parts of them) each feature locks. Anything not listed is
 * never locked. Requests without a staff sign-in (public pages, webhooks,
 * the passkey and key sign-in steps) pass through to the module's own checks.
 */
export const PLAN_GATED_ROUTES: GatedRoute[] = [
  // New loads only: creating a load, and turning a customer's quote into one.
  { prefix: '/loads', signIn: 'site', feature: 'transportation', methods: ['POST'], paths: [/^\/?$/] },
  { prefix: '/quotes', signIn: 'site', feature: 'transportation', methods: ['POST'], paths: [/^\/[^/]+\/convert-to-load(?:\/|$)/] },
  // Calls (not conversations or texts), call recordings, phone numbers, IVR.
  {
    prefix: '/crm/communications',
    signIn: 'crm',
    feature: 'calling',
    paths: ['/calls', '/rtc', '/recordings', '/recording-', '/ivr-configs'],
    // The lists of active and ringing calls only read (pages check them every
    // few seconds); answering, claiming and dialing stay locked (2026-11-28).
    except: ['/calls/active', '/calls/ringing'],
  },
  { prefix: '/crm/phone-numbers', signIn: 'crm', feature: 'calling' },
  // Customers calling their dealership through the app is a customer feature,
  // so it stays open on every plan, for both sides (2026-11-28).
  { prefix: '/crm/sms-campaigns', signIn: 'crm', feature: 'sms_campaigns' },
  // Every Autrix AI tool.
  // Its reminders feed the CRM dashboard on every plan (calendar, feeds, team chat), so they stay open.
  { prefix: '/supraleo', signIn: 'crm', feature: 'autrix_ai', except: ['/reminders'] },
  { prefix: '/crm/ai-agent-tasks', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-coaching', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-modes', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-sales-rep', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-shadow-drafts', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/ai-training', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/knowledge-base', signIn: 'crm', feature: 'autrix_ai' },
  { prefix: '/crm/communications', signIn: 'crm', feature: 'autrix_ai', paths: [/^\/leads\/[^/]+\/ai-(?:pause|resume)(?:\/|$)/] },
  // AI tools inside Leads, the website chat and Suprah Meet (2026-11-29): an AI
  // reply draft, a new AI summary, pausing or resuming the AI on email and the
  // website chat, and a meeting's AI summary. Reading a saved summary stays open.
  {
    prefix: '/leads',
    signIn: 'crm',
    feature: 'autrix_ai',
    methods: ['POST'],
    paths: [/^\/[^/]+\/ai-draft\/?$/, /^\/[^/]+\/ai-summary\/regenerate\/?$/, /^\/[^/]+\/ai-(?:pause|resume)\/?$/],
  },
  { prefix: '/crm/webchat', signIn: 'crm', feature: 'autrix_ai', methods: ['POST'], paths: [/^\/leads\/[^/]+\/ai-(?:pause|resume)\/?$/] },
  { prefix: '/crm/meet', signIn: 'crm', feature: 'autrix_ai', methods: ['POST'], paths: [/^\/meetings\/[^/]+\/ai\/process\/?$/] },
  { prefix: '/mail', signIn: 'crm', feature: 'suprah_mail' },
  { prefix: '/team-pulse', signIn: 'site', feature: 'team_pulse_leaderboard', paths: ['/leaderboard'] },
  { prefix: '/team-pulse', signIn: 'site', feature: 'team_pulse_pro', paths: ['/performance'] },
  { prefix: '/deal-board', signIn: 'site', feature: 'team_pulse_pro' },
  { prefix: '/schedules', signIn: 'site', feature: 'team_pulse_pro' },
  // Passkeys and keys: setting them up is locked; signing in with them never is.
  { prefix: '/crm/biometric', signIn: 'crm', feature: 'security_module', except: ['/auth', '/ssh/challenge', '/ssh/verify'] },
];

/** Whether a request inside a module (path after the module's prefix) is one this entry locks. */
export function routeMatches(entry: GatedRoute, method: string, path: string): boolean {
  if (entry.methods && !entry.methods.includes(method.toUpperCase())) return false;
  const clean = path.split('?')[0] || '/';
  const hit = (p: string | RegExp) =>
    typeof p === 'string' ? clean === p || clean.startsWith(p.endsWith('-') ? p : `${p}/`) : p.test(clean);
  if (entry.except?.some(hit)) return false;
  if (!entry.paths) return true;
  return entry.paths.some(hit);
}

/** The plan's seats and locations (null = unlimited). */
export interface PlanCounts {
  seats: number | null;
  locations: number | null;
}
