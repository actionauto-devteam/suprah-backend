/**
 * SuprahPay fixed fee (2026-12-11): super admins can add a fixed amount per
 * payment to Suprah's percentage fee (for example 2.9% + $0.30). It starts at
 * $0, each invoice keeps the fee it was made with, and the fee is never more
 * than what a payment kept, so a fully refunded payment has no fee. Stripe,
 * the database and notifications are stand-ins.
 */
jest.mock('stripe', () => {
  const instance = {
    webhooks: { constructEvent: jest.fn() },
    paymentIntents: { retrieve: jest.fn(), create: jest.fn(), cancel: jest.fn() },
    charges: { retrieve: jest.fn() },
    customers: { list: jest.fn(), create: jest.fn(), retrieve: jest.fn((id: string) => Promise.resolve({ id })) },
    checkout: { sessions: { retrieve: jest.fn(), create: jest.fn(), expire: jest.fn() } },
    accounts: { retrieve: jest.fn(), create: jest.fn() },
    accountLinks: { create: jest.fn() },
    v2: { core: { accounts: { create: jest.fn() }, accountLinks: { create: jest.fn() } } },
    transfers: { create: jest.fn(), list: jest.fn() },
    refunds: { create: jest.fn() },
  };
  return { __esModule: true, default: jest.fn(() => instance), instance };
});
jest.mock('../../src/models/Payment.model', () => ({
  __esModule: true,
  default: { create: jest.fn(), findOne: jest.fn(), findById: jest.fn(), find: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(), aggregate: jest.fn() },
}));
jest.mock('../../src/models/Load.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), findOne: jest.fn(), find: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), find: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn(), countDocuments: jest.fn() },
}));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findById: jest.fn(), find: jest.fn() } }));
jest.mock('../../src/models/SystemConfig.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() } }));
jest.mock('../../src/models/DealershipPayout.model', () => ({ __esModule: true, default: { aggregate: jest.fn(), find: jest.fn() } }));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/models/AftermarketProduct.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/models/AftermarketOrder.model', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/storage.service', () => ({ storageService: {}, BucketType: {} }));
jest.mock('../../src/services/referral.service', () => ({ __esModule: true, default: { processPaymentReward: jest.fn() } }));
jest.mock('../../src/services/membership.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/activity.service', () => ({
  __esModule: true,
  default: { createActivity: jest.fn(() => Promise.resolve()), logFinancialActivity: jest.fn(() => Promise.resolve()) },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ getSocketIO: () => null, emitToUser: jest.fn(), emitToOrg: jest.fn(), streamLogToAdmins: jest.fn() }));
