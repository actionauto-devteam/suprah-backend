/**
 * Phase 1 (2026-11-27): dealership plans paid by card through Stripe. Who can
 * buy, the payment page, the plan changing only on what Stripe reports,
 * upgrades, smaller plans, cancelling, failed payments, and super admins'
 * manual plans, and the super admins' switch for buying plans online
 * (2026-11-28). Stripe, the database and notifications are stand-ins.
 */
jest.mock('stripe', () => {
  const instance = {
    prices: { list: jest.fn(), create: jest.fn() },
    products: { retrieve: jest.fn(), create: jest.fn() },
    customers: { retrieve: jest.fn(), create: jest.fn(), update: jest.fn() },
    checkout: { sessions: { create: jest.fn(), retrieve: jest.fn(), expire: jest.fn() } },
    subscriptions: { retrieve: jest.fn(), update: jest.fn(), cancel: jest.fn() },
    invoices: { createPreview: jest.fn() },
    billingPortal: { sessions: { create: jest.fn() } },
  };
  return { __esModule: true, default: jest.fn(() => instance), instance };
});
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() },
}));
jest.mock('../../src/models/SystemConfig.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() } }));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyOrgAdmins: jest.fn(() => Promise.resolve()), safeCreateNotification: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/services/dealershipPayouts.service', () => ({ notifySuperAdmins: jest.fn(() => Promise.resolve()) }));
// Plan limits (Phase 2a) are tested in batch-2026-11-27-plan-limits: here they're off.
jest.mock('../../src/services/planLimits.service', () => ({ downgradeProblem: jest.fn(), forgetOrgTier: jest.fn(), planLimitsView: jest.fn() }));

import fs from 'fs';
import path from 'path';
import Organization from '../../src/models/Organization.model';
import AuditLog from '../../src/models/AuditLog.model';
import SystemConfig from '../../src/models/SystemConfig.model';
import User from '../../src/models/User.model';
import { notifyOrgAdmins } from '../../src/utils/safeNotification';
import { notifySuperAdmins } from '../../src/services/dealershipPayouts.service';
import {
  FAILED_PAYMENT_GRACE_MS,
  PLAN_BUYING_CLOSED_MESSAGE,
  applyPaidCheckout,
  canManagePlan,
  cardUpdateLink,
  changePlan,
  clearPlanBuyingCache,
  handlePlanEvent,
  planCheckoutResult,
  planBuyingOpen,
  planPriceId,
  planViewOf,
  previewPlanChange,
  refuseManualPlanOverCard,
  savePlanBuying,
  savedPlanBuyingOpen,
  startPlanCheckout,
  syncPlan,
} from '../../src/services/planBilling.service';

const stripe = (jest.requireMock('stripe') as { instance: any }).instance;
const orgs = Organization as unknown as Record<string, jest.Mock>;
const settings = SystemConfig as unknown as Record<string, jest.Mock>;

const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';
const USER_ID = '64b7f0c2a1b2c3d4e5f60801';
const PRICE: Record<string, string> = { suprah_premium: 'price_p', suprah_premium_pro: 'price_pro', suprah_premium_ultra: 'price_ultra' };

/** A database read that can be chained (.select/.lean) and awaited. */
function q(value: unknown) {
  const query: any = { then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail) };
  for (const step of ['select', 'lean', 'populate', 'sort', 'limit']) query[step] = jest.fn(() => query);
  return query;
}
const org = (fields: Record<string, unknown> = {}, billing: Record<string, unknown> = {}) => ({
  _id: ORG_ID, name: 'Action Auto Utah', ownerId: USER_ID,
  subscription: { tier: 'suprah_go', status: 'active', seatLimit: 5 },
  planBilling: billing,
  ...fields,
});
const sub = (tier: string, fields: Record<string, unknown> = {}) => ({
  id: 'sub_1', status: 'active', customer: 'cus_1', cancel_at_period_end: false, metadata: { kind: 'suprah_plan', tier },
  default_payment_method: { card: { brand: 'visa', last4: '4242' } },
  items: { data: [{ id: 'si_1', price: { id: PRICE[tier], metadata: { tier } }, current_period_start: 1_764_000_000, current_period_end: 1_766_600_000 }] },
  ...fields,
});

// Tests never take the computer-only testing switches from the terminal they run in (2026-11-30).
for (const name of ['PLAN_BUYING_TEST_OPEN', 'PLAN_LIMITS_TEST_START', 'PLAN_TEST_CAPS']) delete process.env[name];

