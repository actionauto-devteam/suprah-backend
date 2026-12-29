import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import paymentController from '../controllers/payment.controller';
import * as planBilling from '../controllers/planBilling.controller';
import { ApiError } from '../utils/ApiError';
import auth from '../middleware/auth.middleware';
import { requireOrg } from '../middleware/org.middleware';
import authorize from '../middleware/role.middleware';
import { getDealershipSettings, updateDealershipSettings } from '../controllers/suprahPaySettings.controller';
import { requireFinanceAccess } from '../utils/financeAccess';
import {
  connectDealershipPayoutAccount,
  getDealershipPayoutAccount,
  getDealershipPayouts,
} from '../controllers/dealershipPayouts.controller';

const router = express.Router();

/** How often one person can act on the dealership's plan (2026-11-27). */
function planLimiter(max: number) {
  return rateLimit({
    windowMs: 10 * 60 * 1000,
    max,
    skip: () => process.env.SKIP_RATE_LIMIT === 'true',
    keyGenerator: (req: any) => (req.user?._id ? `plan:${String(req.user._id)}` : ipKeyGenerator(String(req.ip || ''))),
    handler: (_req, _res, next) => next(new ApiError(429, 'Too many tries on the Subscription page. Please wait a few minutes and try again.')),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { default: false },
  });
}
const planActionLimit = planLimiter(20);
const planCheckLimit = planLimiter(120);

/**
 * How often one device can use private pay links (2026-12-09). The links
 * can't be guessed (each is a long random secret), so this protects against
 * floods and keeps Stripe calls in check; people paying normally never reach it.
 */
function payLinkLimiter(name: string, max: number) {
  return rateLimit({
    windowMs: 10 * 60 * 1000,
    max,
    skip: () => process.env.SKIP_RATE_LIMIT === 'true',
    keyGenerator: (req: any) => `pay-link-${name}:${ipKeyGenerator(String(req.ip || ''))}`,
    handler: (_req, _res, next) => next(new ApiError(429, 'Too many tries. Please wait a few minutes and try again.')),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { default: false },
  });
}

router.post('/webhook', paymentController.handleStripeWebhook);

// Paying an invoice from its email or text, without a Suprah account. The
// link's secret is checked on every request; nothing else is reachable here.
router.post('/pay-link/view', payLinkLimiter('view', 60), paymentController.viewPayLink);
router.post('/pay-link/checkout', payLinkLimiter('checkout', 15), paymentController.payWithPayLink);
router.post('/pay-link/email-receipt', payLinkLimiter('receipt', 10), paymentController.emailPayLinkReceipt);

router.use(auth());

router.get('/my-payments', paymentController.getMyPaymentsAsCustomer);

router.post('/create-customer-intent', paymentController.createCustomerPaymentIntent);
router.post('/confirm-customer', paymentController.confirmCustomerPayment);

router.post('/create-customer-checkout', paymentController.createCustomerCheckoutSession);
router.get('/checkout-session/:sessionId', paymentController.getCheckoutSessionStatus);

router.post('/:id/cancel-mine', paymentController.cancelMyPayment);
router.post('/:id/left-checkout', paymentController.leaveCheckout);
// Back on SuprahPay after Stripe's page (2026-11-25).
router.post('/checkout-return', paymentController.returnFromCheckout);

// Everything below works on the dealership's own payment records (the list,
// totals, sending requests, refunds), so only its staff may use it. Customers
// use the routes above, which only touch invoices sent to their own email.
router.use(
  authorize(
    ['super_admin', 'admin', 'employee'],
    "Only your dealership's staff can view or manage payments.",
  ),
);
// Staff payment reads query by req.orgId. A missing org id drops that filter.
router.use(requireOrg);

router.get('/stats', paymentController.getPaymentStats);
router.get('/balance', paymentController.getBillingBalance);
router.get('/pending', paymentController.getPendingPayments);

// The dealership's SuprahPay settings (2026-11-21): any staff can read them; admins change them.
router.get('/settings', getDealershipSettings);
router.put(
  '/settings',
  authorize(['super_admin', 'admin'], "Only your dealership's admins can change SuprahPay settings."),
  updateDealershipSettings,
);

// Suprah's weekly payouts to the dealership (2026-11-21): staff can see them;
// only admins set up the Stripe payout account.
router.get('/payouts', getDealershipPayouts);
router.get('/payout-account', getDealershipPayoutAccount);
router.post(
  '/payout-account/connect',
  authorize(['super_admin', 'admin'], "Only your dealership's admins can set up the payout account."),
  connectDealershipPayoutAccount,
);

// Shipping bills from Suprah for the dealership's own loads (2026-11-25).
router.get('/suprah-bills', paymentController.getSuprahBills);
router.post('/suprah-bills/:id/pay', requireFinanceAccess, paymentController.paySuprahBill);
router.post('/suprah-bills/:id/check', paymentController.checkSuprahBill);

// The dealership's plan, paid by card (2026-11-27): any staff can see it; the
// owner and admins buy, change or cancel it (checked in the handlers).
router.get('/plan', planCheckLimit, planBilling.getPlan);
// Which features this dealership's plan locks (2026-11-27, Phase 2a): read by every staff page.
router.get('/plan/access', planBilling.getPlanAccess);
// Which cars customers see when the plan's listing cap applies (2026-11-28, Phase 2b): Inventory.
router.get('/plan/listings', planCheckLimit, planBilling.getPlanListings);
router.get('/plan/preview', planActionLimit, planBilling.previewPlan);
router.post('/plan/checkout', planActionLimit, planBilling.startCheckout);
router.get('/plan/checkout/:sessionId', planCheckLimit, planBilling.checkoutResult);
router.post('/plan/checkout-leave', planCheckLimit, planBilling.leaveCheckout);
router.post('/plan/change', planActionLimit, planBilling.change);
router.post('/plan/cancel', planActionLimit, planBilling.cancel);
router.post('/plan/card', planActionLimit, planBilling.cardLink);
router.get('/', paymentController.getPayments);
// Sending, editing, cancelling and refunding need Finance access (2026-11-21);
// every staff member can still view payments.
router.post('/', requireFinanceAccess, paymentController.createPayment);

router.post('/create-intent', requireFinanceAccess, paymentController.createPaymentIntent);
router.post('/confirm', requireFinanceAccess, paymentController.confirmPayment);

router.get('/:id', paymentController.getPaymentById);
router.patch('/:id', requireFinanceAccess, paymentController.updatePayment);
router.post('/:id/cancel', requireFinanceAccess, paymentController.cancelPayment);
router.post('/:id/refund', requireFinanceAccess, paymentController.refundPayment);
router.post('/:id/request', requireFinanceAccess, paymentController.requestPaymentFromCustomer);

export default router;