jest.mock('../../src/socket/supraspace.socket', () => ({ getIO: () => null }));
jest.mock('../../src/utils/safeNotification', () => ({ safeCreateNotification: jest.fn(() => Promise.resolve()), notifyOrgAdmins: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/utils/signedUrlCache', () => ({ getSignedProofUrl: jest.fn(() => Promise.resolve(null)) }));
jest.mock('../../src/services/invoiceDelivery.service', () => ({
  emailInvoiceInBackground: jest.fn(),
  sendInvoiceToCustomer: jest.fn(),
  deliverySummary: jest.fn(() => ''),
}));

import Payment from '../../src/models/Payment.model';
import Load from '../../src/models/Load.model';
import Organization from '../../src/models/Organization.model';
import User from '../../src/models/User.model';
import SystemConfig from '../../src/models/SystemConfig.model';
import DealershipPayout from '../../src/models/DealershipPayout.model';
import AftermarketProduct from '../../src/models/AftermarketProduct.model';
import AuditLog from '../../src/models/AuditLog.model';
import {
  FEE_FIXED_MAX,
  clearPlatformSettingsCache,
  dealershipForPayments,
  invoiceFeeFields,
  platformSettingsChange,
  platformSettingsFrom,
} from '../../src/services/suprahPaySettings.service';
import * as settingsController from '../../src/controllers/suprahPaySettings.controller';
import paymentController from '../../src/controllers/payment.controller';
import aftermarketController from '../../src/controllers/aftermarket.controller';
import { issueLoadInvoice, issueVehicleInvoice } from '../../src/services/loadBilling.service';
import { owedByDealership } from '../../src/services/dealershipPayouts.service';
import { dealershipShare, owedFor } from '../../src/utils/dealershipPayouts';
import { SUPRAH_BILLING_ORG } from '../../src/utils/loadBilling';

const stripe = (jest.requireMock('stripe') as { instance: any }).instance;
const payments = Payment as unknown as Record<string, jest.Mock>;
const loads = Load as unknown as Record<string, jest.Mock>;
const orgs = Organization as unknown as Record<string, jest.Mock>;
const users = User as unknown as Record<string, jest.Mock>;
const configs = SystemConfig as unknown as Record<string, jest.Mock>;
const payouts = DealershipPayout as unknown as Record<string, jest.Mock>;
const products = AftermarketProduct as unknown as Record<string, jest.Mock>;

const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';
const LOAD_ID = '64b7f0c2a1b2c3d4e5f60a01';
const SUPER = { _id: 'sa-1', role: 'super_admin' };
const STAFF = { _id: 'staff-1', role: 'employee', name: 'Sam' };
/** 2.9% + $0.30, the example the fee was asked for with. */
const CARD_LIKE = { feePercent: 2.9, feeFixed: 0.3, maxPaymentAmount: 999_999.99 };

/** A database read that can be chained (.select/.lean/...) and awaited. */
function q(value: unknown) {
  const query: any = { then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail) };
  for (const step of ['select', 'populate', 'sort', 'limit', 'lean']) query[step] = jest.fn(() => query);
  return query;
}
function call(handler: any, req: Record<string, unknown>): Promise<{ res: any; error: any }> {
  return new Promise((resolve) => {
    const res: any = { statusCode: 200 };
    res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
    res.json = jest.fn((body: unknown) => { res.body = body; resolve({ res, error: undefined }); return res; });
    handler({ headers: {}, params: {}, body: {}, query: {}, ...req }, res, (error: unknown) => resolve({ res, error }));
  });
}
/** SuprahPay on for the dealership, and Suprah's saved settings (null = nothing saved yet). */
function suprahPay(platform: Record<string, unknown> | null) {
  orgs.findById.mockReturnValue(q({ _id: ORG_ID, name: 'Action Auto Utah', subscription: { tier: 'suprah_origin' } }));
  configs.findOne.mockReturnValue(q(platform ? { value: platform } : null));
}

beforeEach(() => {
  jest.resetAllMocks();
  clearPlatformSettingsCache();
  stripe.customers.retrieve.mockImplementation((id: string) => Promise.resolve({ id }));
  (AuditLog.create as jest.Mock).mockResolvedValue(undefined);
});

describe('fixed fee: the setting', () => {
  it('is dollars and cents from $0 to $100; anything else is refused with a plain message', () => {
    expect(FEE_FIXED_MAX).toBe(100);
    expect(platformSettingsChange({ feeFixed: 0.3 })).toEqual({ ok: true, change: { feeFixed: 0.3 } });
    expect(platformSettingsChange({ feeFixed: '0.30', feePercent: '2.9' })).toEqual({ ok: true, change: { feePercent: 2.9, feeFixed: 0.3 } });
    expect(platformSettingsChange({ feeFixed: 0 })).toEqual({ ok: true, change: { feeFixed: 0 } });
    expect(platformSettingsChange({ feeFixed: 100 })).toEqual({ ok: true, change: { feeFixed: 100 } });
    for (const bad of [-0.01, 100.01, 0.305, 'abc', '', null, true, { $gt: 0 }, [0.3], Number.NaN, Number.POSITIVE_INFINITY]) {
      const checked = platformSettingsChange({ feeFixed: bad });
      expect(checked).toEqual({ ok: false, message: 'Enter the fixed fee in dollars and cents, from $0 to $100, for example 0.30.' });
    }
  });

  it('starts at $0: nothing saved, or a broken saved value, means no fixed fee', () => {
    expect(platformSettingsFrom(undefined).feeFixed).toBe(0);
    expect(platformSettingsFrom({ feePercent: 2.9 }).feeFixed).toBe(0);
    for (const broken of [-1, 101, 'lots', 0.305, null]) expect(platformSettingsFrom({ feeFixed: broken }).feeFixed).toBe(0);
    expect(platformSettingsFrom(CARD_LIKE)).toEqual(CARD_LIKE);
  });

  it('an invoice keeps the percentage and the fixed fee in force when it is made; a missing fixed fee is $0', () => {
    expect(invoiceFeeFields({ feePercent: 2.9, feeFixed: 0.3 })).toEqual({ suprahFeePercent: 2.9, suprahFeeFixed: 0.3 });
    expect(invoiceFeeFields({ feePercent: 2.9 })).toEqual({ suprahFeePercent: 2.9, suprahFeeFixed: 0 });
    expect(invoiceFeeFields({ feePercent: 0, feeFixed: null })).toEqual({ suprahFeePercent: 0, suprahFeeFixed: 0 });
    expect(invoiceFeeFields({ feePercent: 0, feeFixed: -5 })).toEqual({ suprahFeePercent: 0, suprahFeeFixed: 0 });
  });

  it('super admins save it with the percentage; the change is recorded with who made it', async () => {
    configs.findOne.mockReturnValue(q({ value: { feePercent: 0, maxPaymentAmount: 999_999.99 } }));
    const { res, error } = await call(settingsController.updatePlatformSettingsForAdmin, {
      user: SUPER, body: { feePercent: 2.9, feeFixed: '0.30' },
    });
    expect(error).toBeUndefined();
    expect(configs.findOneAndUpdate).toHaveBeenCalledWith(
      { key: 'suprahpay' },
      { $set: expect.objectContaining({ value: { feePercent: 2.9, feeFixed: 0.3, maxPaymentAmount: 999_999.99 } }) },
      { upsert: true, new: true },
    );
    expect(res.body.data).toMatchObject({ feePercent: 2.9, feeFixed: 0.3 });
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'System', entityId: 'suprahpay', performedBy: 'sa-1',
      changes: { before: { feePercent: 0, feeFixed: 0, maxPaymentAmount: 999_999.99 }, after: { feePercent: 2.9, feeFixed: 0.3, maxPaymentAmount: 999_999.99 } },
    }));
  });

  it('a bad fixed fee saves nothing, not even a good percentage sent with it', async () => {
    const { error } = await call(settingsController.updatePlatformSettingsForAdmin, {
      user: SUPER, body: { feePercent: 2.9, feeFixed: { $gt: '' } },
    });
    expect(error?.statusCode).toBe(400);
    expect(configs.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("dealership staff see Suprah's whole fee: the percentage and the fixed amount", async () => {
    orgs.findById.mockReturnValue(q({ subscription: { tier: 'suprah_origin' }, suprahPay: { defaultTaxRate: 7.25 } }));
    configs.findOne.mockReturnValue(q({ value: CARD_LIKE }));
    users.findOne.mockReturnValue(q({ _id: 'staff-1', permissions: [] }));
    const { res, error } = await call(settingsController.getDealershipSettings, { user: STAFF, orgId: ORG_ID, orgRole: 'member' });
    expect(error).toBeUndefined();
    expect(res.body.data).toMatchObject({ feePercent: 2.9, feeFixed: 0.3 });
  });

  it('what a new invoice needs from the settings includes the fixed fee', async () => {
    suprahPay(CARD_LIKE);
    await expect(dealershipForPayments(ORG_ID)).resolves.toMatchObject({ feePercent: 2.9, feeFixed: 0.3 });
  });
});

describe("fixed fee: the dealership's payout", () => {
  const pay = (fields: Record<string, unknown>) => ({ _id: 'p1', status: 'succeeded', amount: 100, suprahFeePercent: 2.9, suprahFeeFixed: 0.3, ...fields });

  it('a $100 payment at 2.9% + $0.30: Suprah keeps $3.20 and the dealership gets $96.80', () => {
    expect(dealershipShare(pay({}), 0)).toEqual({ kept: 100, fee: 3.2, share: 96.8 });
  });

  it('with no fixed fee the share is exactly what it was before (percentage only)', () => {
    expect(dealershipShare(pay({ suprahFeeFixed: 0 }), 0)).toEqual({ kept: 100, fee: 2.9, share: 97.1 });
    expect(dealershipShare(pay({ amount: 33.33, suprahFeePercent: 2.5, suprahFeeFixed: 0 }), 0)).toEqual({ kept: 33.33, fee: 0.83, share: 32.5 });
  });

  it('invoices made before the fixed fee existed have none, whatever the setting is now', () => {
    expect(dealershipShare({ _id: 'old', status: 'succeeded', amount: 100, suprahFeePercent: 2.9 }, 0)).toEqual({ kept: 100, fee: 2.9, share: 97.1 });
    expect(dealershipShare({ _id: 'old', status: 'succeeded', amount: 100, suprahFeePercent: 2.9, suprahFeeFixed: null }, 0).fee).toBe(2.9);
  });

  it('a fully refunded payment, or a dispute lost in full, has no fee', () => {
    expect(dealershipShare(pay({ status: 'refunded', refundedAmount: 100 }), 0)).toEqual({ kept: 0, fee: 0, share: 0 });
    expect(dealershipShare(pay({ disputeStatus: 'lost', disputedAmount: 100 }), 0)).toEqual({ kept: 0, fee: 0, share: 0 });
  });

  it('a part refund: the percentage is on what was kept, and the fixed fee stays', () => {
    // Kept $60: 2.9% = $1.74, plus $0.30 = $2.04.
    expect(dealershipShare(pay({ refundedAmount: 40 }), 0)).toEqual({ kept: 60, fee: 2.04, share: 57.96 });
  });

  it('the fee is never more than the payment kept, so a share is never below $0', () => {
    expect(dealershipShare(pay({ amount: 0.2, suprahFeePercent: 0 }), 0)).toEqual({ kept: 0.2, fee: 0.2, share: 0 });
    expect(dealershipShare(pay({ refundedAmount: 99.9 }), 0)).toEqual({ kept: 0.1, fee: 0.1, share: 0 });
    expect(dealershipShare(pay({ suprahFeePercent: 100, suprahFeeFixed: 100 }), 0)).toEqual({ kept: 100, fee: 100, share: 0 });
  });

  it('a broken stored fixed fee is never taken as money from the dealership', () => {
    expect(dealershipShare(pay({ suprahFeeFixed: -5 }), 0).fee).toBe(2.9);
    expect(dealershipShare(pay({ suprahFeeFixed: Number.NaN }), 0).fee).toBe(2.9);
  });

  it('a payment with an open dispute is still held', () => {
    expect(dealershipShare(pay({ disputeStatus: 'open', disputedAmount: 100 }), 0)).toBeNull();
  });

  it('weekly totals: fees add up, and a refund after a payout takes back only what the dealership got', () => {
    const fresh = owedFor([pay({ _id: 'a' }), pay({ _id: 'b', amount: 50 })], new Map(), 0);
    // b: 2.9% of $50 = $1.45, plus $0.30 = $1.75.
    expect(fresh).toMatchObject({ amount: 145.05, paymentsTotal: 150, suprahFee: 4.95, adjustments: 0, paymentCount: 2 });

    const sent = new Map([['a', 96.8]]);
    // Fully refunded after the payout: the dealership gives back the $96.80 it got, not $100.
    expect(owedFor([pay({ _id: 'a', status: 'refunded', refundedAmount: 100 })], sent, 0)).toMatchObject({ amount: -96.8, adjustments: -96.8, suprahFee: 0 });
    // $40 refunded after the payout: $96.80 sent, $57.96 now owed, so $38.84 comes off.
    expect(owedFor([pay({ _id: 'a', refundedAmount: 40 })], sent, 0)).toMatchObject({ amount: -38.84, adjustments: -38.84 });
    // Already paid out and unchanged: nothing more.
    expect(owedFor([pay({ _id: 'a' })], sent, 0)).toMatchObject({ amount: 0, paymentCount: 0 });
  });

  it("the payout reads each payment's fixed fee from the database", async () => {
    payments.find.mockReturnValue(q([{ _id: 'p1', organizationId: ORG_ID, status: 'succeeded', amount: 100, suprahFeePercent: 2.9, suprahFeeFixed: 0.3, paidAt: new Date('2026-12-02T18:00:00Z') }]));
    payouts.aggregate.mockResolvedValue([]);
    configs.findOne.mockReturnValue(q({ value: CARD_LIKE }));
    const owed = await owedByDealership([{ _id: ORG_ID, payoutsStartAt: new Date('2026-10-01T00:00:00Z') }], new Date('2026-12-07T07:00:00Z'));
    const fields: string = payments.find.mock.results[0].value.select.mock.calls[0][0];
    expect(fields.split(' ')).toEqual(expect.arrayContaining(['suprahFeePercent', 'suprahFeeFixed', 'amount', 'refundedAmount']));
    expect(owed.get(ORG_ID)).toMatchObject({ amount: 96.8, suprahFee: 3.2 });
  });
});

describe('fixed fee: every new dealership invoice keeps it', () => {
  it('a payment request staff send', async () => {
    suprahPay(CARD_LIKE);
    payments.create.mockImplementation((doc: any) => Promise.resolve({ _id: 'pay-1', ...doc }));
    const { error } = await call(paymentController.createPayment, {
      user: STAFF, orgId: ORG_ID,
      body: { customerName: 'Pat Lee', customerEmail: 'pat@example.com', description: 'Deposit', amount: 450 },
    });
    expect(error).toBeUndefined();
    expect(payments.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_ID, amount: 450, suprahFeePercent: 2.9, suprahFeeFixed: 0.3 }));
  });

  it('before any fixed fee is set, a payment request keeps $0', async () => {
    suprahPay({ feePercent: 2.5, maxPaymentAmount: 999_999.99 });
    payments.create.mockImplementation((doc: any) => Promise.resolve({ _id: 'pay-1', ...doc }));
    await call(paymentController.createPayment, {
      user: STAFF, orgId: ORG_ID,
      body: { customerName: 'Pat Lee', customerEmail: 'pat@example.com', description: 'Deposit', amount: 450 },
    });
    expect(payments.create).toHaveBeenCalledWith(expect.objectContaining({ suprahFeePercent: 2.5, suprahFeeFixed: 0 }));
  });

  it('an aftermarket Buy Now order', async () => {
    suprahPay(CARD_LIKE);
    products.findOne.mockResolvedValue({ _id: 'prod-1', name: 'Floor mats', price: 120 });
    payments.create.mockImplementation((doc: any) => Promise.resolve({ _id: { toString: () => 'pay-2' }, ...doc }));
    const { error } = await call(aftermarketController.buyNow, {
      user: { _id: 'cust-1', email: 'Pat@Example.com', name: 'Pat Lee' }, orgId: ORG_ID, params: { productId: 'prod-1' }, body: { quantity: 1 },
    });
    expect(error).toBeUndefined();
    expect(payments.create).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_ID, amount: 120, purpose: 'aftermarket', suprahFeePercent: 2.9, suprahFeeFixed: 0.3 }));
  });

  it("the dealership's invoice for a car sold on delivery", async () => {
    suprahPay(CARD_LIKE);
    loads.findById.mockReturnValueOnce(q({
      _id: LOAD_ID, organizationId: ORG_ID, loadNumber: 'L-100', status: 'Posted', createdBy: 'staff-1',
      vehicles: [{ year: 2021, make: 'Toyota', model: 'Camry' }],
      pricing: { isPricingEnabled: true, carrierPayAmount: 500 },
      billing: { billTo: 'customer', method: 'cod', customerName: 'Pat Lee', customerEmail: 'pat@example.com', vehiclePrice: 18500, vehicleTaxRate: 0 },
    }));
    payments.create.mockImplementation((doc: any) => Promise.resolve({ _id: 'car-1', ...doc }));
    loads.findOneAndUpdate.mockReturnValueOnce(q({ _id: LOAD_ID }));
    users.findOne.mockReturnValueOnce(q(null));
    await issueVehicleInvoice(LOAD_ID);
    expect(payments.create.mock.calls[0][0]).toMatchObject({ organizationId: ORG_ID, purpose: 'vehicle', amount: 18500, suprahFeePercent: 2.9, suprahFeeFixed: 0.3 });
  });

  it("Suprah's own shipping invoice has no fee at all", async () => {
    suprahPay(CARD_LIKE);
    loads.findById.mockReturnValueOnce(q({
      _id: LOAD_ID, organizationId: ORG_ID, loadNumber: 'L-100', status: 'Posted', createdBy: 'staff-1',
      pricing: { isPricingEnabled: true, carrierPayAmount: 500 },
      billing: { billTo: 'customer', method: 'suprahpay', customerName: 'Pat Lee', customerEmail: 'pat@example.com', shippingPrice: 650 },
    }));
    users.findById.mockReturnValue(q({ email: 'staff@dealer.com' }));
    payments.create.mockImplementation((doc: any) => Promise.resolve({ _id: 'inv-1', ...doc }));
    loads.findOneAndUpdate.mockReturnValueOnce(q({ _id: LOAD_ID }));
    users.findOne.mockReturnValueOnce(q(null));
    await issueLoadInvoice(LOAD_ID);
    expect(payments.create).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: SUPRAH_BILLING_ORG, purpose: 'shipping', amount: 650, suprahFeePercent: 0, suprahFeeFixed: 0,
    }));
  });
});
