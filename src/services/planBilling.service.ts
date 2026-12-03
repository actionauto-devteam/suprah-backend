/**
 * Dealership plans paid by card through Stripe (Phase 1, decisions of
 * 2026-11-27):
 *
 * - The dealership's owner and admins buy, change or cancel its plan. Super
 *   admins still set plans by hand in Admin (for example Suprah Origin), but
 *   not over a plan the dealership pays for by card.
 * - Plans renew every month on the saved card (kept by Stripe, never by
 *   Suprah) until cancelled. Prices are fixed in the app (config/subscriptionTiers).
 * - Upgrades start now and charge the difference for the rest of the month.
 *   Downgrades, and Suprah Go after a cancel, start when the paid month ends.
 * - A failed monthly payment keeps the plan while Stripe tries again; after
 *   about two weeks of failures the plan ends and the dealership is on Suprah Go.
 * - The plan only changes on what Stripe itself reports (its signed messages,
 *   or Suprah's server asking Stripe), never on what a browser sends back.
 * - Plan money is Suprah's: it never goes through dealership payouts.
 * - Buying and changing plans online stays off until a super admin turns it
 *   on in Admin, SuprahPay (2026-11-28); plans already paid by card keep working.
 */
import Stripe from 'stripe';
import mongoose from 'mongoose';
import config from '../config';
import Organization, { SubscriptionTier } from '../models/Organization.model';
import AuditLog from '../models/AuditLog.model';
import SystemConfig from '../models/SystemConfig.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { notifyOrgAdmins } from '../utils/safeNotification';
import { SUPRAHPAY_PAGE_NOTE, suprahPayPageBranding } from '../utils/paymentBranding';
import { SUPRAH_ISSUER_NAME } from '../utils/loadBilling';
import { isLocalServerOnLiveDatabase } from '../utils/localServer';
import {
  PAID_TIERS,
  TIER_IDS,
  TIER_LABELS,
  TIER_PRICES,
  TIER_RANK,
  TIER_SEAT_LIMITS,
  isPaidTier,
  isPurchasableTier,
  isValidTier,
} from '../config/subscriptionTiers';
import { notifySuperAdmins } from './dealershipPayouts.service';
import { downgradeProblem, forgetOrgTier, planLimitsView } from './planLimits.service';

const stripe = new Stripe(config.stripe.secretKey, { apiVersion: '2026-02-25.clover' });

/** Marks Suprah's plan payments in Stripe (checkout pages, subscriptions, prices). */
export const PLAN_KIND = 'suprah_plan';
/** How long Stripe keeps a plan payment page open (Stripe's shortest is 30 minutes). */
const CHECKOUT_MINUTES = 31;
/** A failed monthly payment is retried for about two weeks, then the plan ends (2026-11-27). */
export const FAILED_PAYMENT_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
/** The Subscription page checks the plan with Stripe at most this often (renewals, cancels). */
const SYNC_EVERY_MS = 10 * 60 * 1000;
const STRIPE_SESSION_ID = /^cs_[A-Za-z0-9_]{1,200}$/;

const PLAN_FIELDS = [
  'stripeCustomerId',
  'stripeSubscriptionId',
  'currentPeriodEnd',
  'cancelAtPeriodEnd',
  'scheduledTier',
  'scheduledAt',
  'failedAt',
  'cardBrand',
  'cardLast4',
  'checkoutSessionId',
  'checkoutTier',
  'checkoutStartedAt',
  'syncedAt',
]
  .map((field) => `+planBilling.${field}`)
  .join(' ');
/** The dealership's plan with its card-plan details (named one by one: never "planBilling" with them). */
export const ORG_PLAN_SELECT = `name ownerId subscription.tier subscription.status subscription.seatLimit ${PLAN_FIELDS}`;

const APP_URL = (
  process.env.CUSTOMER_APP_URL ||
  process.env.CLIENT_URL ||
  process.env.FRONTEND_URL ||
  'http://localhost:3000'
).replace(/\/+$/, '');

const dollars = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateText = (d: Date) =>
  d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Denver' });
const idOf = (value: unknown): string | null =>
  typeof value === 'string' ? value : value && typeof value === 'object' && 'id' in value ? String((value as { id: unknown }).id) : null;

type PlanOrg = {
  _id: mongoose.Types.ObjectId;
  name?: string;
  ownerId?: unknown;
  subscription?: { tier?: SubscriptionTier; status?: string; seatLimit?: number | null };
  planBilling?: {
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    currentPeriodEnd?: Date;
    cancelAtPeriodEnd?: boolean;
    scheduledTier?: SubscriptionTier;
    scheduledAt?: Date;
    failedAt?: Date;
    cardBrand?: string;
    cardLast4?: string;
    checkoutSessionId?: string;
    checkoutTier?: SubscriptionTier;
    checkoutStartedAt?: Date;
    syncedAt?: Date;
  };
};

async function planOrg(orgId: unknown): Promise<PlanOrg> {
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(400, 'Choose a dealership first.');
  const org = await Organization.findById(orgId).select(ORG_PLAN_SELECT).lean<PlanOrg>();
  if (!org) throw new ApiError(404, "Your dealership couldn't be found.");
  return org;
}

const currentTierOf = (org: PlanOrg): SubscriptionTier =>
  isValidTier(org.subscription?.tier) ? (org.subscription!.tier as SubscriptionTier) : 'suprah_go';

/** Who may buy, change or cancel the plan: the dealership's owner and its admins (not Suprah's super admins). */
export function canManagePlan(
  user: { _id?: unknown; role?: string | null } | null | undefined,
  orgRole: string | null | undefined,
  org: { ownerId?: unknown } | null | undefined,
): boolean {
  if (!user || user.role === 'super_admin') return false;
  if (orgRole === 'admin' || user.role === 'admin') return true;
  return !!org?.ownerId && String(org.ownerId) === String(user._id);
}

// ─── Stripe's plan prices (fixed in the app) ──────────────────────────────────

const priceIds = new Map<SubscriptionTier, string>();
const lookupKeyFor = (tier: SubscriptionTier) => `suprah_plan_${tier}_usd_${Math.round(TIER_PRICES[tier] * 100)}_monthly`;

/**
 * Stripe's monthly price for a paid plan, made the first time it's needed
 * (one product per plan, one price per amount). A changed price in the app
 * makes a new Stripe price; each dealership moves to it at its next change.
 */
