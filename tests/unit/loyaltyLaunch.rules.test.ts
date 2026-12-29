import {
  applyRewardCaps,
  hasConfiguredCap,
  isRealizedVehicleBusiness,
  isShippingRelatedPayment,
  perkIsActivatable,
  viewSettings,
  LAUNCH_DEFAULTS,
} from '../../src/services/loyaltyLaunch.service';
import { customerPortalReadiness } from '../../src/services/customerPortalReadiness.service';
import { firstNameOf, isEnumerableMemberId } from '../../src/services/memberVerification.service';
import { SUPPORT_FALLBACK_EMAIL, UNLINKED_SUPPORT_MESSAGE, supportRoutingPayload } from '../../src/services/customerDealership.service';

describe('loyalty launch defaults', () => {
  it('keeps dealer-funded cash, withdrawals, and member pricing off with no invented amounts', () => {
    expect(LAUNCH_DEFAULTS.automaticCashReferralPayouts).toBe(false);
    expect(LAUNCH_DEFAULTS.cashWithdrawalsEnabled).toBe(false);
    expect(LAUNCH_DEFAULTS.memberPricingEnabled).toBe(false);
    expect(LAUNCH_DEFAULTS.referralRewardAmount).toBeNull();
    expect(LAUNCH_DEFAULTS.counterOfferText).toBe('');
    expect(LAUNCH_DEFAULTS.counterOfferTerms).toBe('');
    expect(viewSettings(null, 'org-1').configured).toBe(false);
  });

  it('requires a cap before member pricing or dealer rewards can be treated as configured', () => {
    expect(hasConfiguredCap(null, null)).toBe(false);
    expect(hasConfiguredCap(50, null)).toBe(true);
    expect(hasConfiguredCap(null, 0.1)).toBe(true);
  });
});

describe('realized business and shipping', () => {
  it('treats a succeeded vehicle payment as realized business', () => {
    expect(isRealizedVehicleBusiness({ status: 'succeeded', purpose: 'vehicle' })).toBe(true);
    expect(isRealizedVehicleBusiness({ status: 'succeeded', quoteId: 'q1' })).toBe(true);
  });

  it('does not treat shipping, loads, aftermarket, or unpaid invoices as realized vehicle business', () => {
    expect(isRealizedVehicleBusiness({ status: 'succeeded', purpose: 'shipping', loadId: 'l1' })).toBe(false);
    expect(isRealizedVehicleBusiness({ status: 'succeeded', loadId: 'l1' })).toBe(false);
    expect(isRealizedVehicleBusiness({ status: 'succeeded', source: 'aftermarket' })).toBe(false);
    expect(isRealizedVehicleBusiness({ status: 'pending', purpose: 'vehicle' })).toBe(false);
    expect(isShippingRelatedPayment({ purpose: 'shipping', loadId: 'l1' })).toBe(true);
    expect(isShippingRelatedPayment({ loadId: 'l1' })).toBe(true);
  });
});

describe('reward caps', () => {
  it('does not invent a payout when the amount is missing', () => {
    expect(applyRewardCaps({ requestedAmount: 0, alreadySpent: 0, capPerCustomer: 100 })).toEqual({
      allowed: false,
      amount: 0,
      reason: 'amount_missing',
    });
  });

  it('stops at the per-customer cap', () => {
    expect(applyRewardCaps({ requestedAmount: 40, alreadySpent: 80, capPerCustomer: 100 })).toEqual({
      allowed: true,
      amount: 20,
    });
    expect(applyRewardCaps({ requestedAmount: 40, alreadySpent: 100, capPerCustomer: 100 }).reason).toBe('customer_cap_reached');
  });

  it('refuses a share-of-margin cap when margin is unknown', () => {
    expect(applyRewardCaps({
      requestedAmount: 40,
      alreadySpent: 0,
      maxShareOfMargin: 0.1,
      saleMargin: null,
    }).reason).toBe('margin_unknown');
  });
});

describe('perk activation', () => {
  it('keeps dealer-funded perks inactive until cost and a cap are entered', () => {
    expect(perkIsActivatable({ funding: 'dealer', name: 'Detail', costAmount: null, capPerCustomer: 25 })).toMatch(/cost/);
    expect(perkIsActivatable({ funding: 'dealer', name: 'Detail', costAmount: 15 })).toMatch(/cap/);
    expect(perkIsActivatable({ funding: 'dealer', name: 'Detail', costAmount: 15, capPerCustomer: 30 })).toBeNull();
    expect(perkIsActivatable({ funding: 'partner', name: 'Oil change access' })).toBeNull();
  });
});

describe('counter verification tokens', () => {
  it('rejects enumerable member ids', () => {
    expect(isEnumerableMemberId('64b0f0c2a1b2c3d4e5f60789')).toBe(true);
    expect(isEnumerableMemberId('not-an-id')).toBe(false);
  });

  it('reveals only a first name', () => {
    expect(firstNameOf({ name: 'Alex Rivera' })).toBe('Alex');
  });
});

describe('portal readiness and support fallback', () => {
  it('marks launch sections ready and leaves aftermarket and SuprahPay unfinished', () => {
    const readiness = customerPortalReadiness();
    expect(readiness.readyPaths).toEqual([
      '/customer/membership',
      '/customer/refer',
      '/customer/network',
      '/customer/support',
      '/customer/call-center',
    ]);
    expect(readiness.unfinishedPaths).toEqual(['/customer/aftermarket', '/customer/payments']);
    expect(readiness.sections.find((section) => section.id === 'aftermarket')?.mode).toBe('browse_and_ask');
  });

  it('uses the existing support email for unlinked accounts', () => {
    const payload = supportRoutingPayload({ linked: false, fallback: { channel: 'email', email: SUPPORT_FALLBACK_EMAIL, message: UNLINKED_SUPPORT_MESSAGE } });
    expect(payload.fallback?.email).toBe('support@suprahai.com');
    expect(UNLINKED_SUPPORT_MESSAGE).toContain('support@suprahai.com');
  });
});
