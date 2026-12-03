import Stripe from 'stripe';
import logger from '../utils/logger';
import { isStripeError, isTemporaryStripeError, stripeErrorForLog } from '../utils/stripeErrors';

/**
 * Payout accounts for dealerships and drivers (2026-12-02).
 *
 * Stripe blocks the older way of creating connected accounts (Accounts v1,
 * POST /v1/accounts) for new Stripe accounts such as Suprah's new one, so a
 * payout account is now created with Accounts v2 (POST /v2/core/accounts):
 * an account that only RECEIVES Suprah's transfers (the recipient
 * configuration), with Stripe's Express Dashboard and Stripe's own sign-up
 * pages, the same set-up as before. Suprah is responsible for the account's
 * fees and losses, as it already was with Express accounts.
 *
 * Everything after creation stays as it was: the setup link, the status check
 * and the payouts use the same v1 requests, which Stripe keeps working for
 * accounts made either way. Two fallbacks keep today's behaviour wherever the
 * newer way isn't available:
 * - a Stripe account where Accounts v2 is switched off (for example Suprah's
 *   older Stripe account) still creates the account the older way;
 * - if Stripe refuses the older setup link for an account, the Accounts v2
 *   setup link is tried once (it needs https addresses).
 */

type PayoutStripe = Pick<Stripe, 'accounts' | 'accountLinks' | 'v2'>;

export type PayoutAccountOwner =
  | { kind: 'dealership'; email: string; name: string; organizationId: string }
  | { kind: 'driver'; email: string; userId: string };

/** Stripe codes meaning Accounts v2 isn't available to this Stripe account. */
const ACCOUNTS_V2_OFF = new Set(['accounts_v2_access_blocked', 'non_connect_platform_accounts_v2_access_blocked']);

const codeOf = (error: unknown): string =>
  error && typeof error === 'object' ? String((error as { code?: unknown }).code ?? '') : '';

/** Accounts v2 is switched off for this Stripe account, so the older way is used. */
export function accountsV2Unavailable(error: unknown): boolean {
  return isStripeError(error) && ACCOUNTS_V2_OFF.has(codeOf(error));
}

const idsOf = (owner: PayoutAccountOwner): Record<string, string> =>
  owner.kind === 'dealership' ? { organizationId: owner.organizationId } : { userId: owner.userId };

/** The Accounts v2 request: a US account that only receives Suprah's transfers. */
export function payoutAccountV2Params(owner: PayoutAccountOwner): Stripe.V2.Core.AccountCreateParams {
  const name = owner.kind === 'dealership' ? owner.name.trim().slice(0, 100) : '';
  return {
    contact_email: owner.email,
    ...(name ? { display_name: name } : {}),
    dashboard: 'express',
    identity: {
      country: 'us',
      // Dealerships sign up as companies, as before; drivers choose on Stripe's pages.
      ...(owner.kind === 'dealership' ? { entity_type: 'company' as const } : {}),
    },
    defaults: {
      currency: 'usd',
      // Stripe requires both to be the platform when the account uses the Express Dashboard.
      responsibilities: { fees_collector: 'application', losses_collector: 'application' },
      ...(name ? { profile: { doing_business_as: name } } : {}),
    },
    configuration: {
      recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
    },
    metadata: idsOf(owner),
  };
}

/** The older Accounts v1 request, exactly as Suprah sent it before 2026-12-02. */
export function payoutAccountV1Params(owner: PayoutAccountOwner): Stripe.AccountCreateParams {
  if (owner.kind === 'dealership') {
    return {
      type: 'express',
      country: 'US',
      business_type: 'company',
      email: owner.email,
      business_profile: { name: owner.name.trim().slice(0, 100) || undefined },
      capabilities: { transfers: { requested: true } },
      metadata: { organizationId: owner.organizationId },
    };
  }
  return {
    type: 'express',
    email: owner.email,
    capabilities: { transfers: { requested: true } },
    metadata: { userId: owner.userId },
  };
}

/** Creates the payout account in Stripe and returns its id. Stripe's refusals are thrown as they came. */
export async function createPayoutAccount(stripe: PayoutStripe, owner: PayoutAccountOwner): Promise<string> {
  try {
    const account = await stripe.v2.core.accounts.create(payoutAccountV2Params(owner));
    return account.id;
  } catch (error) {
    if (!accountsV2Unavailable(error)) throw error;
    logger.info({ ...idsOf(owner), ...stripeErrorForLog(error) }, 'Accounts v2 is off in this Stripe account: payout account created the older way');
  }
  const account = await stripe.accounts.create(payoutAccountV1Params(owner));
  return account.id;
}

/**
 * A link to Stripe's sign-up pages for the payout account. The older link is
 * used first (it works for accounts made either way and allows the http
 * address of a developer's computer); if Stripe refuses it, the Accounts v2
 * link is tried once. Stripe's first refusal is the one thrown.
 */
export async function payoutSetupLink(
  stripe: PayoutStripe,
  accountId: string,
  urls: { refresh: string; return: string },
  logIds: Record<string, string> = {},
): Promise<string> {
  try {
    const link = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: urls.refresh,
      return_url: urls.return,
      type: 'account_onboarding',
    });
    return link.url;
  } catch (error) {
    // A busy or unreachable Stripe isn't a refusal: no second request.
    if (!isStripeError(error) || isTemporaryStripeError(error)) throw error;
    try {
      const link = await stripe.v2.core.accountLinks.create({
        account: accountId,
        use_case: {
          type: 'account_onboarding',
          account_onboarding: { configurations: ['recipient'], refresh_url: urls.refresh, return_url: urls.return },
        },
      });
      logger.info({ ...logIds, ...stripeErrorForLog(error) }, 'Payout setup link made with Accounts v2 after the older link was refused');
      return link.url;
    } catch (second) {
      logger.warn({ ...logIds, ...stripeErrorForLog(second) }, 'Accounts v2 payout setup link refused too');
      throw error;
    }
  }
}