export async function planPriceId(tier: SubscriptionTier): Promise<string> {
  if (!isPaidTier(tier)) throw new ApiError(400, 'Choose one of the paid plans.');
  const known = priceIds.get(tier);
  if (known) return known;
  const lookupKey = lookupKeyFor(tier);
  const found = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
  let price = found.data[0];
  if (!price) {
    const productId = `suprah_plan_${tier}`;
    try {
      await stripe.products.retrieve(productId);
    } catch (error: any) {
      if (error?.code !== 'resource_missing') throw error;
      try {
        await stripe.products.create({ id: productId, name: TIER_LABELS[tier], metadata: { kind: PLAN_KIND, tier } });
      } catch (createError: any) {
        // Made by another server a moment ago.
        if (createError?.code !== 'resource_already_exists') throw createError;
      }
    }
    try {
      price = await stripe.prices.create({
        product: productId,
        currency: 'usd',
        unit_amount: Math.round(TIER_PRICES[tier] * 100),
        recurring: { interval: 'month' },
        lookup_key: lookupKey,
        nickname: `${TIER_LABELS[tier]} monthly`,
        metadata: { kind: PLAN_KIND, tier },
      });
    } catch (error) {
      // Another server made it a moment ago: use that one.
      const again = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
      if (!again.data[0]) throw error;
      price = again.data[0];
    }
  }
  priceIds.set(tier, price.id);
  return price.id;
}

/** The plan a Stripe subscription is for (from its price), or null when it isn't one of Suprah's paid plans. */
export function tierOfSubscription(sub: Pick<Stripe.Subscription, 'items' | 'metadata'>): SubscriptionTier | null {
  const price = sub.items?.data?.[0]?.price;
  const tier = price?.metadata?.tier ?? sub.metadata?.tier;
  return isPaidTier(tier) ? tier : null;
}

/** When the subscription's paid month ends. */
export function periodEndOf(sub: Pick<Stripe.Subscription, 'items'>): Date | null {
  const end = sub.items?.data?.[0]?.current_period_end;
  return typeof end === 'number' && end > 0 ? new Date(end * 1000) : null;
}

/** The card's brand and last 4 digits, as database changes on the plan record. */
function cardOf(sub: Stripe.Subscription): Record<string, string> {
  const method = sub.default_payment_method;
  if (method && typeof method === 'object' && method.card) {
    return {
      'planBilling.cardBrand': String(method.card.brand || '').slice(0, 40),
      'planBilling.cardLast4': String(method.card.last4 || '').slice(0, 4),
    };
  }
  return {};
}

function stripeError(error: any): boolean {
  return !!error && typeof error === 'object' && typeof error.type === 'string' && error.type.startsWith('Stripe');
}

// ─── Online plan buying (2026-11-28) ──────────────────────────────────────────

/**
 * Whether dealership owners and admins can buy, upgrade or downgrade a plan by
 * card. A super admin turns it on in Admin, SuprahPay once Stripe payments
 * have been tested; until then (nothing saved, or anything but "on") it is
 * off. Off never touches a plan already paid by card: Stripe's messages are
 * still handled, a payment page already paid still gives the plan, and the
 * owner or an admin can still cancel it, undo a cancel or update the card.
 */
export const PLAN_BUYING_CONFIG_KEY = 'plan_buying';
export const PLAN_BUYING_CLOSED_MESSAGE =
  "Buying or changing plans online isn't open yet. To change your dealership's plan, contact Suprah AI support at support@suprahai.com.";

// Read once and kept briefly, so each page visit doesn't look it up. A change
// made on another server shows here within this time.
const BUYING_CACHE_MS = 30_000;
let buyingCache: { open: boolean; at: number } | null = null;

export function clearPlanBuyingCache() {
  buyingCache = null;
}

/**
 * Testing on a developer's computer only (never in production): buying on
 * without saving the switch, because local testing uses the live database.
 * PLAN_BUYING_TEST_OPEN = "true".
 */
function testBuyingOpen(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  return (process.env.PLAN_BUYING_TEST_OPEN ?? '').trim().toLowerCase() === 'true';
}

/** Whether plans can be bought or changed online right now. */
export async function planBuyingOpen(): Promise<boolean> {
  if (testBuyingOpen()) return true;
  return savedPlanBuyingOpen();
}

/** The super admins' saved switch (what Admin shows), without the computer-only test switch. */
export async function savedPlanBuyingOpen(): Promise<boolean> {
  if (buyingCache && Date.now() - buyingCache.at < BUYING_CACHE_MS) return buyingCache.open;
  const doc = await SystemConfig.findOne({ key: PLAN_BUYING_CONFIG_KEY }).select('value').lean();
  const value = (doc as { value?: unknown } | null)?.value;
  const open = !!value && typeof value === 'object' && (value as { open?: unknown }).open === true;
  buyingCache = { open, at: Date.now() };
  return open;
}

async function requirePlanBuyingOpen() {
  if (!(await planBuyingOpen())) throw new ApiError(403, PLAN_BUYING_CLOSED_MESSAGE);
}

/** A super admin turns online plan buying on or off (kept in the audit history). */
export async function savePlanBuying(rawOpen: unknown, actorId: string): Promise<boolean> {
  if (typeof rawOpen !== 'boolean') throw new ApiError(400, 'Choose whether online plan buying is on or off.');
  clearPlanBuyingCache();
  const before = await savedPlanBuyingOpen();
  await SystemConfig.findOneAndUpdate(
    { key: PLAN_BUYING_CONFIG_KEY },
    {
      $set: {
        value: { open: rawOpen, setAt: new Date().toISOString() },
        description: 'Plans: whether dealership owners and admins can buy or change plans by card (super admins)',
      },
    },
    { upsert: true, new: true },
  );
  buyingCache = { open: rawOpen, at: Date.now() };
  if (before !== rawOpen) {
    Promise.resolve(
      AuditLog.create({
        entityType: 'System',
        entityId: PLAN_BUYING_CONFIG_KEY,
        action: 'UPDATE',
        reason: rawOpen ? 'Online plan buying turned on' : 'Online plan buying turned off',
        ...(mongoose.isValidObjectId(actorId) ? { performedBy: actorId } : {}),
        changes: { before, after: rawOpen },
      }),
    ).catch(() => undefined);
  }
  return rawOpen;
}

// ─── What the Subscription page shows ─────────────────────────────────────────

export interface PlanView {
  tier: SubscriptionTier;
  tierName: string;
  status: string;
  seatLimit: number | null;
  /** Paid by card through Stripe (renews monthly). */
  billedByCard: boolean;
  renewsAt: string | null;
  /** Cancelled: the plan ends then and the dealership moves to Suprah Go. */
  endsAt: string | null;
  scheduledTier: SubscriptionTier | null;
  scheduledAt: string | null;
  paymentFailedAt: string | null;
  /** The card's brand and last 4 digits, for the owner and admins only. */
  card: { brand: string; last4: string } | null;
  canManage: boolean;
  /** Online plan buying is on (a super admin's switch, 2026-11-28). */
  buyingOpen: boolean;
  plans: Array<{ id: SubscriptionTier; name: string; price: number; seatLimit: number | null; purchasable: boolean }>;
}