beforeEach(() => {
  jest.resetAllMocks();
  (AuditLog.create as jest.Mock).mockResolvedValue({});
  (notifyOrgAdmins as jest.Mock).mockResolvedValue(undefined);
  (notifySuperAdmins as jest.Mock).mockResolvedValue(undefined);
  (User.findById as jest.Mock).mockReturnValue(q({ email: 'Owner@Dealer.com' }));
  stripe.prices.list.mockImplementation(({ lookup_keys }: { lookup_keys: string[] }) => {
    const tier = Object.keys(PRICE).find((t) => lookup_keys[0].startsWith(`suprah_plan_${t}_usd_`));
    return Promise.resolve({ data: tier ? [{ id: PRICE[tier] }] : [] });
  });
  orgs.updateOne.mockResolvedValue({});
  // Online plan buying is on in these tests unless one says otherwise.
  clearPlanBuyingCache();
  settings.findOne.mockReturnValue(q({ value: { open: true } }));
  settings.findOneAndUpdate.mockResolvedValue({});
});

describe('who can buy and what the page shows', () => {
  it("a missing plan price is made once in Stripe at the app's fixed price (no dashboard setup)", async () => {
    stripe.prices.list.mockResolvedValueOnce({ data: [] });
    stripe.products.retrieve.mockRejectedValueOnce(Object.assign(new Error('No such product'), { code: 'resource_missing' }));
    stripe.products.create.mockResolvedValueOnce({ id: 'suprah_plan_suprah_premium_pro' });
    stripe.prices.create.mockResolvedValueOnce({ id: 'price_pro' });
    expect(await planPriceId('suprah_premium_pro')).toBe('price_pro');
    expect(stripe.prices.create).toHaveBeenCalledWith(expect.objectContaining({
      product: 'suprah_plan_suprah_premium_pro', unit_amount: 5000, currency: 'usd', recurring: { interval: 'month' },
      lookup_key: 'suprah_plan_suprah_premium_pro_usd_5000_monthly',
    }));
    await expect(planPriceId('suprah_go' as any)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("only the dealership's owner and admins can buy; never Suprah's super admins or other staff", () => {
    const dealership = { ownerId: USER_ID };
    expect(canManagePlan({ _id: USER_ID, role: 'employee' }, 'member', dealership)).toBe(true);
    expect(canManagePlan({ _id: 'someone', role: 'employee' }, 'admin', dealership)).toBe(true);
    expect(canManagePlan({ _id: 'someone', role: 'admin' }, undefined, dealership)).toBe(true);
    expect(canManagePlan({ _id: 'someone', role: 'employee' }, 'member', dealership)).toBe(false);
    expect(canManagePlan({ _id: USER_ID, role: 'super_admin' }, 'admin', dealership)).toBe(false);
    expect(canManagePlan(null, 'admin', dealership)).toBe(false);
  });

  it('staff see the plan; the card and the Stripe ids are never shown (the card only to the owner and admins)', () => {
    const view = planViewOf(org({ subscription: { tier: 'suprah_premium', status: 'active', seatLimit: 15 } }, {
      stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1', currentPeriodEnd: new Date('2026-12-27T00:00:00Z'), cardBrand: 'visa', cardLast4: '4242',
    }) as any, false);
    expect(view).toMatchObject({ tier: 'suprah_premium', billedByCard: true, renewsAt: '2026-12-27T00:00:00.000Z', card: null, canManage: false });
    expect(JSON.stringify(view)).not.toMatch(/sub_1|cus_1/);
    expect(planViewOf(org({}, { stripeSubscriptionId: 'sub_1', cardLast4: '4242' }) as any, true).card).toEqual({ brand: 'card', last4: '4242' });
    expect(view.plans.map((p) => [p.id, p.price])).toEqual([['suprah_go', 0], ['suprah_premium', 30], ['suprah_premium_pro', 50], ['suprah_premium_ultra', 100]]);
  });
});

describe("buying a plan on Stripe's page", () => {
  it('opens a monthly plan page with Suprah AI\'s name, cards only, one page per dealership, and the way back', async () => {
    orgs.findById.mockReturnValue(q(org()));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID });
    stripe.customers.create.mockResolvedValueOnce({ id: 'cus_1' });
    stripe.checkout.sessions.create.mockResolvedValueOnce({ id: 'cs_test_1', url: 'https://checkout.stripe.test/cs_test_1' });

    const { url } = await startPlanCheckout(ORG_ID, 'suprah_premium', { _id: 'admin-2', email: 'admin@dealer.com' });
    expect(url).toBe('https://checkout.stripe.test/cs_test_1');
    // The lock: only when nobody else has a page open and there's no card plan yet.
    expect(orgs.findOneAndUpdate.mock.calls[0][0]).toMatchObject({ _id: ORG_ID, 'planBilling.checkoutSessionId': null, 'planBilling.stripeSubscriptionId': { $in: [null] } });
    const params = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params).toMatchObject({
      mode: 'subscription', customer: 'cus_1', line_items: [{ price: 'price_p', quantity: 1 }], payment_method_types: ['card'],
      wallet_options: { link: { display: 'never' } }, branding_settings: { display_name: 'Suprah AI' },
      metadata: { kind: 'suprah_plan', organizationId: ORG_ID, tier: 'suprah_premium', userId: 'admin-2' },
      subscription_data: { metadata: { kind: 'suprah_plan', organizationId: ORG_ID, tier: 'suprah_premium' } },
    });
    expect(params.success_url).toMatch(/\/subscription\?plan_checkout=\{CHECKOUT_SESSION_ID\}$/);
    expect(params.cancel_url).toMatch(/\/subscription\?plan_checkout=left$/);
    expect(params.custom_text.submit.message).toMatch(/Renews every month at \$30\.00 until you cancel/);
    // Stripe's plan emails go to the dealership owner, whoever pays (2026-11-27).
    expect(User.findById).toHaveBeenCalledWith(USER_ID);
    expect(stripe.customers.create.mock.calls[0][0]).toMatchObject({ email: 'owner@dealer.com', metadata: { organizationId: ORG_ID } });
    expect(orgs.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ 'planBilling.checkoutSessionId': 'opening' }),
      { $set: { 'planBilling.checkoutSessionId': 'cs_test_1' } },
    );
  });

  it("refuses free plans, Suprah Origin and a second card plan; another admin's page in progress is refused", async () => {
    await expect(startPlanCheckout(ORG_ID, 'suprah_go', {})).rejects.toMatchObject({ statusCode: 400 });
    await expect(startPlanCheckout(ORG_ID, { $ne: null }, {})).rejects.toMatchObject({ statusCode: 400 });
    orgs.findById.mockReturnValueOnce(q(org({ subscription: { tier: 'suprah_origin' } })));
    await expect(startPlanCheckout(ORG_ID, 'suprah_premium', {})).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/Suprah Origin/) });
    orgs.findById.mockReturnValueOnce(q(org({}, { stripeSubscriptionId: 'sub_1' })));
    await expect(startPlanCheckout(ORG_ID, 'suprah_premium', {})).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/already pays for a plan by card/) });
    orgs.findById.mockReturnValue(q(org()));
    orgs.findOneAndUpdate.mockResolvedValueOnce(null);
    await expect(startPlanCheckout(ORG_ID, 'suprah_premium', {})).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/started paying for a plan a moment ago/) });
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("if Stripe can't open the page the lock is released and nothing changes", async () => {
    orgs.findById.mockReturnValue(q(org({}, { stripeCustomerId: 'cus_1' })));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID });
    stripe.customers.retrieve.mockResolvedValueOnce({ id: 'cus_1' });
    stripe.checkout.sessions.create.mockRejectedValueOnce(Object.assign(new Error('Stripe is down'), { type: 'StripeAPIError' }));
    await expect(startPlanCheckout(ORG_ID, 'suprah_premium', { _id: USER_ID })).rejects.toMatchObject({ statusCode: 502 });
    expect(orgs.updateOne).toHaveBeenLastCalledWith(
      expect.objectContaining({ 'planBilling.checkoutSessionId': 'opening' }),
      { $unset: { 'planBilling.checkoutSessionId': '', 'planBilling.checkoutTier': '', 'planBilling.checkoutStartedAt': '' } },
    );
  });
});

