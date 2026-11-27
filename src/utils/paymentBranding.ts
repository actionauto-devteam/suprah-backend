import type Stripe from 'stripe';

/**
 * SuprahPay's look on Stripe's payment page (2026-11-25): the seller's name
 * at the top (the dealership for its invoices, B8; Suprah AI for Suprah's own
 * plans), SuprahPay's green button and rounded corners.
 */
export function suprahPayPageBranding(sellerName: string): Stripe.Checkout.SessionCreateParams.BrandingSettings {
  return {
    display_name: sellerName.slice(0, 100),
    button_color: '#16A34A',
    border_style: 'rounded',
    font_family: 'be_vietnam_pro',
  };
}

/** The line above Stripe's Pay button. */
export const SUPRAHPAY_PAGE_NOTE =
  "Secured by SuprahPay, Suprah AI's payment service. Your card details go straight to Stripe; Suprah never stores them.";

/**
 * The dealership's name on the customer's card statement (2026-11-21).
 * Stripe joins this to Suprah's own statement name, and the whole line is at
 * most 22 characters, so it is kept short: capital letters, numbers and
 * spaces only, up to 10 characters, with at least one letter.
 */
export function statementSuffixFor(name: string | null | undefined): string | undefined {
  const cleaned = String(name ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 10)
    .trim();
  return /[A-Z]/.test(cleaned) ? cleaned : undefined;
}