export function planViewOf(org: PlanOrg, canManage: boolean, buyingOpen = false): PlanView {
  const tier = currentTierOf(org);
  const billing = org.planBilling ?? {};
  const billedByCard = !!billing.stripeSubscriptionId;
  const periodEnd = billing.currentPeriodEnd ? new Date(billing.currentPeriodEnd).toISOString() : null;
  return {
    tier,
    tierName: TIER_LABELS[tier],
    status: String(org.subscription?.status || 'active'),
    seatLimit: org.subscription?.seatLimit ?? TIER_SEAT_LIMITS[tier],
    billedByCard,
    renewsAt: billedByCard && !billing.cancelAtPeriodEnd ? periodEnd : null,
    endsAt: billedByCard && billing.cancelAtPeriodEnd ? periodEnd : null,
    scheduledTier: billedByCard && billing.scheduledTier ? billing.scheduledTier : null,
    scheduledAt: billedByCard && billing.scheduledAt ? new Date(billing.scheduledAt).toISOString() : null,
    paymentFailedAt: billedByCard && billing.failedAt ? new Date(billing.failedAt).toISOString() : null,
    card: canManage && billing.cardLast4 ? { brand: billing.cardBrand || 'card', last4: billing.cardLast4 } : null,
    canManage,
    buyingOpen,
    plans: TIER_IDS.filter((id) => isPurchasableTier(id)).map((id) => ({
      id,
      name: TIER_LABELS[id],
      price: TIER_PRICES[id],
      seatLimit: TIER_SEAT_LIMITS[id],
      purchasable: true,
    })),
  };
}

/** Seats and locations in use, and what the plan locks (2026-11-27, Phase 2a). */
export type PlanViewWithLimits = PlanView & { limits: Awaited<ReturnType<typeof planLimitsView>> | null };

/** The plan as the Subscription page shows it, checked with Stripe first when it's due. */
export async function getPlanView(orgId: unknown, canManage: (org: PlanOrg) => boolean): Promise<PlanViewWithLimits> {
  let org = await planOrg(orgId);
  if (org.planBilling?.stripeSubscriptionId) {
    try {
      if (await syncPlan(org._id)) org = await planOrg(orgId);
    } catch (error) {
      // The page still shows what Suprah knows; the next visit tries again.
      logger.warn({ organizationId: String(org._id), err: (error as Error)?.message }, 'Plan check with Stripe failed');
    }
  }
  let buyingOpen = false;
  try {
    buyingOpen = await planBuyingOpen();
  } catch {
    // Shown as off; the server checks again before any purchase.
  }
  const view = planViewOf(org, canManage(org), buyingOpen);
  let limits: PlanViewWithLimits['limits'] = null;
  try {
    limits = await planLimitsView(String(org._id), view.tier);
  } catch (error) {
    // The plan still shows; the counts come back on the next visit.
    logger.warn({ organizationId: String(org._id), err: (error as Error)?.message }, 'Plan limits could not be counted');
  }
  return { ...view, limits };
}

// ─── Records ──────────────────────────────────────────────────────────────────

/**
 * The audit history (who, when, from and to). Changes Stripe reports
 * (renewals, failed payments, a plan ending) have no person: "by" says Stripe.
 * Never fails the change itself.
 */
function recordPlanChange(orgId: unknown, performedBy: string | null, reason: string, changes: Record<string, unknown>) {
  const byPerson = !!performedBy && mongoose.isValidObjectId(performedBy);
  Promise.resolve(AuditLog.create({
    entityType: 'Organization',
    entityId: String(orgId),
    organizationId: String(orgId),
    action: 'UPDATE',
    reason,
    ...(byPerson ? { performedBy } : {}),
    changes: { ...changes, by: byPerson ? 'user' : 'Stripe' },
  })).catch(() => undefined);
}

/** The plan's fields as one set of database changes (never replacing the whole plan record). */
function planTierSet(tier: SubscriptionTier, now: Date, updatedBy?: string) {
  return {
    'subscription.tier': tier,
    'subscription.status': 'active',
    'subscription.seatLimit': TIER_SEAT_LIMITS[tier],
    'subscription.startedAt': now,
    'subscription.updatedAt': now,
    ...(updatedBy && mongoose.isValidObjectId(updatedBy) ? { 'subscription.updatedBy': updatedBy } : {}),
  };
}

// ─── Buying a plan: Stripe's payment page ─────────────────────────────────────

/** The dealership owner's email: Stripe's plan receipts and failed-payment emails go there (2026-11-27). */
async function ownerEmailOf(org: PlanOrg): Promise<string> {
  if (!mongoose.isValidObjectId(org.ownerId)) return '';
  const owner = await User.findById(org.ownerId).select('email').lean<{ email?: string }>();
  return String(owner?.email || '').trim().toLowerCase();
}

/**
 * The dealership's Stripe customer for plans, with the owner's email (or,
 * when there's no owner account, the email of the person paying).
 */
async function planCustomerFor(org: PlanOrg, payerEmail: string): Promise<string> {
  const known = org.planBilling?.stripeCustomerId;
  const email = (await ownerEmailOf(org)) || payerEmail;
  if (known) {
    try {
      const customer = await stripe.customers.retrieve(known);
      if (!(customer as Stripe.DeletedCustomer).deleted) {
        // A new owner gets the emails from now on.
        if (email && (customer as Stripe.Customer).email !== email) {
          try {
            await stripe.customers.update(known, { email });
          } catch { /* the emails go to the earlier address until the next try */ }
        }
        return known;
      }
    } catch (error: any) {
      // Made under another Stripe account: a new one is made below.
      if (error?.code !== 'resource_missing') throw error;
    }
  }
  const customer = await stripe.customers.create(
    {
      name: String(org.name || 'Dealership').slice(0, 200),
      ...(email ? { email } : {}),
      metadata: { organizationId: String(org._id), kind: PLAN_KIND },
    },
    // Two admins at the same moment get the same Stripe customer.
    { idempotencyKey: `suprah-plan-customer-${String(org._id)}-${known ?? 'new'}` },
  );
  await Organization.updateOne({ _id: org._id }, { $set: { 'planBilling.stripeCustomerId': customer.id } });
  return customer.id;
}

/**
 * The dealership's earlier plan payment page: one that was paid gives the
 * dealership its plan (once); one still open is closed. So a plan can never be
 * bought twice. Returns what was found.
 */