describe('the plan changes only on what Stripe reports', () => {
  const paidSession = (fields: Record<string, unknown> = {}) => ({
    id: 'cs_test_1', mode: 'subscription', status: 'complete', payment_status: 'paid', subscription: 'sub_1',
    metadata: { kind: 'suprah_plan', organizationId: ORG_ID, tier: 'suprah_premium', userId: USER_ID }, ...fields,
  });

  it('a paid page gives the plan, its seats and renewal date once, and tells the admins once', async () => {
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium'));
    orgs.findById.mockReturnValue(q(org({}, { checkoutSessionId: 'cs_test_1' })));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID });
    expect(await applyPaidCheckout(paidSession() as any)).toBe('applied');
    const [filter, update] = orgs.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: ORG_ID, 'planBilling.stripeSubscriptionId': { $in: [null] } });
    expect(update.$set).toMatchObject({
      'subscription.tier': 'suprah_premium', 'subscription.seatLimit': 15, 'subscription.status': 'active', 'subscription.updatedBy': USER_ID,
      'planBilling.stripeSubscriptionId': 'sub_1', 'planBilling.cardLast4': '4242', 'planBilling.cancelAtPeriodEnd': false,
    });
    expect(update.$unset).toHaveProperty(['planBilling.checkoutSessionId']);
    expect(notifyOrgAdmins).toHaveBeenCalledTimes(1);
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'Organization', reason: 'Plan bought by card', performedBy: USER_ID }));

    // Stripe's message and the person coming back can both arrive: the second changes nothing.
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium' } }, { stripeSubscriptionId: 'sub_1' })));
    expect(await applyPaidCheckout(paidSession() as any)).toBe('already');
    expect(notifyOrgAdmins).toHaveBeenCalledTimes(1);
  });

  it('an unpaid page, an invoice page or a made-up organization changes nothing', async () => {
    expect(await applyPaidCheckout(paidSession({ payment_status: 'unpaid' }) as any)).toBe('ignored');
    expect(await applyPaidCheckout(paidSession({ mode: 'payment', metadata: { paymentId: 'x' } }) as any)).toBe('ignored');
    expect(await applyPaidCheckout(paidSession({ metadata: { kind: 'suprah_plan', organizationId: { $ne: null } } }) as any)).toBe('ignored');
    expect(orgs.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('a second card plan for the same dealership is stopped and Suprah is told to refund it', async () => {
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium', { id: 'sub_2' }));
    orgs.findById.mockReturnValue(q(org({}, { stripeSubscriptionId: 'sub_1' })));
    orgs.findOneAndUpdate.mockResolvedValueOnce(null);
    expect(await applyPaidCheckout(paidSession({ subscription: 'sub_2' }) as any)).toBe('ignored');
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_2');
    expect(notifySuperAdmins).toHaveBeenCalledWith('Dealership paid for a second plan', expect.stringMatching(/refund/));
  });

  it("coming back: paid, still processing, or not paid; only the dealership's own page, never a made-up link", async () => {
    await expect(planCheckoutResult(ORG_ID, '../../v1/customers')).rejects.toMatchObject({ statusCode: 404 });
    await expect(planCheckoutResult(ORG_ID, { $gt: '' })).rejects.toMatchObject({ statusCode: 404 });
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce(paidSession({ metadata: { kind: 'suprah_plan', organizationId: 'another-dealer' } }));
    await expect(planCheckoutResult(ORG_ID, 'cs_test_1')).rejects.toMatchObject({ statusCode: 404 });
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce(paidSession({ status: 'open', payment_status: 'unpaid' }));
    expect(await planCheckoutResult(ORG_ID, 'cs_test_1')).toBe('processing');
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce(paidSession({ status: 'expired', payment_status: 'unpaid' }));
    expect(await planCheckoutResult(ORG_ID, 'cs_test_1')).toBe('not_paid');
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce(paidSession());
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium'));
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium' } }, { stripeSubscriptionId: 'sub_1' })));
    expect(await planCheckoutResult(ORG_ID, 'cs_test_1')).toBe('succeeded');
  });
});

describe('changing or cancelling a card plan', () => {
  const onPlan = (tier: string, billing: Record<string, unknown> = {}) =>
    q(org({ subscription: { tier, status: 'active' } }, { stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1', cardLast4: '4242', ...billing }));

  it('an upgrade is charged now (the difference) and only applied if the card is accepted', async () => {
    orgs.findById.mockReturnValue(onPlan('suprah_premium'));
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium'));
    stripe.subscriptions.update.mockResolvedValueOnce(sub('suprah_premium_pro'));
    expect(await changePlan(ORG_ID, 'suprah_premium_pro', USER_ID)).toBe('upgraded');
    expect(stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', expect.objectContaining({
      items: [{ id: 'si_1', price: 'price_pro' }], proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete',
    }));
    expect(orgs.updateOne.mock.calls[0][1].$set).toMatchObject({ 'subscription.tier': 'suprah_premium_pro', 'subscription.seatLimit': 30 });
  });

  it('a declined card changes nothing and says so plainly', async () => {
    orgs.findById.mockReturnValue(onPlan('suprah_premium'));
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium'));
    stripe.subscriptions.update.mockRejectedValueOnce(Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', code: 'card_declined' }));
    await expect(changePlan(ORG_ID, 'suprah_premium_ultra', USER_ID)).rejects.toMatchObject({ statusCode: 402, message: expect.stringMatching(/didn't change and nothing was charged/) });
    expect(orgs.updateOne).not.toHaveBeenCalled();
  });

  it('a smaller plan starts when the paid month ends (no charge now); Suprah Go is a cancel; picking the current plan undoes it', async () => {
    orgs.findById.mockReturnValue(onPlan('suprah_premium_ultra'));
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium_ultra'));
    stripe.subscriptions.update.mockResolvedValue({});
    expect(await changePlan(ORG_ID, 'suprah_premium', USER_ID)).toBe('scheduled');
    expect(stripe.subscriptions.update.mock.calls[0][1]).toMatchObject({ items: [{ id: 'si_1', price: 'price_p' }], proration_behavior: 'none' });
    expect(orgs.updateOne.mock.calls[0][1].$set).toMatchObject({ 'planBilling.scheduledTier': 'suprah_premium' });
    expect(orgs.updateOne.mock.calls[0][1].$set).not.toHaveProperty(['subscription.tier']);

    expect(await changePlan(ORG_ID, 'suprah_go', USER_ID)).toBe('cancel_scheduled');
    expect(stripe.subscriptions.update.mock.calls[1][1]).toEqual({ cancel_at_period_end: true });
    expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'general', 'Plan cancelled', expect.stringMatching(/keeps Suprah Premium Ultra until .* then moves to Suprah Go/), expect.anything());

    orgs.findById.mockReturnValue(onPlan('suprah_premium_ultra', { cancelAtPeriodEnd: true, scheduledTier: 'suprah_go' }));
    expect(await changePlan(ORG_ID, 'suprah_premium_ultra', USER_ID)).toBe('kept');
    expect(stripe.subscriptions.update.mock.calls[2][1]).toMatchObject({ cancel_at_period_end: false });

    orgs.findById.mockReturnValue(onPlan('suprah_premium_ultra'));
    await expect(changePlan(ORG_ID, 'suprah_premium_ultra', USER_ID)).rejects.toMatchObject({ statusCode: 409 });
    await expect(changePlan(ORG_ID, 'suprah_origin', USER_ID)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('renewals, failed payments and the end of a plan', () => {
  it('a waiting smaller plan starts once the paid month is over', async () => {
    const ended = new Date(Date.now() - 60_000);
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium_ultra' } }, { stripeSubscriptionId: 'sub_1', scheduledTier: 'suprah_premium', scheduledAt: ended })));
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    expect(await syncPlan(ORG_ID, { sub: sub('suprah_premium') as any })).toBe(true);
    const update = orgs.findOneAndUpdate.mock.calls[0][1];
    expect(update.$set).toMatchObject({ 'subscription.tier': 'suprah_premium', 'subscription.seatLimit': 15 });
    expect(update.$unset).toMatchObject({ 'planBilling.scheduledTier': '', 'planBilling.scheduledAt': '' });
    expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'general', 'Plan updated', expect.stringMatching(/Suprah Premium/), expect.anything());
  });

  it('a failed monthly payment keeps the plan and tells the owner, admins and super admins once', async () => {
    orgs.findOne.mockReturnValue(q({ _id: ORG_ID }));
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium' } }, { stripeSubscriptionId: 'sub_1' })));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID }).mockResolvedValueOnce(null);
    const failed = { type: 'invoice.payment_failed', data: { object: { parent: { subscription_details: { subscription: 'sub_1' } } } } };
    expect(await handlePlanEvent(failed as any)).toBe(true);
    expect(await handlePlanEvent(failed as any)).toBe(true);
    expect(orgs.findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { 'planBilling.failedAt': expect.any(Date), 'subscription.status': 'past_due' } });
    expect(notifyOrgAdmins).toHaveBeenCalledTimes(1);
    expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'payment_failed', 'Plan payment failed', expect.stringMatching(/Update your card/), expect.anything());
    expect(notifySuperAdmins).toHaveBeenCalledTimes(1);
  });

  it("a plan Stripe can't find ends on the live site; a developer's computer leaves it", async () => {
    const saved = { env: process.env.NODE_ENV, live: process.env.ALLOW_PRODUCTION_DB };
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium_ultra' } }, { stripeSubscriptionId: 'sub_1' })));
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    stripe.subscriptions.retrieve.mockRejectedValue(Object.assign(new Error('No such subscription'), { code: 'resource_missing' }));
    try {
      process.env.NODE_ENV = 'development';
      process.env.ALLOW_PRODUCTION_DB = 'live-database.example.net';
      expect(await syncPlan(ORG_ID, { force: true })).toBe(false);
      expect(orgs.findOneAndUpdate).not.toHaveBeenCalled();
      expect(notifyOrgAdmins).not.toHaveBeenCalled();

      delete process.env.ALLOW_PRODUCTION_DB;
      expect(await syncPlan(ORG_ID, { force: true })).toBe(true);
      expect(orgs.findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({ 'subscription.tier': 'suprah_go' });
      expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'general', 'Plan ended', expect.stringMatching(/Suprah Go/), expect.anything());
    } finally {
      process.env.NODE_ENV = saved.env;
      if (saved.live === undefined) delete process.env.ALLOW_PRODUCTION_DB;
      else process.env.ALLOW_PRODUCTION_DB = saved.live;
    }
  });

  it('after about two weeks of failed payments the plan ends and the dealership is on Suprah Go', async () => {
    const failedAt = new Date(Date.now() - FAILED_PAYMENT_GRACE_MS - 60_000);
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium_pro' } }, { stripeSubscriptionId: 'sub_1', failedAt })));
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    expect(await syncPlan(ORG_ID, { sub: sub('suprah_premium_pro', { status: 'past_due' }) as any })).toBe(true);
    expect(stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_1');
    const [filter, update] = orgs.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: ORG_ID, 'planBilling.stripeSubscriptionId': 'sub_1' });
    expect(update.$set).toMatchObject({ 'subscription.tier': 'suprah_go', 'subscription.seatLimit': 5 });
    expect(update.$unset).toHaveProperty(['planBilling.stripeSubscriptionId']);
    expect(notifySuperAdmins).toHaveBeenCalledWith('Dealership plan ended: payment failed', expect.any(String));
  });

  it("a cancelled plan ends with Stripe's message; invoice messages are left to the invoice code", async () => {
    orgs.findOne.mockReturnValue(q({ _id: ORG_ID }));
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium' } }, { stripeSubscriptionId: 'sub_1', cancelAtPeriodEnd: true })));
    stripe.subscriptions.retrieve.mockResolvedValueOnce(sub('suprah_premium', { status: 'canceled' }));
    orgs.findOneAndUpdate.mockResolvedValue({ _id: ORG_ID });
    expect(await handlePlanEvent({ type: 'customer.subscription.deleted', data: { object: sub('suprah_premium', { status: 'canceled' }) } } as any)).toBe(true);
    expect(orgs.findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({ 'subscription.tier': 'suprah_go' });

    expect(await handlePlanEvent({ type: 'checkout.session.completed', data: { object: { mode: 'payment', metadata: { paymentId: 'inv-1' } } } } as any)).toBe(false);
    expect(await handlePlanEvent({ type: 'charge.refunded', data: { object: {} } } as any)).toBe(false);
  });
});

describe("super admins' plans by hand, and the routes", () => {
  it("can't be set over a plan the dealership pays for by card", async () => {
    orgs.findById.mockReturnValueOnce(q(org({}, { stripeSubscriptionId: 'sub_1' })));
    await expect(refuseManualPlanOverCard(ORG_ID)).rejects.toMatchObject({ statusCode: 409 });
    orgs.findById.mockReturnValueOnce(q(org()));
    await expect(refuseManualPlanOverCard(ORG_ID)).resolves.toBeUndefined();
    const src = (rel: string) => fs.readFileSync(path.join(__dirname, '../../src', rel), 'utf8');
    for (const rel of ['controllers/admin.controller.ts', 'controllers/organization.controller.ts']) {
      expect(src(rel)).toMatch(/await refuseManualPlanOverCard\(id\);/);
    }
  });

  it("the plan routes come before the invoice routes, act only for the owner and admins, and are limited per person", () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/payment.routes.ts'), 'utf8');
    expect(routes.indexOf("router.post('/plan/cancel'")).toBeLessThan(routes.indexOf("router.post('/:id/cancel'"));
    expect(routes.indexOf("router.get('/plan'")).toBeLessThan(routes.indexOf("router.get('/:id'"));
    expect(routes).toMatch(/router\.post\('\/plan\/checkout', planActionLimit, planBilling\.startCheckout\);/);
    const controller = fs.readFileSync(path.join(__dirname, '../../src/controllers/planBilling.controller.ts'), 'utf8');
    for (const handler of ['previewPlan', 'startCheckout', 'checkoutResult', 'leaveCheckout', 'change', 'cancel', 'cardLink']) {
      expect(controller).toMatch(new RegExp(`export const ${handler} = asyncHandler\\(async \\(req: Request, res: Response\\) => \\{\\s+(const user = )?await requirePlanManager\\(req\\);`));
    }
    // Stripe's plan messages are handled before the invoice ones.
    expect(fs.readFileSync(path.join(__dirname, '../../src/controllers/payment.controller.ts'), 'utf8')).toMatch(/if \(await handlePlanEvent\(event\)\) \{\s+return res\.json\(\{ received: true \}\);/);
  });

  it('reads the card-plan details without asking the database for a section and a field inside it (path collision)', () => {
    const { ORG_PLAN_SELECT } = jest.requireActual('../../src/services/planBilling.service');
    const RealOrganization = jest.requireActual('../../src/models/Organization.model').default;
    const query = RealOrganization.findById(ORG_ID).select(ORG_PLAN_SELECT);
    query._applyPaths();
    const paths = Object.keys(query._fields);
    for (const p of paths) expect(paths.filter((other: string) => other.startsWith(`${p}.`))).toEqual([]);
    expect(paths).toEqual(expect.arrayContaining(['planBilling.stripeSubscriptionId', 'planBilling.failedAt', 'subscription.tier', 'ownerId']));
    // Everyone else's reads of the dealership never include them.
    const plain = RealOrganization.findById(ORG_ID);
    plain._applyPaths();
    expect(Object.keys(plain._fields ?? {})).toEqual(expect.arrayContaining(['planBilling.stripeSubscriptionId']));
    expect(plain._fields['planBilling.stripeSubscriptionId']).toBe(0);
  });
});

describe('deep check fixes (2026-11-27)', () => {
  it('a failed payment Suprah notices first (someone opened the page) still tells everyone, once', async () => {
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium' } }, { stripeSubscriptionId: 'sub_1' })));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID }).mockResolvedValueOnce({ _id: ORG_ID });
    await syncPlan(ORG_ID, { sub: sub('suprah_premium', { status: 'past_due' }) as any });
    const first = orgs.findOneAndUpdate.mock.calls[0][1];
    expect(first.$set['subscription.status']).toBe('past_due');
    expect(first.$set).not.toHaveProperty(['planBilling.failedAt']);
    expect(orgs.findOneAndUpdate.mock.calls[1][1]).toEqual({ $set: { 'planBilling.failedAt': expect.any(Date), 'subscription.status': 'past_due' } });
    expect(notifyOrgAdmins).toHaveBeenCalledWith(ORG_ID, 'payment_failed', 'Plan payment failed', expect.any(String), expect.anything());
    expect(notifySuperAdmins).toHaveBeenCalledTimes(1);
  });

  it("an upgrade the bank wants to confirm doesn't claim the card was simply declined", async () => {
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium', status: 'active' } }, { stripeSubscriptionId: 'sub_1' })));
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium'));
    stripe.subscriptions.update.mockRejectedValueOnce(Object.assign(new Error('Requires action'), { type: 'StripeCardError', code: 'subscription_payment_intent_requires_action' }));
    await expect(changePlan(ORG_ID, 'suprah_premium_pro', USER_ID)).rejects.toMatchObject({ statusCode: 402, message: expect.stringMatching(/bank asked to confirm/) });
  });
});

describe('answers of 2026-11-27', () => {
  it('a plan Suprah set by hand (for example a trial) can be paid for by card, same plan', async () => {
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium', status: 'active' } })));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID });
    stripe.customers.create.mockResolvedValueOnce({ id: 'cus_1' });
    stripe.checkout.sessions.create.mockResolvedValueOnce({ id: 'cs_test_2', url: 'https://checkout.stripe.test/cs_test_2' });
    await expect(startPlanCheckout(ORG_ID, 'suprah_premium', { _id: USER_ID })).resolves.toEqual({ url: 'https://checkout.stripe.test/cs_test_2' });
  });

  it("a new owner gets Stripe's plan emails from the next payment or card update", async () => {
    orgs.findById.mockReturnValue(q(org({}, { stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' })));
    stripe.billingPortal.sessions.create.mockResolvedValueOnce({ url: 'https://billing.stripe.test/p/1' });
    stripe.customers.update.mockResolvedValueOnce({});
    const { cardUpdateLink } = await import('../../src/services/planBilling.service');
    expect(await cardUpdateLink(ORG_ID)).toBe('https://billing.stripe.test/p/1');
    expect(stripe.customers.update).toHaveBeenCalledWith('cus_1', { email: 'owner@dealer.com' });
  });
});

describe("online plan buying, the super admins' switch (2026-11-28)", () => {
  const closed = () => {
    clearPlanBuyingCache();
    settings.findOne.mockReturnValue(q({ value: { open: false } }));
  };
  const cardPlan = (tier: string, billing: Record<string, unknown> = {}) =>
    q(org({ subscription: { tier, status: 'active' } }, { stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1', cardLast4: '4242', ...billing }));

  it('is off until a super admin turns it on: nothing saved, or anything but on, counts as off', async () => {
    for (const saved of [null, { value: null }, { value: {} }, { value: { open: 'true' } }, { value: { open: 1 } }, { value: 'open' }, { value: { open: false } }]) {
      clearPlanBuyingCache();
      settings.findOne.mockReturnValueOnce(q(saved));
      expect(await planBuyingOpen()).toBe(false);
    }
    clearPlanBuyingCache();
    settings.findOne.mockReturnValueOnce(q({ value: { open: true } }));
    expect(await planBuyingOpen()).toBe(true);
    expect(settings.findOne).toHaveBeenCalledWith({ key: 'plan_buying' });
    // The Subscription page is told; off unless said otherwise.
    expect(planViewOf(org() as any, true).buyingOpen).toBe(false);
    expect(planViewOf(org() as any, true, true).buyingOpen).toBe(true);
  });

  it('while off: no new plan, upgrade or smaller plan, and nothing reaches Stripe (a plan Suprah set by hand stays as it is)', async () => {
    closed();
    orgs.findById.mockReturnValue(q(org({ subscription: { tier: 'suprah_premium_ultra', status: 'active' } })));
    for (const tier of ['suprah_premium_ultra', 'suprah_premium']) {
      await expect(startPlanCheckout(ORG_ID, tier, { _id: USER_ID })).rejects.toMatchObject({ statusCode: 403, message: PLAN_BUYING_CLOSED_MESSAGE });
    }
    expect(PLAN_BUYING_CLOSED_MESSAGE).toMatch(/isn't open yet.*support@suprahai\.com/);
    expect(orgs.findOneAndUpdate).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();

    orgs.findById.mockReturnValue(cardPlan('suprah_premium'));
    await expect(previewPlanChange(ORG_ID, 'suprah_premium_pro')).rejects.toMatchObject({ statusCode: 403 });
    for (const tier of ['suprah_premium_pro', 'suprah_premium_ultra']) {
      await expect(changePlan(ORG_ID, tier, USER_ID)).rejects.toMatchObject({ statusCode: 403, message: PLAN_BUYING_CLOSED_MESSAGE });
    }
    orgs.findById.mockReturnValue(cardPlan('suprah_premium_ultra'));
    await expect(changePlan(ORG_ID, 'suprah_premium', USER_ID)).rejects.toMatchObject({ statusCode: 403 });
    expect(stripe.invoices.createPreview).not.toHaveBeenCalled();
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(orgs.updateOne).not.toHaveBeenCalled();
  });

  it('while off, a plan already paid by card can still be cancelled, kept, have its card updated, and a page already paid still gives the plan', async () => {
    closed();
    orgs.findById.mockReturnValue(cardPlan('suprah_premium_ultra'));
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium_ultra'));
    stripe.subscriptions.update.mockResolvedValue({});
    expect(await changePlan(ORG_ID, 'suprah_go', USER_ID)).toBe('cancel_scheduled');
    orgs.findById.mockReturnValue(cardPlan('suprah_premium_ultra', { cancelAtPeriodEnd: true, scheduledTier: 'suprah_go' }));
    expect(await changePlan(ORG_ID, 'suprah_premium_ultra', USER_ID)).toBe('kept');

    stripe.billingPortal.sessions.create.mockResolvedValueOnce({ url: 'https://billing.stripe.test/p/2' });
    stripe.customers.update.mockResolvedValueOnce({});
    expect(await cardUpdateLink(ORG_ID)).toBe('https://billing.stripe.test/p/2');

    // Paid just before it was turned off: Stripe's message still gives the plan.
    stripe.subscriptions.retrieve.mockResolvedValue(sub('suprah_premium'));
    orgs.findById.mockReturnValue(q(org({}, { checkoutSessionId: 'cs_test_9' })));
    orgs.findOneAndUpdate.mockResolvedValueOnce({ _id: ORG_ID });
    const paid = {
      id: 'cs_test_9', mode: 'subscription', status: 'complete', payment_status: 'paid', subscription: 'sub_1',
      metadata: { kind: 'suprah_plan', organizationId: ORG_ID, tier: 'suprah_premium', userId: USER_ID },
    };
    expect(await applyPaidCheckout(paid as any)).toBe('applied');
  });

  it('super admins turn it on or off: only on or off is accepted, this server sees it at once, and the change is in the audit history', async () => {
    for (const bad of ['true', 1, null, undefined, { $ne: null }]) {
      await expect(savePlanBuying(bad, USER_ID)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(settings.findOneAndUpdate).not.toHaveBeenCalled();

    settings.findOne.mockReturnValue(q(null));
    expect(await savePlanBuying(true, USER_ID)).toBe(true);
    expect(settings.findOneAndUpdate).toHaveBeenCalledWith(
      { key: 'plan_buying' },
      { $set: expect.objectContaining({ value: expect.objectContaining({ open: true }) }) },
      { upsert: true, new: true },
    );
    expect(await planBuyingOpen()).toBe(true);
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'System', entityId: 'plan_buying', reason: 'Online plan buying turned on', performedBy: USER_ID, changes: { before: false, after: true },
    }));

    // Saving the same again isn't recorded twice; turning it off is.
    (AuditLog.create as jest.Mock).mockClear();
    settings.findOne.mockReturnValue(q({ value: { open: true } }));
    await savePlanBuying(true, USER_ID);
    expect(AuditLog.create).not.toHaveBeenCalled();
    expect(await savePlanBuying(false, USER_ID)).toBe(false);
    expect(await planBuyingOpen()).toBe(false);
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Online plan buying turned off', changes: { before: true, after: false } }));

    // Super admins only: the routes sit behind the super admin check.
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/admin.routes.ts'), 'utf8');
    const guard = routes.indexOf('router.use(requireSuperAdmin);');
    expect(guard).toBeGreaterThan(0);
    expect(routes.indexOf('router.get("/plan-buying", getPlanBuyingForAdmin);')).toBeGreaterThan(guard);
    expect(routes.indexOf('router.put("/plan-buying", updatePlanBuyingForAdmin);')).toBeGreaterThan(guard);
  });

  it("a developer's computer can open buying for testing without reading or saving the live switch; the live server ignores it", async () => {
    const saved = { env: process.env.NODE_ENV, open: process.env.PLAN_BUYING_TEST_OPEN };
    try {
      process.env.NODE_ENV = 'development';
      process.env.PLAN_BUYING_TEST_OPEN = 'true';
      settings.findOne.mockReturnValue(q({ value: { open: false } }));
      expect(await planBuyingOpen()).toBe(true);
      expect(settings.findOne).not.toHaveBeenCalled();
      // Admin shows the saved switch, not the computer's test switch.
      expect(await savedPlanBuyingOpen()).toBe(false);
      process.env.PLAN_BUYING_TEST_OPEN = 'yes';
      clearPlanBuyingCache();
      expect(await planBuyingOpen()).toBe(false);
      process.env.NODE_ENV = 'production';
      process.env.PLAN_BUYING_TEST_OPEN = 'true';
      clearPlanBuyingCache();
      expect(await planBuyingOpen()).toBe(false);
    } finally {
      process.env.NODE_ENV = saved.env;
      if (saved.open === undefined) delete process.env.PLAN_BUYING_TEST_OPEN;
      else process.env.PLAN_BUYING_TEST_OPEN = saved.open;
      clearPlanBuyingCache();
    }
  });
});
