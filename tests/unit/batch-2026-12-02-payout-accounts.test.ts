/**
 * Payout accounts with Stripe's Accounts v2 (2026-12-02). Suprah's new Stripe
 * account refuses the older way of creating payout accounts (POST
 * /v1/accounts), so dealership and driver payout accounts are created with
 * POST /v2/core/accounts. These check the request Stripe gets, the fallbacks
 * that keep today's behaviour, and that nothing private reaches the log.
 * Stripe itself is a stand-in.
 */
import logger from '../../src/utils/logger';
import {
  accountsV2Unavailable,
  createPayoutAccount,
  payoutAccountV1Params,
  payoutAccountV2Params,
  payoutSetupLink,
} from '../../src/services/stripePayoutAccounts.service';

const DEALERSHIP = { kind: 'dealership' as const, email: 'owner@example.com', name: '  Action Auto Utah  ', organizationId: 'org-1' };
const DRIVER = { kind: 'driver' as const, email: 'driver@example.com', userId: 'drv-1' };
const URLS = { refresh: 'http://localhost:3000/billing?payoutAccount=refresh', return: 'http://localhost:3000/billing?payoutAccount=done' };

const stripeError = (type: string, code?: string) => Object.assign(new Error('Stripe said no to owner@example.com'), { type, code, requestId: 'req_1' });
const V2_OFF = () => stripeError('StripeInvalidRequestError', 'accounts_v2_access_blocked');
const REFUSED = () => stripeError('StripeInvalidRequestError', 'invalid_fields');
const UNREACHABLE = () => stripeError('StripeConnectionError');

function fakeStripe() {
  return {
    accounts: { create: jest.fn() },
    accountLinks: { create: jest.fn() },
    v2: { core: { accounts: { create: jest.fn() }, accountLinks: { create: jest.fn() } } },
  };
}
type FakeStripe = ReturnType<typeof fakeStripe>;
const asStripe = (s: FakeStripe) => s as unknown as Parameters<typeof createPayoutAccount>[0];
const logged = (spy: jest.SpyInstance) => JSON.stringify(spy.mock.calls);

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
});
afterEach(() => jest.restoreAllMocks());