async function settleEarlierPlanCheckout(org: PlanOrg): Promise<'paid' | 'closed' | 'none'> {
  const sessionId = org.planBilling?.checkoutSessionId;
  if (!sessionId) return 'none';
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error: any) {
    if (error?.code !== 'resource_missing') throw error;
    await clearCheckout(org._id, sessionId);
    return 'none';
  }
  if (session.status === 'open') {
    try {
      session = await stripe.checkout.sessions.expire(session.id);
    } catch {
      // It may have been paid at this very moment: look again.
      session = await stripe.checkout.sessions.retrieve(session.id);
    }
  }
  if (session.status === 'complete') {
    if ((await applyPaidCheckout(session)) !== 'ignored') return 'paid';
  }
  if (session.status === 'open') {
    throw new ApiError(409, 'The earlier payment page for a plan is still open. Please try again in a moment.');
  }
  await clearCheckout(org._id, session.id);
  return 'closed';
}

async function clearCheckout(orgId: unknown, sessionId: string) {
  await Organization.updateOne(
    { _id: orgId, 'planBilling.checkoutSessionId': sessionId },
    { $unset: { 'planBilling.checkoutSessionId': '', 'planBilling.checkoutTier': '', 'planBilling.checkoutStartedAt': '' } },
  );
}

/**
 * Opens Stripe's payment page for a dealership without a card plan (on Suprah
 * Go, or on a plan a super admin set by hand). Stripe shows Suprah AI's name:
 * Suprah sells the plan.
 */
export async function startPlanCheckout(orgId: unknown, tierInput: unknown, user: { _id?: unknown; email?: string }) {
  await requirePlanBuyingOpen();
  if (!isPaidTier(tierInput)) throw new ApiError(400, 'Choose one of the paid plans: Suprah Premium, Premium Pro or Premium Ultra.');
  const tier = tierInput;
  let org = await planOrg(orgId);
  const current = currentTierOf(org);
  if (current === 'suprah_origin') {
    throw new ApiError(409, 'Your dealership is on Suprah Origin, which Suprah sets. Contact Suprah AI support to change it.');
  }
  if (org.planBilling?.stripeSubscriptionId) {
    throw new ApiError(409, 'Your dealership already pays for a plan by card. Choose the plan you want and confirm the change instead.');
  }
  // The same plan is allowed: one Suprah set by hand (for example a trial) is
  // then paid for by card from now on (2026-11-27).
  if (TIER_RANK[tier] < TIER_RANK[current]) {
    const tooMany = await downgradeProblem(String(org._id), tier);
    if (tooMany) throw new ApiError(409, tooMany);
  }

  // An earlier payment page: if it was paid the plan is already applied; an open one is closed.
  if ((await settleEarlierPlanCheckout(org)) === 'paid') {
    throw new ApiError(409, 'Your plan was just paid. Refresh the page to see it.');
  }
  org = await planOrg(orgId);
  const lockSeen = org.planBilling?.checkoutSessionId ?? null;
  const startedAt = new Date();
  // One plan payment page at a time per dealership, even with two admins at once.
  const claimed = await Organization.findOneAndUpdate(
    {
      _id: org._id,
      'planBilling.checkoutSessionId': lockSeen,
      'planBilling.stripeSubscriptionId': { $in: [null] },
    },
    { $set: { 'planBilling.checkoutSessionId': 'opening', 'planBilling.checkoutTier': tier, 'planBilling.checkoutStartedAt': startedAt } },
    { new: true },
  );
  if (!claimed) {
    throw new ApiError(409, 'Someone at your dealership started paying for a plan a moment ago. Refresh the page and try again.');
  }

  try {
    const [customer, price] = await Promise.all([planCustomerFor(org, String(user.email || '').toLowerCase()), planPriceId(tier)]);
    const metadata = { kind: PLAN_KIND, organizationId: String(org._id), tier, userId: String(user._id ?? '') };
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: 'subscription',
      customer,
      client_reference_id: String(org._id),
      line_items: [{ price, quantity: 1 }],
      // Cards only, with Apple Pay and Google Pay (2026-11-21); not Stripe's Link wallet.
      payment_method_types: ['card'],
      wallet_options: { link: { display: 'never' } },
      branding_settings: suprahPayPageBranding(SUPRAH_ISSUER_NAME),
      custom_text: {
        submit: {
          message: `Renews every month at ${dollars(TIER_PRICES[tier])} until you cancel from Suprah's Subscription page. ${SUPRAHPAY_PAGE_NOTE}`,
        },
      },
      subscription_data: {
        description: `${TIER_LABELS[tier]} for ${String(org.name || 'your dealership')}`.slice(0, 500),
        metadata,
      },
      metadata,
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60,
      success_url: `${APP_URL}/subscription?plan_checkout={CHECKOUT_SESSION_ID}`,
      // Coming back without paying leaves the plan as it was.
      cancel_url: `${APP_URL}/subscription?plan_checkout=left`,
    };
    let session: Stripe.Checkout.Session | null = null;
    let useLook = true;
    let useWallet = true;
    while (!session) {
      const attempt: Stripe.Checkout.SessionCreateParams = { ...params };
      if (!useLook) {
        delete attempt.branding_settings;
        delete attempt.custom_text;
      }
      if (!useWallet) delete attempt.wallet_options;
      try {
        session = await stripe.checkout.sessions.create(attempt);
      } catch (error: any) {
        // The look and the cards-only setting are nice-to-haves: never stop a payment over them.
        const refused = String(error?.param || error?.message || '');
        if (useLook && /branding_settings|custom_text/i.test(refused)) useLook = false;
        else if (useWallet && /wallet_options/i.test(refused)) useWallet = false;
        else throw error;
        logger.warn({ organizationId: String(org._id), param: error?.param }, 'Stripe refused a plan page setting; opened without it');
      }
    }
    await Organization.updateOne(
      { _id: org._id, 'planBilling.checkoutSessionId': 'opening', 'planBilling.checkoutStartedAt': startedAt },
      { $set: { 'planBilling.checkoutSessionId': session.id } },
    );
    logger.info({ organizationId: String(org._id), tier }, 'Plan payment page opened');
    return { url: session.url };
  } catch (error) {
    await Organization.updateOne(
      { _id: org._id, 'planBilling.checkoutSessionId': 'opening', 'planBilling.checkoutStartedAt': startedAt },
      { $unset: { 'planBilling.checkoutSessionId': '', 'planBilling.checkoutTier': '', 'planBilling.checkoutStartedAt': '' } },
    );
    if (error instanceof ApiError) throw error;
    logger.error({ organizationId: String(org._id), err: stripeError(error) ? (error as any).code : (error as Error)?.message }, 'Plan payment page failed');
    throw new ApiError(502, "Stripe's payment page couldn't be opened. Please try again in a moment.");
  }
}

/**
 * A plan payment page Stripe reports as complete and paid: the dealership gets
 * the plan. Safe to run more than once (Stripe's message and the person coming
 * back can both arrive): only the first applies it and tells the admins.
 */
export async function applyPaidCheckout(session: Stripe.Checkout.Session): Promise<'applied' | 'already' | 'ignored'> {
  if (session.mode !== 'subscription' || session.metadata?.kind !== PLAN_KIND) return 'ignored';
  if (session.status !== 'complete') return 'ignored';
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') return 'ignored';
  const orgId = session.metadata?.organizationId;
  const subId = idOf(session.subscription);
  if (!mongoose.isValidObjectId(orgId) || !subId) return 'ignored';

  const sub = await stripe.subscriptions.retrieve(subId, { expand: ['default_payment_method'] });
  const tier = tierOfSubscription(sub);
  if (!tier) {
    logger.warn({ organizationId: orgId }, 'Plan payment page paid for an unknown plan');
    return 'ignored';
  }
  const org = await planOrg(orgId);
  if (org.planBilling?.stripeSubscriptionId === subId) {
    await clearCheckout(org._id, session.id);
    return 'already';
  }

  const now = new Date();
  const updatedBy = session.metadata?.userId;
  const updated = await Organization.findOneAndUpdate(
    { _id: org._id, 'planBilling.stripeSubscriptionId': { $in: [null] } },
    {
      $set: {
        ...planTierSet(tier, now, updatedBy),
        'planBilling.stripeSubscriptionId': subId,
        ...(idOf(sub.customer) ? { 'planBilling.stripeCustomerId': idOf(sub.customer) } : {}),
        'planBilling.currentPeriodEnd': periodEndOf(sub),
        'planBilling.cancelAtPeriodEnd': false,
        'planBilling.syncedAt': now,
        ...cardOf(sub),
      },
      $unset: {
        'planBilling.checkoutSessionId': '',
        'planBilling.checkoutTier': '',
        'planBilling.checkoutStartedAt': '',
        'planBilling.scheduledTier': '',
        'planBilling.scheduledAt': '',
        'planBilling.failedAt': '',
      },
    },
    { new: true },
  );
  if (!updated) {
    const now2 = await planOrg(orgId);
    if (now2.planBilling?.stripeSubscriptionId === subId) return 'already';
    // A second card plan for the same dealership: never two. The newer one
    // is stopped so it never renews, and Suprah's super admins refund it.
    try {
      await stripe.subscriptions.cancel(subId);
    } catch { /* told below either way */ }
    await notifySuperAdmins(
      'Dealership paid for a second plan',
      `${String(org.name || 'A dealership')} paid for ${TIER_LABELS[tier]} while it already had a card plan. The newer plan was stopped; refund its payment in Stripe's dashboard.`,
    );
    return 'ignored';
  }

  forgetOrgTier(org._id);
  recordPlanChange(org._id, updatedBy ?? null, 'Plan bought by card', {
    from: currentTierOf(org),
    to: tier,
    amount: TIER_PRICES[tier],
  });
  const renews = periodEndOf(sub);
  await notifyOrgAdmins(
    String(org._id),
    'general',
    'Plan updated',
    `Your dealership is now on ${TIER_LABELS[tier]}. It renews every month at ${dollars(TIER_PRICES[tier])}${renews ? `, next on ${dateText(renews)}` : ''}, until you cancel.`,
    { route: '/subscription' },
  );
  logger.info({ organizationId: String(org._id), tier }, 'Plan bought by card');
  return 'applied';
}

export type CheckoutResult = 'succeeded' | 'processing' | 'not_paid';

/** What the person coming back from Stripe sees: paid, still being processed, or not paid. */
export async function planCheckoutResult(orgId: unknown, sessionIdInput: unknown): Promise<CheckoutResult> {
  if (typeof sessionIdInput !== 'string' || !STRIPE_SESSION_ID.test(sessionIdInput)) {
    throw new ApiError(404, "That payment couldn't be found.");
  }
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionIdInput);
  } catch (error: any) {
    if (error?.code === 'resource_missing') throw new ApiError(404, "That payment couldn't be found.");
    throw error;
  }
  // Only the dealership's own plan payment.
  if (session.metadata?.kind !== PLAN_KIND || session.metadata?.organizationId !== String(orgId)) {
    throw new ApiError(404, "That payment couldn't be found.");
  }
  if (session.status === 'complete') {
    if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
      await applyPaidCheckout(session);
      return 'succeeded';
    }
    return 'processing';
  }
  if (session.status === 'open') return 'processing';
  return 'not_paid';
}

/** Came back from Stripe without paying: the open page is closed and the plan stays as it was. */
export async function leavePlanCheckout(orgId: unknown): Promise<CheckoutResult> {
  const org = await planOrg(orgId);
  if (!org.planBilling?.checkoutSessionId || org.planBilling.checkoutSessionId === 'opening') return 'not_paid';
  return (await settleEarlierPlanCheckout(org)) === 'paid' ? 'succeeded' : 'not_paid';
}

// ─── Changing or cancelling a card plan ───────────────────────────────────────

async function activeSubscriptionOf(org: PlanOrg): Promise<Stripe.Subscription> {
  const subId = org.planBilling?.stripeSubscriptionId;
  if (!subId) {
    throw new ApiError(409, "Your dealership doesn't pay for a plan by card yet. Choose a plan to subscribe.");
  }
  const sub = await stripe.subscriptions.retrieve(subId, { expand: ['default_payment_method'] });
  if (['canceled', 'incomplete_expired'].includes(sub.status)) {
    await syncPlan(org._id, { sub, force: true });
    throw new ApiError(409, 'Your card plan has ended. Refresh the page to see your plan.');
  }
  return sub;
}