describe('the Accounts v2 request', () => {
  it('a dealership: a US company that only receives Suprah transfers, with the Express Dashboard', () => {
    expect(payoutAccountV2Params(DEALERSHIP)).toEqual({
      contact_email: 'owner@example.com',
      display_name: 'Action Auto Utah',
      dashboard: 'express',
      identity: { country: 'us', entity_type: 'company' },
      defaults: {
        currency: 'usd',
        responsibilities: { fees_collector: 'application', losses_collector: 'application' },
        profile: { doing_business_as: 'Action Auto Utah' },
      },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
      metadata: { organizationId: 'org-1' },
    });
  });

  it('a driver: the same set-up, and the driver chooses individual or company on Stripe\'s pages', () => {
    const params = payoutAccountV2Params(DRIVER);
    expect(params).toEqual({
      contact_email: 'driver@example.com',
      dashboard: 'express',
      identity: { country: 'us' },
      defaults: { currency: 'usd', responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
      metadata: { userId: 'drv-1' },
    });
    expect(params).not.toHaveProperty('display_name');
  });

  it('a very long dealership name is cut to 100 characters, and an empty one is left out', () => {
    expect(payoutAccountV2Params({ ...DEALERSHIP, name: 'A'.repeat(150) }).display_name).toHaveLength(100);
    const unnamed = payoutAccountV2Params({ ...DEALERSHIP, name: '   ' });
    expect(unnamed).not.toHaveProperty('display_name');
    expect(unnamed.defaults).not.toHaveProperty('profile');
  });

  it('the older request is exactly what Suprah sent before', () => {
    expect(payoutAccountV1Params(DEALERSHIP)).toEqual({
      type: 'express',
      country: 'US',
      business_type: 'company',
      email: 'owner@example.com',
      business_profile: { name: 'Action Auto Utah' },
      capabilities: { transfers: { requested: true } },
      metadata: { organizationId: 'org-1' },
    });
    expect(payoutAccountV1Params(DRIVER)).toEqual({
      type: 'express',
      email: 'driver@example.com',
      capabilities: { transfers: { requested: true } },
      metadata: { userId: 'drv-1' },
    });
  });
});

describe('creating the payout account', () => {
  it('uses Accounts v2, and never the older way when v2 works', async () => {
    const stripe = fakeStripe();
    stripe.v2.core.accounts.create.mockResolvedValueOnce({ id: 'acct_v2' });
    await expect(createPayoutAccount(asStripe(stripe), DEALERSHIP)).resolves.toBe('acct_v2');
    expect(stripe.v2.core.accounts.create).toHaveBeenCalledWith(payoutAccountV2Params(DEALERSHIP));
    expect(stripe.accounts.create).not.toHaveBeenCalled();
  });

  it('a Stripe account with Accounts v2 switched off still gets a payout account the older way', async () => {
    const stripe = fakeStripe();
    stripe.v2.core.accounts.create.mockRejectedValueOnce(V2_OFF());
    stripe.accounts.create.mockResolvedValueOnce({ id: 'acct_v1' });
    await expect(createPayoutAccount(asStripe(stripe), DRIVER)).resolves.toBe('acct_v1');
    expect(stripe.accounts.create).toHaveBeenCalledWith(payoutAccountV1Params(DRIVER));
    expect(logged(info)).toContain('accounts_v2_access_blocked');
    expect(logged(info)).not.toMatch(/driver@example\.com|Stripe said no/);
  });

  it('any other refusal, or Stripe being unreachable, is passed on without trying the older way', async () => {
    for (const error of [REFUSED(), UNREACHABLE(), new TypeError('boom')]) {
      const stripe = fakeStripe();
      stripe.v2.core.accounts.create.mockRejectedValueOnce(error);
      await expect(createPayoutAccount(asStripe(stripe), DEALERSHIP)).rejects.toBe(error);
      expect(stripe.accounts.create).not.toHaveBeenCalled();
    }
  });

  it('only Stripe errors with an Accounts v2 code count as "v2 is off"', () => {
    expect(accountsV2Unavailable(V2_OFF())).toBe(true);
    expect(accountsV2Unavailable(stripeError('StripeInvalidRequestError', 'non_connect_platform_accounts_v2_access_blocked'))).toBe(true);
    expect(accountsV2Unavailable(REFUSED())).toBe(false);
    expect(accountsV2Unavailable({ code: 'accounts_v2_access_blocked' })).toBe(false);
    expect(accountsV2Unavailable(null)).toBe(false);
  });
});

describe('the link to Stripe\'s sign-up pages', () => {
  it('uses the same link as before when Stripe accepts it', async () => {
    const stripe = fakeStripe();
    stripe.accountLinks.create.mockResolvedValueOnce({ url: 'https://connect.stripe.com/setup/v1' });
    await expect(payoutSetupLink(asStripe(stripe), 'acct_1', URLS)).resolves.toBe('https://connect.stripe.com/setup/v1');
    expect(stripe.accountLinks.create).toHaveBeenCalledWith({
      account: 'acct_1', refresh_url: URLS.refresh, return_url: URLS.return, type: 'account_onboarding',
    });
    expect(stripe.v2.core.accountLinks.create).not.toHaveBeenCalled();
  });

  it('if Stripe refuses that link, the Accounts v2 link for a payout account is tried once', async () => {
    const stripe = fakeStripe();
    stripe.accountLinks.create.mockRejectedValueOnce(REFUSED());
    stripe.v2.core.accountLinks.create.mockResolvedValueOnce({ url: 'https://accounts.stripe.com/r/acct_1' });
    await expect(payoutSetupLink(asStripe(stripe), 'acct_1', URLS, { orgId: 'org-1' })).resolves.toBe('https://accounts.stripe.com/r/acct_1');
    expect(stripe.v2.core.accountLinks.create).toHaveBeenCalledWith({
      account: 'acct_1',
      use_case: {
        type: 'account_onboarding',
        account_onboarding: { configurations: ['recipient'], refresh_url: URLS.refresh, return_url: URLS.return },
      },
    });
    expect(logged(info)).toContain('org-1');
  });

  it('when both links are refused, Stripe\'s first refusal is the one passed on', async () => {
    const stripe = fakeStripe();
    const first = REFUSED();
    stripe.accountLinks.create.mockRejectedValueOnce(first);
    stripe.v2.core.accountLinks.create.mockRejectedValueOnce(stripeError('StripeInvalidRequestError', 'configs_must_match_to_use_account_links'));
    await expect(payoutSetupLink(asStripe(stripe), 'acct_1', URLS)).rejects.toBe(first);
    expect(logged(warn)).toContain('configs_must_match_to_use_account_links');
    expect(logged(warn)).not.toMatch(/owner@example\.com|Stripe said no/);
  });

  it('Stripe being unreachable, or a fault in Suprah, never sends a second link request', async () => {
    for (const error of [UNREACHABLE(), new TypeError('boom')]) {
      const stripe = fakeStripe();
      stripe.accountLinks.create.mockRejectedValueOnce(error);
      await expect(payoutSetupLink(asStripe(stripe), 'acct_1', URLS)).rejects.toBe(error);
      expect(stripe.v2.core.accountLinks.create).not.toHaveBeenCalled();
    }
  });
});

describe('a refused driver payout: whose problem it is (2026-12-03)', () => {
  it("only a refusal about the driver's payout account counts as the driver's to fix", () => {
    const { isDriverAccountProblem } = jest.requireActual('../../src/utils/stripeErrors');
    expect(isDriverAccountProblem({ type: 'StripeInvalidRequestError', code: 'account_invalid' })).toBe(true);
    expect(isDriverAccountProblem({ type: 'StripeInvalidRequestError', code: 'balance_insufficient' })).toBe(false);
    expect(isDriverAccountProblem({ type: 'StripeConnectionError' })).toBe(false);
    expect(isDriverAccountProblem({ type: 'StripeRateLimitError' })).toBe(false);
    expect(isDriverAccountProblem(new TypeError('boom'))).toBe(false);
  });
});