/** The upgrade's charge today (the difference for the rest of the month), from Stripe. */
export async function previewPlanChange(orgId: unknown, tierInput: unknown) {
  await requirePlanBuyingOpen();
  if (!isPaidTier(tierInput)) throw new ApiError(400, 'Choose one of the paid plans.');
  const org = await planOrg(orgId);
  const current = currentTierOf(org);
  if (TIER_RANK[tierInput] <= TIER_RANK[current]) {
    throw new ApiError(400, 'Only an upgrade is charged now. A smaller plan starts when your paid month ends.');
  }
  const sub = await activeSubscriptionOf(org);
  const item = sub.items.data[0];
  const [price, currentPrice] = await Promise.all([planPriceId(tierInput), planPriceId(current)]);
  // With a downgrade waiting, Stripe already has the smaller plan's price: the
  // charge is worked out from the plan the dealership actually paid for.
  const fromPrice = item.price.id === currentPrice ? null : currentPrice;
  const preview = await stripe.invoices.createPreview({
    customer: idOf(sub.customer) ?? undefined,
    subscription: sub.id,
    subscription_details: {
      items: [{ id: item.id, price }],
      proration_behavior: 'always_invoice',
    },
  });
  let dueNow = Math.max(0, (preview.amount_due ?? 0) / 100);
  if (fromPrice) {
    // Estimate from the paid plan: the difference for the days left.
    const end = periodEndOf(sub);
    const start = item.current_period_start ? new Date(item.current_period_start * 1000) : null;
    if (end && start && end > start) {
      const left = Math.max(0, Math.min(1, (end.getTime() - Date.now()) / (end.getTime() - start.getTime())));
      dueNow = Math.round((TIER_PRICES[tierInput] - TIER_PRICES[current]) * left * 100) / 100;
    }
  }
  return {
    tier: tierInput,
    dueNow,
    monthly: TIER_PRICES[tierInput],
    renewsAt: periodEndOf(sub)?.toISOString() ?? null,
    card: org.planBilling?.cardLast4 ? { brand: org.planBilling.cardBrand || 'card', last4: org.planBilling.cardLast4 } : null,
  };
}

export type PlanChange = 'upgraded' | 'scheduled' | 'cancel_scheduled' | 'kept';

/**
 * The owner or an admin picked another plan (or the current one again to keep
 * it). Upgrades are charged now (refused, with nothing changed, if the card is
 * declined); smaller plans and Suprah Go start when the paid month ends.
 */
export async function changePlan(orgId: unknown, tierInput: unknown, actorId: string): Promise<PlanChange> {
  if (!isValidTier(tierInput) || !(isPaidTier(tierInput) || tierInput === 'suprah_go')) {
    throw new ApiError(400, 'Choose one of the plans on this page.');
  }
  const tier = tierInput;
  const org = await planOrg(orgId);
  const current = currentTierOf(org);
  // Online buying off: a card plan already paid for can still be cancelled or kept, not changed (2026-11-28).
  if (tier !== current && tier !== 'suprah_go') await requirePlanBuyingOpen();
  const billing = org.planBilling ?? {};
  const sub = await activeSubscriptionOf(org);
  const item = sub.items.data[0];
  const periodEnd = periodEndOf(sub);
  const pending = !!billing.cancelAtPeriodEnd || !!billing.scheduledTier || sub.cancel_at_period_end;

  // The same plan: undo a cancel or a waiting downgrade.
  if (tier === current) {
    if (!pending) throw new ApiError(409, `Your dealership is already on ${TIER_LABELS[tier]}.`);
    const currentPrice = await planPriceId(current);
    await stripe.subscriptions.update(sub.id, {
      cancel_at_period_end: false,
      ...(item.price.id !== currentPrice ? { items: [{ id: item.id, price: currentPrice }], proration_behavior: 'none' as const } : {}),
      metadata: { ...sub.metadata, tier: current },
    });
    await Organization.updateOne(
      { _id: org._id },
      { $set: { 'planBilling.cancelAtPeriodEnd': false }, $unset: { 'planBilling.scheduledTier': '', 'planBilling.scheduledAt': '' } },
    );
    recordPlanChange(org._id, actorId, 'Plan change undone', { kept: current });
    return 'kept';
  }

  // A smaller plan or Suprah Go: refused while the dealership has more staff or
  // locations than it allows (2026-11-27); everyone already there keeps working.
  if (TIER_RANK[tier] < TIER_RANK[current]) {
    const tooMany = await downgradeProblem(String(org._id), tier);
    if (tooMany) throw new ApiError(409, tooMany);
  }

  // Suprah Go: the card plan is cancelled and ends with the paid month.
  if (tier === 'suprah_go') {
    await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
    await Organization.updateOne(
      { _id: org._id },
      {
        $set: {
          'planBilling.cancelAtPeriodEnd': true,
          'planBilling.scheduledTier': 'suprah_go',
          ...(periodEnd ? { 'planBilling.scheduledAt': periodEnd, 'planBilling.currentPeriodEnd': periodEnd } : {}),
        },
      },
    );
    recordPlanChange(org._id, actorId, 'Plan cancelled (ends with the paid month)', { from: current, to: 'suprah_go', endsAt: periodEnd });
    await notifyOrgAdmins(
      String(org._id),
      'general',
      'Plan cancelled',
      `Your dealership keeps ${TIER_LABELS[current]}${periodEnd ? ` until ${dateText(periodEnd)}` : ' until the paid month ends'}, then moves to Suprah Go. It won't be charged again.`,
      { route: '/subscription' },
    );
    return 'cancel_scheduled';
  }

  const price = await planPriceId(tier);

  // A bigger plan: charged now for the rest of the month, then monthly.
  if (TIER_RANK[tier] > TIER_RANK[current]) {
    const currentPrice = isPaidTier(current) ? await planPriceId(current) : null;
    // A waiting downgrade is undone first, so the charge is worked out from the plan actually paid for.
    const restoreFirst = !!currentPrice && item.price.id !== currentPrice;
    if (restoreFirst) {
      await stripe.subscriptions.update(sub.id, { items: [{ id: item.id, price: currentPrice! }], proration_behavior: 'none' });
    }
    let updated: Stripe.Subscription;
    try {
      updated = await stripe.subscriptions.update(sub.id, {
        items: [{ id: item.id, price }],
        proration_behavior: 'always_invoice',
        // Declined: Stripe refuses the change, nothing is charged or changed.
        payment_behavior: 'error_if_incomplete',
        cancel_at_period_end: false,
        metadata: { ...sub.metadata, tier },
        expand: ['default_payment_method'],
      });
    } catch (error: any) {
      if (restoreFirst) {
        // Put the waiting downgrade back as it was.
        try {
          await stripe.subscriptions.update(sub.id, { items: [{ id: item.id, price: item.price.id }], proration_behavior: 'none' });
        } catch {
          logger.warn({ organizationId: String(org._id) }, 'Waiting plan downgrade could not be put back after a refused upgrade');
        }
      }
      if (stripeError(error)) {
        logger.warn({ organizationId: String(org._id), code: error?.code }, 'Plan upgrade payment refused');
        throw new ApiError(
          402,
          "Your card was declined or your bank asked to confirm the payment, so your plan didn't change and nothing was charged. Update your card on this page (or check with your bank), then try again.",
        );
      }
      throw error;
    }
    const now = new Date();
    await Organization.updateOne(
      { _id: org._id },
      {
        $set: {
          ...planTierSet(tier, now, actorId),
          'planBilling.currentPeriodEnd': periodEndOf(updated),
          'planBilling.cancelAtPeriodEnd': false,
          'planBilling.syncedAt': now,
          ...cardOf(updated),
        },
        $unset: { 'planBilling.scheduledTier': '', 'planBilling.scheduledAt': '', 'planBilling.failedAt': '' },
      },
    );
    forgetOrgTier(org._id);
    recordPlanChange(org._id, actorId, 'Plan upgraded by card', { from: current, to: tier, monthly: TIER_PRICES[tier] });
    await notifyOrgAdmins(
      String(org._id),
      'general',
      'Plan upgraded',
      `Your dealership is now on ${TIER_LABELS[tier]}. You paid the difference for the rest of this month; it renews at ${dollars(TIER_PRICES[tier])} a month.`,
      { route: '/subscription' },
    );
    return 'upgraded';
  }

  // A smaller paid plan: Stripe charges it from the next renewal; the
  // dealership keeps what it paid for until then.
  await stripe.subscriptions.update(sub.id, {
    items: [{ id: item.id, price }],
    proration_behavior: 'none',
    cancel_at_period_end: false,
    metadata: { ...sub.metadata, tier },
  });
  await Organization.updateOne(
    { _id: org._id },
    {
      $set: {
        'planBilling.cancelAtPeriodEnd': false,
        'planBilling.scheduledTier': tier,
        ...(periodEnd ? { 'planBilling.scheduledAt': periodEnd, 'planBilling.currentPeriodEnd': periodEnd } : {}),
      },
    },
  );
  recordPlanChange(org._id, actorId, 'Plan downgrade scheduled', { from: current, to: tier, startsAt: periodEnd });
  return 'scheduled';
}

/** Stripe's secure page where the owner or an admin updates the card. */
export async function cardUpdateLink(orgId: unknown): Promise<string> {
  const org = await planOrg(orgId);
  const customer = org.planBilling?.stripeCustomerId;
  if (!customer || !org.planBilling?.stripeSubscriptionId) {
    throw new ApiError(409, "Your dealership doesn't pay for a plan by card yet.");
  }
  const ownerEmail = await ownerEmailOf(org);
  if (ownerEmail) {
    try {
      await stripe.customers.update(customer, { email: ownerEmail });
    } catch { /* the emails go to the earlier address until the next try */ }
  }
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer,
      return_url: `${APP_URL}/subscription?card=updated`,
      flow_data: { type: 'payment_method_update' },
    });
    return session.url;
  } catch (error: any) {
    logger.warn({ organizationId: String(org._id), code: error?.code }, 'Card update page could not be opened');
    throw new ApiError(
      503,
      "Updating the card online isn't available right now. Please contact Suprah AI support to update it.",
    );
  }
}

// ─── Keeping the plan in step with Stripe ─────────────────────────────────────

async function endCardPlan(org: PlanOrg, subId: string, reason: 'cancelled' | 'payment_failed') {
  const now = new Date();
  const ended = await Organization.findOneAndUpdate(
    { _id: org._id, 'planBilling.stripeSubscriptionId': subId },
    {
      $set: { ...planTierSet('suprah_go', now) },
      $unset: {
        'planBilling.stripeSubscriptionId': '',
        'planBilling.currentPeriodEnd': '',
        'planBilling.cancelAtPeriodEnd': '',
        'planBilling.scheduledTier': '',
        'planBilling.scheduledAt': '',
        'planBilling.failedAt': '',
        'planBilling.cardBrand': '',
        'planBilling.cardLast4': '',
      },
    },
    { new: true },
  );
  // Already ended by an earlier message: nobody is told twice.
  if (!ended) return;
  forgetOrgTier(org._id);
  const was = currentTierOf(org);
  recordPlanChange(org._id, null, reason === 'payment_failed' ? 'Plan ended: monthly payment kept failing' : 'Plan ended after cancelling', {
    from: was,
    to: 'suprah_go',
  });
  await notifyOrgAdmins(
    String(org._id),
    'general',
    'Plan ended',
    reason === 'payment_failed'
      ? `Your ${TIER_LABELS[was]} payment kept failing for about two weeks, so your dealership is on Suprah Go now. Choose a plan on the Subscription page to subscribe again.`
      : `Your ${TIER_LABELS[was]} plan ended, so your dealership is on Suprah Go now.`,
    { route: '/subscription' },
  );
  if (reason === 'payment_failed') {
    await notifySuperAdmins(
      'Dealership plan ended: payment failed',
      `${String(org.name || 'A dealership')}'s ${TIER_LABELS[was]} payment kept failing for about two weeks, so it moved to Suprah Go.`,
    );
  }
}

/**
 * Brings the dealership's plan in step with its Stripe subscription: renewals,
 * a waiting downgrade or cancel reaching the end of the paid month, and failed
 * payments (after about two weeks the plan ends). Uses the subscription Stripe
 * sent, or asks Stripe; without one it runs at most every 10 minutes per
 * dealership. Returns true when it changed something.
 */
export async function syncPlan(orgId: unknown, options: { sub?: Stripe.Subscription; force?: boolean } = {}): Promise<boolean> {
  const org = await planOrg(orgId);
  const subId = org.planBilling?.stripeSubscriptionId;
  if (!subId) return false;
  if (options.sub && options.sub.id !== subId) return false;

  const now = new Date();
  if (!options.sub && !options.force) {
    // One check at a time per dealership, however many people open the page.
    const claimed = await Organization.findOneAndUpdate(
      {
        _id: org._id,
        $or: [{ 'planBilling.syncedAt': { $exists: false } }, { 'planBilling.syncedAt': { $lt: new Date(now.getTime() - SYNC_EVERY_MS) } }],
      },
      { $set: { 'planBilling.syncedAt': now } },
    );
    const scheduledDue = !!org.planBilling?.scheduledAt && new Date(org.planBilling.scheduledAt) <= now;
    if (!claimed && !scheduledDue) return false;
  }

  let sub = options.sub;
  if (!sub) {
    try {
      sub = await stripe.subscriptions.retrieve(subId, { expand: ['default_payment_method'] });
    } catch (error: any) {
      if (error?.code !== 'resource_missing') throw error;
      // A developer's computer can use the live database with another Stripe
      // account's keys, so only the live site ends a plan Stripe can't find (2026-12-03).
      if (isLocalServerOnLiveDatabase()) {
        logger.warn({ organizationId: String(org._id) }, "Plan not found with this computer's Stripe keys; left as it is");
        return false;
      }
      await endCardPlan(org, subId, 'cancelled');
      return true;
    }
  }

  if (['canceled', 'incomplete_expired'].includes(sub.status)) {
    const failed = !!org.planBilling?.failedAt;
    await endCardPlan(org, subId, failed ? 'payment_failed' : 'cancelled');
    return true;
  }

  const failing = sub.status === 'past_due' || sub.status === 'unpaid';
  const failedAt = org.planBilling?.failedAt ? new Date(org.planBilling.failedAt) : null;
  if (failing && failedAt && now.getTime() - failedAt.getTime() >= FAILED_PAYMENT_GRACE_MS) {
    // About two weeks of failed payments (2026-11-27): the plan ends.
    try {
      await stripe.subscriptions.cancel(subId);
    } catch (error: any) {
      if (error?.code !== 'resource_missing') throw error;
    }
    await endCardPlan(org, subId, 'payment_failed');
    return true;
  }

  const current = currentTierOf(org);
  const stripeTier = tierOfSubscription(sub);
  const scheduledAt = org.planBilling?.scheduledAt ? new Date(org.planBilling.scheduledAt) : null;
  const scheduledTier = org.planBilling?.scheduledTier;
  let tier = current;
  let clearSchedule = false;
  if (scheduledTier && scheduledAt) {
    if (now >= scheduledAt && isPaidTier(scheduledTier)) {
      // The paid month ended: the smaller plan starts.
      tier = scheduledTier;
      clearSchedule = true;
    }
  } else if (stripeTier) {
    tier = stripeTier;
  }

  const set: Record<string, unknown> = {
    'planBilling.currentPeriodEnd': periodEndOf(sub),
    'planBilling.cancelAtPeriodEnd': !!sub.cancel_at_period_end,
    'planBilling.syncedAt': now,
    'subscription.status': failing ? 'past_due' : 'active',
    ...cardOf(sub),
  };
  const unset: Record<string, ''> = {};
  // A newly failed payment is recorded (and the owner, admins and super admins
  // told) by markPaymentFailed below, the same way as Stripe's message, so
  // they're told exactly once whichever comes first.
  if (!failing && failedAt) unset['planBilling.failedAt'] = '';
  if (clearSchedule) {
    unset['planBilling.scheduledTier'] = '';
    unset['planBilling.scheduledAt'] = '';
  }
  const tierChanged = tier !== current;
  if (tierChanged) Object.assign(set, planTierSet(tier, now));

  const changed = await Organization.findOneAndUpdate(
    { _id: org._id, 'planBilling.stripeSubscriptionId': subId },
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
  );
  if (changed && failing && !failedAt) await markPaymentFailed(org);
  if (changed && tierChanged) {
    forgetOrgTier(org._id);
    recordPlanChange(org._id, null, clearSchedule ? 'Scheduled plan change started' : 'Plan changed in Stripe', { from: current, to: tier });
    await notifyOrgAdmins(
      String(org._id),
      'general',
      'Plan updated',
      `Your dealership is now on ${TIER_LABELS[tier]}, at ${dollars(TIER_PRICES[tier])} a month.`,
      { route: '/subscription' },
    );
  }
  return !!changed && (tierChanged || failing !== !!failedAt || clearSchedule);
}

/** A monthly plan payment failed: the plan stays while Stripe retries; the owner, admins and super admins are told once. */
async function markPaymentFailed(org: PlanOrg) {
  const now = new Date();
  const first = await Organization.findOneAndUpdate(
    { _id: org._id, 'planBilling.stripeSubscriptionId': { $exists: true, $ne: null }, 'planBilling.failedAt': { $in: [null] } },
    { $set: { 'planBilling.failedAt': now, 'subscription.status': 'past_due' } },
  );
  if (!first) return;
  const tier = currentTierOf(org);
  recordPlanChange(org._id, null, 'Monthly plan payment failed', { tier });
  await notifyOrgAdmins(
    String(org._id),
    'payment_failed',
    'Plan payment failed',
    `Your ${TIER_LABELS[tier]} monthly payment didn't go through. Update your card on the Subscription page; Stripe will try again. If it keeps failing for about two weeks, your dealership moves to Suprah Go.`,
    { route: '/subscription' },
  );
  await notifySuperAdmins(
    'Dealership plan payment failed',
    `${String(org.name || 'A dealership')}'s ${TIER_LABELS[tier]} monthly payment failed. Stripe will try again; after about two weeks of failures it moves to Suprah Go.`,
  );
}

async function orgForSubscription(subId: string | null): Promise<PlanOrg | null> {
  if (!subId) return null;
  const found = await Organization.findOne({ 'planBilling.stripeSubscriptionId': subId }).select('_id').lean();
  return found ? planOrg(found._id) : null;
}

function subscriptionIdOfInvoice(invoice: Stripe.Invoice): string | null {
  return idOf(invoice.parent?.subscription_details?.subscription ?? null);
}

/**
 * Stripe's signed messages about plans. Returns true when the message was
 * about a Suprah plan (so the invoice handlers skip it).
 */
export async function handlePlanEvent(event: Stripe.Event): Promise<boolean> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.kind !== PLAN_KIND) return false;
      await applyPaidCheckout(session);
      return true;
    }
    case 'checkout.session.expired': {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.kind !== PLAN_KIND) return false;
      if (mongoose.isValidObjectId(session.metadata?.organizationId)) await clearCheckout(session.metadata!.organizationId, session.id);
      return true;
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const sub = event.data.object as Stripe.Subscription;
      const org = await orgForSubscription(sub.id);
      if (!org) return sub.metadata?.kind === PLAN_KIND;
      // The newest state from Stripe (messages can arrive out of order).
      let latest = sub;
      try {
        latest = await stripe.subscriptions.retrieve(sub.id, { expand: ['default_payment_method'] });
      } catch { /* use what Stripe sent */ }
      await syncPlan(org._id, { sub: latest });
      return true;
    }
    case 'invoice.paid':
    case 'invoice.payment_succeeded': {
      const org = await orgForSubscription(subscriptionIdOfInvoice(event.data.object as Stripe.Invoice));
      if (!org) return false;
      await syncPlan(org._id, { force: true });
      return true;
    }
    case 'invoice.payment_failed': {
      const org = await orgForSubscription(subscriptionIdOfInvoice(event.data.object as Stripe.Invoice));
      if (!org) return false;
      await markPaymentFailed(org);
      return true;
    }
    default:
      return false;
  }
}

/** Super admins can't set a plan by hand over one the dealership pays for by card (it wouldn't match what Stripe charges). */
export async function refuseManualPlanOverCard(orgId: unknown) {
  if (!mongoose.isValidObjectId(orgId)) return;
  const org = await Organization.findById(orgId).select('+planBilling.stripeSubscriptionId').lean<PlanOrg>();
  if (org?.planBilling?.stripeSubscriptionId) {
    throw new ApiError(
      409,
      "This dealership pays for its plan by card. The dealership owner or its admins change or cancel it on their Subscription page, so what Stripe charges always matches the plan.",
    );
  }
}

export { PAID_TIERS };
