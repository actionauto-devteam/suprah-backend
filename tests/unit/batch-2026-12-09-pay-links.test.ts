/**
 * Batch 2026-12-09: SuprahPay invoices sent by email and text with a private
 * pay link, so customers can pay without a Suprah account. Stripe, the
 * database, email and texts are stand-ins.
 */
jest.mock('stripe', () => {
  const instance = {
    webhooks: { constructEvent: jest.fn() },
    paymentIntents: { retrieve: jest.fn(), create: jest.fn(), cancel: jest.fn() },
    charges: { retrieve: jest.fn(), update: jest.fn() },
    customers: { list: jest.fn(), create: jest.fn(), retrieve: jest.fn((id: string) => Promise.resolve({ id })) },
    checkout: { sessions: { retrieve: jest.fn(), create: jest.fn(), expire: jest.fn() } },
    accounts: { retrieve: jest.fn(), create: jest.fn() },
    accountLinks: { create: jest.fn() },
    v2: { core: { accounts: { create: jest.fn() }, accountLinks: { create: jest.fn() } } },
    transfers: { create: jest.fn() },
    refunds: { create: jest.fn() },
  };
  return { __esModule: true, default: jest.fn(() => instance), instance };
});
jest.mock('../../src/models/Payment.model', () => ({
  __esModule: true,
  default: {
    create: jest.fn(), findOne: jest.fn(), findById: jest.fn(), findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(() => Promise.resolve({ modifiedCount: 1 })), find: jest.fn(), aggregate: jest.fn(),
  },
}));
jest.mock('../../src/models/Organization.model', () => ({
  __esModule: true,
  default: { findById: jest.fn(), find: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(() => Promise.resolve()) },
}));
jest.mock('../../src/models/DealershipPayout.model', () => ({
  __esModule: true,
  default: { aggregate: jest.fn(), create: jest.fn(), updateOne: jest.fn(() => Promise.resolve()), findById: jest.fn(), find: jest.fn() },
}));
jest.mock('../../src/models/AuditLog.model', () => ({ __esModule: true, default: { create: jest.fn(() => Promise.resolve()) } }));
jest.mock('../../src/models/SystemConfig.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { findOne: jest.fn(), findById: jest.fn() } }));
jest.mock('../../src/models/Load.model', () => ({ __esModule: true, default: { find: jest.fn(), findById: jest.fn() } }));
jest.mock('../../src/services/referral.service', () => ({ __esModule: true, default: { processPaymentReward: jest.fn() } }));
jest.mock('../../src/services/membership.service', () => ({ __esModule: true, default: {} }));
jest.mock('../../src/services/activity.service', () => ({
  __esModule: true,
  default: { createActivity: jest.fn(() => Promise.resolve()), logFinancialActivity: jest.fn() },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ getSocketIO: () => null, emitToUser: jest.fn(), emitToOrg: jest.fn(), streamLogToAdmins: jest.fn() }));
jest.mock('../../src/socket/supraspace.socket', () => ({ getIO: () => null }));
jest.mock('../../src/utils/safeNotification', () => ({ safeCreateNotification: jest.fn(() => Promise.resolve()), notifyOrgAdmins: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/utils/suprahPayLive', () => ({ signalSuprahPayChange: jest.fn() }));
jest.mock('../../src/services/email.service', () => ({ __esModule: true, default: { sendEmail: jest.fn() } }));
// The real email service is loaded once below; its mail server is a stand-in, so nothing is ever sent.
const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({ __esModule: true, default: { createTransport: jest.fn(() => ({ sendMail: mockSendMail })) } }));
jest.mock('../../src/services/communication.service', () => {
  class SmsDeliveryUncertainError extends Error {
    providerMessageId: string;
    constructor(message: string, providerMessageId = '') {
      super(message);
      this.providerMessageId = providerMessageId;
    }
  }
  return { sendStaffAttributedSms: jest.fn(), sendSystemSms: jest.fn(), SmsDeliveryUncertainError };
});

import crypto from 'crypto';
import paymentController from '../../src/controllers/payment.controller';
import Payment from '../../src/models/Payment.model';
import Organization from '../../src/models/Organization.model';
import SystemConfig from '../../src/models/SystemConfig.model';
import User from '../../src/models/User.model';
import emailService from '../../src/services/email.service';
import * as communication from '../../src/services/communication.service';
import logger from '../../src/utils/logger';
import { notifyOrgAdmins, safeCreateNotification } from '../../src/utils/safeNotification';
import {
  clearInvoiceTextsCache,
  clearPlatformSettingsCache,
  invoiceTextsOn,
  savedInvoiceTextsOn,
} from '../../src/services/suprahPaySettings.service';
import { getInvoiceTextsForAdmin, updateInvoiceTextsForAdmin } from '../../src/controllers/suprahPaySettings.controller';
import AuditLog from '../../src/models/AuditLog.model';
import { ContactRestrictedError } from '../../src/services/contactRestriction.service';
import { SmsDestinationError } from '../../src/utils/smsDestination';
import {
  PAY_LINK_DAYS,
  invoiceEmail,
  invoiceText,
  newPayLink,
  payLinkCardFrom,
  payLinkExpired,
  payLinkHash,
  payLinkHashFrom,
  payLinkReturnUrls,
  payLinkUrl,
  payLinkView,
  receiptEmailFrom,
} from '../../src/utils/invoicePayLink';
import { deliverySummary, emailInvoiceInBackground, sendInvoiceToCustomer } from '../../src/services/invoiceDelivery.service';
import { resendLoadInvoice } from '../../src/services/loadBilling.service';
import Load from '../../src/models/Load.model';
import ReferralService from '../../src/services/referral.service';
import { redactForLog } from '../../src/utils/logRedaction';
import fs from 'fs';
import path from 'path';

const stripe = (jest.requireMock('stripe') as { instance: any }).instance;
const payments = Payment as unknown as Record<string, jest.Mock>;
const orgs = Organization as unknown as Record<string, jest.Mock>;
const configs = SystemConfig as unknown as Record<string, jest.Mock>;
const users = User as unknown as Record<string, jest.Mock>;
const loads = Load as unknown as Record<string, jest.Mock>;
const sendEmail = (emailService as unknown as { sendEmail: jest.Mock }).sendEmail;
const staffText = communication.sendStaffAttributedSms as unknown as jest.Mock;

const ORG_ID = '64b7f0c2a1b2c3d4e5f60718';
const PAYMENT_ID = '64b7f0c2a1b2c3d4e5f60901';
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

const lean = (value: unknown) => {
  const q: any = {};
  for (const step of ['select', 'populate', 'sort', 'limit']) q[step] = jest.fn(() => q);
  q.lean = jest.fn(() => Promise.resolve(value));
  return q;
};
/** Lets background work (the automatic email) finish. */
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function call(handler: any, req: Record<string, unknown>): Promise<{ res: any; error: any }> {
  return new Promise((resolve) => {
    const res: any = { statusCode: 200, headers: {} as Record<string, string> };
    res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
    res.set = jest.fn((name: string, value: string) => { res.headers[name] = value; return res; });
    res.json = jest.fn((body: unknown) => { res.body = body; resolve({ res, error: undefined }); return res; });
    handler({ headers: {}, params: {}, body: {}, query: {}, ...req }, res, (error: unknown) => resolve({ res, error }));
  });
}

/** An unpaid invoice as the database holds it, with everything that must stay private. */
const invoice = (fields: Record<string, unknown> = {}) => ({
  _id: PAYMENT_ID,
  organizationId: ORG_ID,
  customerName: 'Pat Lee',
  customerEmail: 'pat@example.com',
  customerPhone: '(801) 555-0100',
  notes: 'Staff only: gave a discount',
  createdBy: 'staff-1',
  stripeCustomerId: 'cus_1',
  amount: 250,
  currency: 'usd',
  description: 'Window tint',
  invoiceNumber: 'INV-202612-0007',
  lineItems: [{ label: 'Window tint', kind: 'product', quantity: 1, unitPrice: 250, lineTotal: 250 }],
  subtotal: 250,
  taxRate: 0,
  taxAmount: 0,
  status: 'pending',
  payLinkExpiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
  ...fields,
});

/**
 * The saved invoice texts switch (2026-12-10): on, off, or never saved (null).
 * Other settings read as not saved.
 */
const textsSwitch = (on: boolean | null) =>
  configs.findOne.mockImplementation((query: { key?: string }) =>
    lean(query?.key === 'invoice_texts' && on !== null ? { value: { on, setAt: '2026-12-10T00:00:00.000Z' } } : null));

beforeEach(() => {
  jest.clearAllMocks();
  clearPlatformSettingsCache();
  clearInvoiceTextsCache();
  orgs.findById.mockReturnValue(lean({ _id: ORG_ID, name: 'Action Auto Utah', subscription: { tier: 'suprah_origin' } }));
  // Invoice texts are on in these tests unless one says otherwise (live, they're off until a super admin turns them on).
  textsSwitch(true);
  users.findOne.mockReturnValue(lean(null));
  sendEmail.mockResolvedValue(undefined);
  staffText.mockResolvedValue({ message: { _id: 'm-1' } });
});

describe('pay links: the link itself', () => {
  it('is a long random secret; only its fingerprint is kept, and it works for 30 days', () => {
    const now = new Date('2026-12-09T15:00:00.000Z');
    const link = newPayLink(now);
    expect(link.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.hash).toBe(sha256(link.secret));
    expect(link.hash).not.toContain(link.secret);
    expect(link.expiresAt.getTime() - now.getTime()).toBe(PAY_LINK_DAYS * 24 * 60 * 60 * 1000);
    expect(newPayLink(now).secret).not.toBe(link.secret);
  });

  it('only a secret Suprah could have made is looked up (nothing else reaches the database)', () => {
    const { secret } = newPayLink();
    expect(payLinkHashFrom(secret)).toBe(payLinkHash(secret));
    for (const bad of [undefined, null, '', 'abc', `${secret}x`, `${secret.slice(0, 42)}.`, 42, ['x'], { $ne: '' }, { $gt: '' }]) {
      expect(payLinkHashFrom(bad)).toBeNull();
    }
  });

  it('the secret sits after "#" (never sent to a server), and Stripe returns customers to a page without it', () => {
    const { secret } = newPayLink();
    const url = payLinkUrl(secret);
    expect(url).toMatch(new RegExp(`/pay/invoice#${secret.replace(/[-]/g, '\\-')}$`));
    const back = payLinkReturnUrls();
    expect(back.success).toMatch(/\/pay\/invoice\?back=paid$/);
    expect(back.cancel).toMatch(/\/pay\/invoice\?back=left$/);
    expect(JSON.stringify(back)).not.toContain(secret);
  });

  it('a link without an end date, or past it, has expired', () => {
    const now = new Date('2026-12-09T15:00:00.000Z');
    expect(payLinkExpired(new Date('2026-12-10T00:00:00.000Z'), now)).toBe(false);
    expect(payLinkExpired(new Date('2026-12-09T15:00:00.000Z'), now)).toBe(true);
    expect(payLinkExpired(undefined, now)).toBe(true);
    expect(payLinkExpired('not a date', now)).toBe(true);
  });

  it('when a pay link request fails, the error log hides the secret the page sent', () => {
    const { secret } = newPayLink();
    const logged = JSON.stringify(redactForLog({ secret, left: true }));
    expect(logged).not.toContain(secret);
    expect(logged).toContain('[REDACTED]');
  });
});

describe('pay links: what the pay page shows', () => {
  const PRIVATE = ['customerName', 'customerEmail', 'customerPhone', 'notes', 'createdBy', 'stripeCustomerId', '_id', 'organizationId', 'payLinkHash'];

  it("an unpaid invoice shows what's needed to pay it, and nothing private", () => {
    const view = payLinkView(invoice({ customerNote: 'Thanks for your order!', dueDate: new Date('2026-12-20T00:00:00.000Z') }) as any, 'Action Auto Utah');
    expect(view).toMatchObject({
      state: 'due',
      dealershipName: 'Action Auto Utah',
      invoiceNumber: 'INV-202612-0007',
      description: 'Window tint',
      amount: 250,
      customerNote: 'Thanks for your order!',
      dueDate: '2026-12-20T00:00:00.000Z',
      lineItems: [{ label: 'Window tint', kind: 'product', quantity: 1, unitPrice: 250, lineTotal: 250 }],
    });
    expect(view.linkExpiresAt).toBeDefined();
    for (const field of PRIVATE) expect(view).not.toHaveProperty(field);
    expect(JSON.stringify(view)).not.toMatch(/pat@example\.com|555-0100|Pat Lee|Staff only/);
  });

  it('a payment that failed or was started but not finished can still be paid', () => {
    expect(payLinkView(invoice({ status: 'failed' }) as any, 'A').state).toBe('due');
    expect(payLinkView(invoice({ status: 'processing' }) as any, 'A').state).toBe('due');
  });

  it('paid shows the receipt and nothing private, also after the 30 days to pay (2026-12-15)', () => {
    const paidAt = new Date('2026-12-09T16:00:00.000Z');
    const paid = invoice({
      status: 'succeeded', paidAt, payLinkExpiresAt: new Date(Date.now() - 1000), subtotal: 250, taxRate: 7.25, taxAmount: 18.13, amount: 268.13,
      stripeChargeId: 'ch_1', stripePaymentIntentId: 'pi_1', receiptUrl: 'https://pay.stripe.com/receipts/x', dueDate: paidAt,
    });
    const receipt = payLinkView(paid as any, 'Action Auto Utah', { card: { brand: 'Visa', last4: '4242' } });
    expect(receipt).toEqual({
      state: 'paid', dealershipName: 'Action Auto Utah', invoiceNumber: 'INV-202612-0007', description: 'Window tint',
      lineItems: [{ label: 'Window tint', kind: 'product', quantity: 1, unitPrice: 250, lineTotal: 250 }],
      subtotal: 250, taxRate: 7.25, taxAmount: 18.13, amount: 268.13, currency: 'usd', paidAt: paidAt.toISOString(),
      card: { brand: 'Visa', last4: '4242' }, receiptEmailed: true,
    });
    for (const field of [...PRIVATE, 'stripeChargeId', 'stripePaymentIntentId', 'receiptUrl']) expect(receipt).not.toHaveProperty(field);
    // Part of it refunded since: the receipt says so.
    expect(payLinkView({ ...paid, refundedAmount: 50 } as any, 'Action Auto Utah').refundedAmount).toBe(50);
    expect(payLinkView({ ...paid, refundedAmount: 0 } as any, 'Action Auto Utah').refundedAmount).toBeUndefined();
    // Whether Stripe has an email for the receipt, never which one (2026-12-16).
    const textOnly = { ...paid, customerEmail: undefined };
    expect(payLinkView(textOnly as any, 'Action Auto Utah').receiptEmailed).toBe(false);
    expect(payLinkView(textOnly as any, 'Action Auto Utah', { receiptEmailed: true }).receiptEmailed).toBe(true);
    const asked = payLinkView({ ...textOnly, receiptEmail: 'new@example.com' } as any, 'Action Auto Utah');
    expect(asked.receiptEmailed).toBe(true);
    expect(JSON.stringify(asked)).not.toContain('new@example.com');
  });

  it("a receipt shows only the card's kind and last 4 digits, and only for a card", () => {
    expect(payLinkCardFrom({ card: { brand: 'visa', last4: '4242', exp_year: 2030, fingerprint: 'f' } as any })).toEqual({ brand: 'Visa', last4: '4242' });
    expect(payLinkCardFrom({ card: { brand: 'amex', last4: '0005' } })).toEqual({ brand: 'American Express', last4: '0005' });
    expect(payLinkCardFrom({ card: { brand: 'something_new', last4: '1234' } })).toEqual({ brand: 'Card', last4: '1234' });
    for (const none of [undefined, null, {}, { card: null }, { card: { brand: 'visa', last4: null } }, { card: { brand: 'visa', last4: '42421' } }]) {
      expect(payLinkCardFrom(none as any)).toBeUndefined();
    }
  });

  it('cancelled, refunded and expired show only the dealership', () => {
    expect(payLinkView(invoice({ status: 'cancelled' }) as any, 'Action Auto Utah')).toEqual({ state: 'cancelled', dealershipName: 'Action Auto Utah' });
    expect(payLinkView(invoice({ status: 'refunded' }) as any, 'Action Auto Utah')).toEqual({ state: 'refunded', dealershipName: 'Action Auto Utah' });
    expect(payLinkView(invoice({ payLinkExpiresAt: new Date(Date.now() - 1000) }) as any, 'Action Auto Utah')).toEqual({ state: 'expired', dealershipName: 'Action Auto Utah' });
  });
});

describe('pay links: the email and the text', () => {
  const base = {
    customerName: 'Pat Lee',
    dealershipName: 'Action Auto Utah',
    amount: 1250.5,
    description: 'Window tint <script>alert(1)</script>',
    invoiceNumber: 'INV-202612-0007',
    dueDate: '2026-12-20T00:00:00.000Z',
    url: 'https://app.example.com/pay/invoice#abc',
    expiresAt: new Date('2027-01-08T15:00:00.000Z'),
  };

  it('says who it is from, how much, what for, when it is due and how to pay, in plain words', () => {
    const email = invoiceEmail(base);
    expect(email.subject).toBe('SuprahPay invoice from Action Auto Utah: $1,250.50');
    expect(email.text).toContain('Hi Pat,');
    expect(email.text).toContain('Amount: $1,250.50');
    expect(email.text).toContain('Invoice: INV-202612-0007');
    // A due date is a calendar day: never shown a day early.
    expect(email.text).toContain('Due: December 20, 2026');
    expect(email.text).toContain('Pay it here: https://app.example.com/pay/invoice#abc');
    expect(email.text).toContain('works until January 8, 2027');
    expect(email.text).toContain("You don't need a Suprah account to pay.");
    expect(email.text).toContain('SuprahPay');
    expect(email.html).toContain('href="https://app.example.com/pay/invoice#abc"');
    expect(email.text).not.toMatch(/undefined|null/);
  });

  it("what staff typed can't add HTML to the email or lines to its headers", () => {
    const email = invoiceEmail({ ...base, dealershipName: 'Evil\r\nBcc: someone@example.com' });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
  });

  it('works without the optional details', () => {
    const email = invoiceEmail({ ...base, customerName: '', description: '', invoiceNumber: '', dueDate: null, dealershipName: '' });
    expect(email.text).toContain('Hi there,');
    expect(email.subject).toBe('SuprahPay invoice from Your dealership: $1,250.50');
    expect(email.text).not.toMatch(/Due:|Invoice:|For:/);
  });

  it('the text is short, names the dealership, has the link and says how to stop texts', () => {
    const text = invoiceText(base);
    expect(text).toBe('Action Auto Utah: you have a SuprahPay invoice for $1,250.50. Pay it securely here: https://app.example.com/pay/invoice#abc (works until January 8, 2027). Reply STOP to opt out.');
  });
});

describe('pay links: sending an invoice', () => {
  const STAFF = { userId: 'staff-1', name: 'Sam' };
  const notice = { title: 'SuprahPay invoice from Action Auto Utah', message: 'Action Auto Utah sent you an invoice of $250.00 for "Window tint". Open SuprahPay to pay it.' };

  it('sends a new link by email and text, and tells a customer with an account; nothing private is logged', async () => {
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
    users.findOne.mockReturnValueOnce(lean({ _id: 'cust-1' }));
    const logs = [jest.spyOn(logger, 'info'), jest.spyOn(logger, 'warn')];

    const result = await sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF, waitBetweenSends: true, portalNotice: notice });
    expect(result).toMatchObject({ email: 'sent', text: 'sent', portal: true });

    const [filter, update] = payments.findOneAndUpdate.mock.calls[0];
    // Only an unpaid customer invoice, and not one sent in the last 2 minutes.
    expect(filter).toMatchObject({ _id: PAYMENT_ID, status: { $in: ['pending', 'failed', 'processing'] }, billedTo: { $ne: 'dealership' } });
    expect(filter.$or).toHaveLength(3);
    const storedHash: string = update.$set.payLinkHash;
    expect(storedHash).toMatch(/^[a-f0-9]{64}$/);

    // The email went to the invoice's address, in the dealership's name, with a link that matches the fingerprint.
    const mail = sendEmail.mock.calls[0][0];
    expect(mail).toMatchObject({ to: 'pat@example.com', organizationId: ORG_ID, subject: 'SuprahPay invoice from Action Auto Utah: $250.00' });
    const secret = /\/pay\/invoice#([A-Za-z0-9_-]{43})/.exec(mail.text)?.[1] as string;
    expect(sha256(secret)).toBe(storedHash);
    expect(JSON.stringify(update)).not.toContain(secret);

    // The text came from the dealership, in the staff member's name.
    expect(staffText).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID, toPhone: '(801) 555-0100', actor: { userId: 'staff-1', name: 'Sam' },
      body: expect.stringContaining(`/pay/invoice#${secret}`),
    }));
    expect(safeCreateNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'cust-1', type: 'payment_request', ...notice }));
    expect(users.findOne).toHaveBeenCalledWith({ email: 'pat@example.com', emailVerified: true });

    const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    expect(logged).not.toMatch(/pat@example\.com|555-0100|Pat Lee/);
    expect(logged).not.toContain(secret);
    logs.forEach((spy) => spy.mockRestore());
  });

  it('says why a text was not sent; the email still goes', async () => {
    const send = async (fields: Record<string, unknown> = {}) => {
      payments.findOneAndUpdate.mockResolvedValueOnce(invoice(fields));
      return sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF });
    };
    expect((await send({ customerPhone: '' })).text).toBe('no_phone');
    expect(staffText).not.toHaveBeenCalled();

    staffText.mockResolvedValueOnce(false);
    expect((await send()).text).toBe('opted_out');

    staffText.mockRejectedValueOnce(new SmsDestinationError('missing', 'automated'));
    expect((await send()).text).toBe('bad_number');

    staffText.mockRejectedValueOnce(new ContactRestrictedError({ status: 'restricted', leadIds: [], onThisLead: true }));
    expect((await send()).text).toBe('not_allowed');

    staffText.mockRejectedValueOnce(new Error('provider down'));
    const failed = await send();
    expect(failed).toMatchObject({ email: 'sent', text: 'failed' });
    expect(sendEmail).toHaveBeenCalledTimes(5);
  });

  it('automatic invoices are emailed only, from the system (no text)', async () => {
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
    const result = await sendInvoiceToCustomer(PAYMENT_ID, { text: false });
    expect(result).toMatchObject({ email: 'sent', text: 'not_asked', portal: false });
    expect(staffText).not.toHaveBeenCalled();
    expect(communication.sendSystemSms).not.toHaveBeenCalled();
    // No wait between automatic sends.
    expect(payments.findOneAndUpdate.mock.calls[0][0].$or).toBeUndefined();
  });

  it("when nothing could be sent, the new link is removed and staff are told what to check", async () => {
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice({ customerPhone: '' }));
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    await expect(sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF })).rejects.toMatchObject({
      statusCode: 502,
      message: "The invoice couldn't be sent: the email didn't go through. There is no phone number on it for a text. Check the customer's email address and try again in a few minutes.",
    });
    const hash = payments.findOneAndUpdate.mock.calls[0][1].$set.payLinkHash;
    expect(payments.updateOne).toHaveBeenCalledWith(
      { _id: PAYMENT_ID, payLinkHash: hash },
      { $unset: { payLinkHash: 1, payLinkSentAt: 1, payLinkExpiresAt: 1 } },
    );
  });

  it("when the email or text fails, the server log says why but hides the customer's address and number", async () => {
    const warn = jest.spyOn(logger, 'warn');
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
    sendEmail.mockRejectedValueOnce(new Error('550 5.1.1 <pat@example.com>: Recipient address rejected'));
    staffText.mockRejectedValueOnce(new Error('Carrier rejected the message to +1 (801) 555-0100'));
    await expect(sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF })).rejects.toMatchObject({ statusCode: 502 });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('550 5.1.1 <[email]>: Recipient address rejected');
    expect(logged).toContain('Carrier rejected the message to [number]');
    expect(logged).not.toMatch(/pat@example\.com|555-0100|801/);
    warn.mockRestore();
  });

  it('refuses paid invoices, dealership bills and a second send within 2 minutes, in plain words', async () => {
    const refused = async (current: unknown) => {
      payments.findOneAndUpdate.mockResolvedValueOnce(null);
      payments.findById.mockReturnValueOnce(lean(current));
      return sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF, waitBetweenSends: true }).catch((error) => error);
    };
    expect(await refused({ status: 'succeeded' })).toMatchObject({ statusCode: 400, message: "This invoice isn't waiting for payment, so it can't be sent." });
    expect(await refused({ status: 'pending', billedTo: 'dealership' })).toMatchObject({ statusCode: 400 });
    expect(await refused({ status: 'pending', payLinkSentAt: new Date(Date.now() - 30 * 1000) })).toMatchObject({
      statusCode: 429, message: 'This invoice was sent less than 2 minutes ago. Please wait a moment before sending it again.',
    });
    expect(await refused(null)).toMatchObject({ statusCode: 404 });
    expect(sendEmail).not.toHaveBeenCalled();
    await expect(sendInvoiceToCustomer('not-an-id', { text: false })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("an automatic invoice whose email didn't go through: the dealership's admins are told", async () => {
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    payments.findById.mockReturnValueOnce(lean(invoice()));
    emailInvoiceInBackground(PAYMENT_ID);
    await settle();
    expect(notifyOrgAdmins).toHaveBeenCalledWith(
      ORG_ID,
      'general',
      "Invoice email didn't go through",
      "We couldn't email Pat Lee invoice INV-202612-0007 for $250.00. Check the email address on it and let them know, or ask them to sign in to Suprah to pay it.",
      { paymentId: PAYMENT_ID, route: '/billing/payments' },
    );
  });

  it('a shipping invoice from Suprah is sent in the name of the load’s dealership', async () => {
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice({ organizationId: 'suprah', forOrganizationId: ORG_ID, billedTo: 'customer' }));
    await sendInvoiceToCustomer(PAYMENT_ID, { text: false });
    expect(orgs.findById).toHaveBeenCalledWith(ORG_ID);
    expect(sendEmail.mock.calls[0][0].organizationId).toBe(ORG_ID);
  });

  it('staff see which ways it went out', () => {
    expect(deliverySummary({ email: 'sent', text: 'sent' })).toBe('Invoice sent by email and text with a link to pay.');
    expect(deliverySummary({ email: 'sent', text: 'opted_out' })).toBe('Invoice sent by email with a link to pay. No text was sent because the customer replied STOP to texts from your dealership.');
    expect(deliverySummary({ email: 'failed', text: 'sent' })).toBe("Invoice sent by text with a link to pay. The email didn't go through, so check the customer's email address.");
    expect(deliverySummary({ email: 'sent', text: 'not_asked' })).toBe('Invoice sent by email with a link to pay.');
    expect(deliverySummary({ email: 'no_email', text: 'sent' })).toBe('Invoice sent by text with a link to pay.');
  });
});

describe('invoices for a customer with only a phone number (2026-12-16)', () => {
  const STAFF = { _id: 'staff-1', role: 'employee', name: 'Sam' };
  const request = (body: Record<string, unknown>) =>
    call(paymentController.createPayment, { user: STAFF, orgId: ORG_ID, body: { customerName: 'Pat Lee', description: 'Window tint', amount: 250, ...body } });
  const textOnly = (fields: Record<string, unknown> = {}) => invoice({ customerEmail: undefined, ...fields });
  const send = (fields: Record<string, unknown> = {}) => {
    payments.findOneAndUpdate.mockResolvedValueOnce(textOnly(fields));
    return sendInvoiceToCustomer(PAYMENT_ID, {
      text: true, sender: { userId: 'staff-1', name: 'Sam' }, portalNotice: { title: 't', message: 'm' },
    }).catch((error) => error);
  };
  beforeEach(() => payments.create.mockImplementation((doc: any) => Promise.resolve({ _id: PAYMENT_ID, ...doc })));

  it('can be made without an email when the number gets texts and invoice texts are on', async () => {
    const { res, error } = await request({ customerPhone: '(801) 555-0100' });
    expect(error).toBeUndefined();
    expect(res.statusCode).toBe(201);
    const saved = payments.create.mock.calls[0][0];
    expect(saved).toMatchObject({ customerId: '+18015550100', customerPhone: '(801) 555-0100', amount: 250 });
    expect(saved.customerEmail).toBeUndefined();

    // With an email, nothing changes: it's the customer's id, and any phone number is fine.
    await request({ customerEmail: 'Pat@Example.com', customerPhone: 'ext 5' });
    expect(payments.create.mock.calls[1][0]).toMatchObject({ customerId: 'pat@example.com', customerEmail: 'pat@example.com' });
  });

  it('says what to fix when there is no way to send it, and saves nothing', async () => {
    const refused = async (body: Record<string, unknown>) => (await request(body)).error;
    expect(await refused({})).toMatchObject({ statusCode: 400, message: "Enter the customer's name, their email or phone number, and a description of the payment." });
    expect(await refused({ customerPhone: '555-0100' })).toMatchObject({ statusCode: 400, message: "The phone number is missing digits. Fix it, or add the customer's email." });
    expect(await refused({ customerEmail: 'nope', customerPhone: '(801) 555-0100' })).toMatchObject({ statusCode: 400, message: expect.stringMatching(/email address/) });
    textsSwitch(false);
    clearInvoiceTextsCache();
    expect(await refused({ customerPhone: '(801) 555-0100' })).toMatchObject({ statusCode: 400, message: expect.stringMatching(/Add the customer's email\. Invoice texts are turned off/) });
    expect(payments.create).not.toHaveBeenCalled();
  });

  it('staff find it by phone number, however it was typed, and by the email the customer added', async () => {
    const listed = { sort: jest.fn(() => listed), skip: jest.fn(() => listed), limit: jest.fn(() => listed), populate: jest.fn(() => listed), select: jest.fn(() => listed), lean: jest.fn(() => Promise.resolve([])), then: (done: any) => Promise.resolve([]).then(done) } as any;
    const search = async (text: string) => {
      payments.find.mockReturnValueOnce(listed);
      payments.countDocuments?.mockResolvedValueOnce(0);
      await call(paymentController.getPayments, { user: STAFF, orgId: ORG_ID, query: { search: text } });
      return payments.find.mock.calls.at(-1)![0].$or as Array<Record<string, RegExp>>;
    };
    const phoneOf = (or: Array<Record<string, RegExp>>) => or.find((one) => one.customerPhone)?.customerPhone;
    for (const typed of ['801-555-0100', '+1 (801) 555-0100', '5550100', '8015550100']) {
      const pattern = phoneOf(await search(typed));
      for (const saved of ['(801) 555-0100', '+18015550100', '801.555.0100']) expect(pattern?.test(saved)).toBe(true);
      expect(pattern?.test('(801) 555-0199')).toBe(false);
    }
    const byEmail = await search('new@example.com');
    expect(phoneOf(byEmail)).toBeUndefined();
    expect(byEmail.some((one) => one.receiptEmail?.test('new@example.com'))).toBe(true);
  });

  it('goes by text only: no email is tried and no account is looked up', async () => {
    expect(await send()).toMatchObject({ email: 'no_email', text: 'sent', portal: false });
    expect(staffText).toHaveBeenCalledTimes(1);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(users.findOne).not.toHaveBeenCalled();
  });

  it("when the text can't go, staff are told why and what they can do", async () => {
    staffText.mockResolvedValueOnce(false);
    expect(await send()).toMatchObject({
      statusCode: 502,
      message: "The invoice couldn't be sent. It has no email, so it can only go by text. The customer replied STOP to texts from your dealership, so no text was sent. You can also cancel it and make a new one with the customer's email.",
    });
    staffText.mockRejectedValueOnce(new Error('provider down'));
    expect((await send()).message).toMatch(/The text didn't go through\. Try again in a few minutes\./);
    textsSwitch(false);
    clearInvoiceTextsCache();
    expect((await send()).message).toMatch(/Invoice texts are turned off right now\./);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("paying makes a new Stripe customer, and never picks up somebody else's", async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(textOnly({ stripeCustomerId: undefined }));
    stripe.customers.create.mockResolvedValueOnce({ id: 'cus_new' });
    stripe.checkout.sessions.create.mockResolvedValueOnce({ id: 'cs_3', url: 'https://checkout.stripe.com/c/pay/cs_3' });
    payments.findOneAndUpdate.mockResolvedValueOnce(textOnly({ status: 'processing' }));
    const { error } = await call(paymentController.payWithPayLink, { body: { secret } });
    expect(error).toBeUndefined();
    expect(stripe.customers.list).not.toHaveBeenCalled();
    expect(stripe.customers.create.mock.calls[0][0]).toMatchObject({ name: 'Pat Lee', phone: '(801) 555-0100', email: undefined });
    expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe('cus_new');
  });

  it("isn't any account's: nobody signed in can open or cancel it, and no referral reward is looked for", async () => {
    const user = { _id: 'u-1', email: 'someone@example.com', role: 'customer' };
    for (const handler of [paymentController.createCustomerCheckoutSession, paymentController.leaveCheckout, paymentController.cancelMyPayment]) {
      payments.findById.mockResolvedValueOnce(textOnly());
      const { error } = await call(handler, { user, params: { id: PAYMENT_ID }, body: { paymentId: PAYMENT_ID } });
      expect(error?.statusCode).toBe(403);
    }

    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(textOnly({ status: 'processing', stripeCheckoutSessionId: 'cs_3' }));
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ id: 'cs_3', status: 'complete', payment_status: 'paid' });
    payments.findOneAndUpdate.mockResolvedValueOnce(textOnly({ status: 'succeeded' }));
    payments.findById.mockResolvedValueOnce(textOnly({ status: 'succeeded', paidAt: new Date() }));
    const { res } = await call(paymentController.viewPayLink, { body: { secret } });
    expect(res.body.data).toMatchObject({ state: 'paid', receiptEmailed: false });
    expect((ReferralService as any).processPaymentReward).not.toHaveBeenCalled();
    expect(users.findOne).not.toHaveBeenCalled();
  });
});

describe('invoice texts: off until a super admin turns them on (2026-12-10)', () => {
  const STAFF = { userId: 'staff-1', name: 'Sam' };
  const SUPER = { _id: '64b7f0c2a1b2c3d4e5f60799', role: 'super_admin' };
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, INVOICE_TEXTS_TEST_ON: process.env.INVOICE_TEXTS_TEST_ON };
  afterEach(() => {
    process.env.NODE_ENV = savedEnv.NODE_ENV;
    if (savedEnv.INVOICE_TEXTS_TEST_ON === undefined) delete process.env.INVOICE_TEXTS_TEST_ON;
    else process.env.INVOICE_TEXTS_TEST_ON = savedEnv.INVOICE_TEXTS_TEST_ON;
  });

  it('with nothing saved, or the switch off, an invoice goes by email only and staff are told just that', async () => {
    for (const saved of [null, false]) {
      textsSwitch(saved);
      clearInvoiceTextsCache();
      payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
      const result = await sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF, waitBetweenSends: true });
      expect(result).toMatchObject({ email: 'sent', text: 'texts_off' });
      expect(deliverySummary(result)).toBe('Invoice sent by email with a link to pay.');
    }
    expect(configs.findOne).toHaveBeenCalledWith({ key: 'invoice_texts' });
    expect(staffText).not.toHaveBeenCalled();
    expect(communication.sendSystemSms).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('when the email fails too, staff are told to check the email address, with nothing about texts', async () => {
    textsSwitch(null);
    sendEmail.mockRejectedValueOnce(new Error('mailbox unavailable'));
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
    await expect(sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF })).rejects.toMatchObject({
      statusCode: 502,
      message: "The invoice couldn't be sent: the email didn't go through. Check the customer's email address and try again in a few minutes.",
    });
    expect(staffText).not.toHaveBeenCalled();
  });

  it('only a saved "on" turns them on, and the switch is read once and kept briefly', async () => {
    for (const value of [{ on: 'true' }, { on: 1 }, {}, 'on']) {
      configs.findOne.mockReturnValueOnce(lean({ value }));
      clearInvoiceTextsCache();
      expect(await savedInvoiceTextsOn()).toBe(false);
    }
    configs.findOne.mockReturnValueOnce(lean({ value: { on: true } }));
    clearInvoiceTextsCache();
    expect(await savedInvoiceTextsOn()).toBe(true);
    const reads = configs.findOne.mock.calls.length;
    expect(await invoiceTextsOn()).toBe(true);
    expect(configs.findOne.mock.calls.length).toBe(reads);
  });

  it('the computer-only test switch turns texts on without saving anything, and never works in production', async () => {
    textsSwitch(null);
    process.env.INVOICE_TEXTS_TEST_ON = 'true';
    process.env.NODE_ENV = 'development';
    expect(await invoiceTextsOn()).toBe(true);
    // Admin still shows the saved switch: off.
    expect(await savedInvoiceTextsOn()).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(await invoiceTextsOn()).toBe(false);
    expect(configs.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('a super admin turns them on or off, each change is kept in the audit history, and anything else is refused', async () => {
    textsSwitch(null);
    const refused = await call(updateInvoiceTextsForAdmin, { user: SUPER, body: { on: 'yes' } });
    expect(refused.error).toMatchObject({ statusCode: 400, message: 'Choose whether invoice texts are on or off.' });
    expect(configs.findOneAndUpdate).not.toHaveBeenCalled();

    configs.findOneAndUpdate.mockResolvedValueOnce({});
    const turnedOn = await call(updateInvoiceTextsForAdmin, { user: SUPER, body: { on: true } });
    expect(turnedOn.error).toBeUndefined();
    expect(turnedOn.res.body).toMatchObject({ data: { on: true }, message: 'Invoice texts are on' });
    expect(configs.findOneAndUpdate).toHaveBeenCalledWith(
      { key: 'invoice_texts' },
      { $set: expect.objectContaining({ value: expect.objectContaining({ on: true }) }) },
      { upsert: true, new: true },
    );
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      entityId: 'invoice_texts', reason: 'Invoice texts turned on', performedBy: SUPER._id, changes: { before: false, after: true },
    }));

    // Invoices staff send now also go by text.
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice());
    expect((await sendInvoiceToCustomer(PAYMENT_ID, { text: true, sender: STAFF })).text).toBe('sent');
    expect(staffText).toHaveBeenCalledTimes(1);

    // Admin reads the saved switch fresh.
    textsSwitch(true);
    const read = await call(getInvoiceTextsForAdmin, { user: SUPER });
    expect(read.res.body.data).toEqual({ on: true });
  });

  it('only super admins reach the switch', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/admin.routes.ts'), 'utf8');
    expect(routes).toMatch(
      /router\.use\(requireSuperAdmin\);[\s\S]*router\.get\("\/suprahpay\/invoice-texts", getInvoiceTextsForAdmin\);\s*router\.put\("\/suprahpay\/invoice-texts", updateInvoiceTextsForAdmin\);/,
    );
  });
});

describe('the email service keeps email addresses out of the server log', () => {
  // The real email service (this file uses a stand-in elsewhere), with a stand-in mail server.
  const realEmail = (jest.requireActual('../../src/services/email.service') as { default: any }).default;

  it('logs only the part after "@", for sent emails and for mail server errors that repeat the address', async () => {
    const refused = Object.assign(
      new Error("Can't send mail - all recipients were rejected: 550 5.1.1 <pat@example.com>: Recipient address rejected"),
      { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO', response: '550 5.1.1 <pat@example.com>: Recipient address rejected', rejected: ['pat@example.com'] },
    );
    mockSendMail.mockResolvedValueOnce({ messageId: 'm-1' }).mockRejectedValueOnce(refused);
    const logs = [jest.spyOn(logger, 'info'), jest.spyOn(logger, 'warn'), jest.spyOn(logger, 'error')];
    try {
      await realEmail.sendEmail({ to: 'pat@example.com', subject: 'Hi', text: 'Hello' });
      await expect(realEmail.sendEmail({ to: 'Pat Lee <pat@example.com>, sam@dealer.test', subject: 'Hi', text: 'Hello' }))
        .rejects.toMatchObject({ statusCode: 500 });
      // The email itself still goes to the full address.
      expect(mockSendMail).toHaveBeenCalledTimes(2);
      expect(mockSendMail.mock.calls[0][0].to).toBe('pat@example.com');

      const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
      expect(logged).not.toMatch(/pat@|sam@|Pat Lee/);
      expect(logged).toContain('"to":"[email]@example.com"');
      expect(logged).toContain('[email]@example.com, [email]@dealer.test');
      // Why it failed is still there.
      expect(logged).toContain('550 5.1.1 <[email]@example.com>: Recipient address rejected');
      expect(logged).toContain('EENVELOPE');
    } finally {
      logs.forEach((spy) => spy.mockRestore());
    }
  });
});

describe("pay links: sending a load's invoice again", () => {
  const LOAD_ID = '64b7f0c2a1b2c3d4e5f60a01';
  const CAR_INVOICE_ID = '64b7f0c2a1b2c3d4e5f60902';
  const STAFF = { userId: 'staff-1', name: 'Sam' };
  const load = (fields: Record<string, unknown> = {}) => ({
    _id: LOAD_ID,
    organizationId: ORG_ID,
    loadNumber: 'L-1042',
    status: 'Assigned',
    vehicles: [{ year: 2021, make: 'Toyota', model: 'Camry' }],
    billing: { invoiceId: PAYMENT_ID, vehicleInvoiceId: CAR_INVOICE_ID },
    ...fields,
  });
  // Suprah's shipping invoice to the load's customer: no phone on it.
  const shipping = (fields: Record<string, unknown> = {}) =>
    invoice({ organizationId: 'suprah', forOrganizationId: ORG_ID, billedTo: 'customer', customerPhone: undefined, loadId: LOAD_ID, ...fields });

  it('emails the shipping invoice with a new link, in the dealership name, and tells a customer with an account', async () => {
    loads.findById.mockReturnValueOnce(lean(load()));
    payments.findById.mockReturnValueOnce(lean({ _id: PAYMENT_ID, amount: 250 }));
    payments.findOneAndUpdate.mockResolvedValueOnce(shipping());
    users.findOne.mockReturnValueOnce(lean({ _id: 'cust-1' }));

    const result = await resendLoadInvoice(LOAD_ID, ORG_ID, 'shipping', STAFF);
    expect(result).toMatchObject({ email: 'sent', text: 'not_asked', portal: true });
    expect(deliverySummary(result)).toBe('Invoice sent by email with a link to pay.');

    // The same one-step claim as any send: unpaid, not a dealership's bill, and not sent in the last 2 minutes.
    const [filter, update] = payments.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ _id: PAYMENT_ID, status: { $in: ['pending', 'failed', 'processing'] }, billedTo: { $ne: 'dealership' } });
    expect(filter.$or).toHaveLength(3);
    expect(update.$set.payLinkHash).toMatch(/^[a-f0-9]{64}$/);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'pat@example.com', organizationId: ORG_ID }));
    expect(staffText).not.toHaveBeenCalled();
    expect(safeCreateNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'cust-1',
      title: 'SuprahPay invoice from Action Auto Utah',
      message: 'Action Auto Utah sent you an invoice of $250.00 for shipping your vehicle (load L-1042). Open SuprahPay to pay it.',
    }));
  });

  it("the car invoice names the car in the customer's notice", async () => {
    loads.findById.mockReturnValueOnce(lean(load()));
    payments.findById.mockReturnValueOnce(lean({ _id: CAR_INVOICE_ID, amount: 21650 }));
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice({ _id: CAR_INVOICE_ID, amount: 21650, customerPhone: undefined }));
    users.findOne.mockReturnValueOnce(lean({ _id: 'cust-1' }));

    await resendLoadInvoice(LOAD_ID, ORG_ID, 'car', STAFF);
    expect(payments.findById).toHaveBeenCalledWith(CAR_INVOICE_ID);
    expect(payments.findOneAndUpdate.mock.calls[0][0]).toMatchObject({ _id: CAR_INVOICE_ID });
    expect(safeCreateNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Action Auto Utah sent you an invoice of $21,650.00 for your vehicle (2021 Toyota Camry). Open SuprahPay to pay it.',
    }));
  });

  it("refuses another dealership's load, a cancelled load, a missing invoice and an unknown choice; nothing is sent", async () => {
    await expect(resendLoadInvoice(LOAD_ID, ORG_ID, 'everything', STAFF)).rejects.toMatchObject({ statusCode: 400, message: 'Choose which invoice to send again.' });

    loads.findById.mockReturnValueOnce(lean(load({ organizationId: '64b7f0c2a1b2c3d4e5f60799' })));
    await expect(resendLoadInvoice(LOAD_ID, ORG_ID, 'shipping', STAFF)).rejects.toMatchObject({ statusCode: 404 });

    loads.findById.mockReturnValueOnce(lean(load({ status: 'Cancelled' })));
    await expect(resendLoadInvoice(LOAD_ID, ORG_ID, 'shipping', STAFF)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/cancelled/) });

    loads.findById.mockReturnValueOnce(lean(load({ billing: {} })));
    await expect(resendLoadInvoice(LOAD_ID, ORG_ID, 'car', STAFF)).rejects.toMatchObject({ statusCode: 400, message: 'This load has no car invoice to send.' });

    loads.findById.mockReturnValueOnce(lean(load()));
    orgs.findById.mockReturnValueOnce(lean({ _id: ORG_ID, suprahPay: { enabled: false } }));
    await expect(resendLoadInvoice(LOAD_ID, ORG_ID, 'shipping', STAFF)).rejects.toMatchObject({ statusCode: 403 });

    expect(payments.findOneAndUpdate).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('a paid invoice, a dealership bill or one sent moments ago is refused in plain words', async () => {
    const refused = async (current: Record<string, unknown>) => {
      loads.findById.mockReturnValueOnce(lean(load()));
      payments.findById.mockReturnValueOnce(lean({ _id: PAYMENT_ID, amount: 250 }));
      payments.findOneAndUpdate.mockResolvedValueOnce(null);
      payments.findById.mockReturnValueOnce(lean(current));
      return resendLoadInvoice(LOAD_ID, ORG_ID, 'shipping', STAFF).catch((error) => error);
    };
    expect(await refused({ status: 'succeeded', billedTo: 'customer' })).toMatchObject({ statusCode: 400, message: "This invoice isn't waiting for payment, so it can't be sent." });
    expect(await refused({ status: 'pending', billedTo: 'dealership' })).toMatchObject({ statusCode: 400, message: expect.stringMatching(/dealership's bill/) });
    expect(await refused({ status: 'pending', billedTo: 'customer', payLinkSentAt: new Date() })).toMatchObject({ statusCode: 429 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('only staff with Finance access can reach it', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/load.routes.ts'), 'utf8');
    expect(routes).toContain('router.post("/:id/billing/send-again", staffOnly, requireFinanceAccess, loadController.resendLoadInvoiceToCustomer);');
  });
});

describe('pay links: the receipt to an email the customer types after paying (2026-12-16)', () => {
  const ask = (body: Record<string, unknown>) => call(paymentController.emailPayLinkReceipt, { body });
  const paid = (fields: Record<string, unknown> = {}) => invoice({ status: 'succeeded', paidAt: new Date(), stripeChargeId: 'ch_1', stripePaymentIntentId: 'pi_1', ...fields });
  const { secret } = newPayLink();

  it("Stripe sends its receipt there; the email is kept on the payment, never in place of the invoice's own, and never logged", async () => {
    payments.findOne.mockResolvedValueOnce(paid());
    payments.findOneAndUpdate.mockResolvedValueOnce(paid({ receiptEmailCount: 1 }));
    stripe.charges.update.mockResolvedValueOnce({ id: 'ch_1' });
    const logs = [jest.spyOn(logger, 'info'), jest.spyOn(logger, 'warn')];
    const { res, error } = await ask({ secret, email: '  New.Email@Example.com ' });
    expect(error).toBeUndefined();
    expect(stripe.charges.update).toHaveBeenCalledWith('ch_1', { receipt_email: 'new.email@example.com' });
    const saved = payments.updateOne.mock.calls[0][1].$set;
    expect(saved).toMatchObject({ receiptEmail: 'new.email@example.com' });
    expect(saved).not.toHaveProperty('customerEmail');
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body.data).toEqual({ sent: true });
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toMatch(/example\.com/i);
    logs.forEach((spy) => spy.mockRestore());
  });

  it('only a real link to a paid invoice, with a real email, gets that far', async () => {
    expect((await ask({ secret: 'short', email: 'a@example.com' })).error?.statusCode).toBe(404);
    expect(payments.findOne).not.toHaveBeenCalled();
    for (const email of [undefined, '', 'nope', 'a@b', { $ne: '' }, ['a@example.com'], 'a@example.com,b@example.com', 'a@example.com\nBcc: b@example.com', `${'a'.repeat(250)}@example.com`]) {
      payments.findOne.mockResolvedValueOnce(paid());
      expect((await ask({ secret, email })).error).toMatchObject({ statusCode: 400, message: 'Enter your full email address, for example name@example.com.' });
    }
    for (const status of ['pending', 'processing', 'cancelled', 'refunded']) {
      payments.findOne.mockResolvedValueOnce(invoice({ status }));
      expect((await ask({ secret, email: 'a@example.com' })).error?.statusCode).toBe(409);
    }
    expect(stripe.charges.update).not.toHaveBeenCalled();
    expect(receiptEmailFrom(' A@Example.com ')).toBe('a@example.com');
  });

  it("isn't sent to the same email twice, or more than 5 times for one invoice", async () => {
    payments.findOne.mockResolvedValueOnce(paid({ receiptEmail: 'a@example.com', receiptEmailCount: 1 }));
    expect((await ask({ secret, email: 'A@example.com' })).error).toMatchObject({ statusCode: 409, message: expect.stringMatching(/already sent your receipt to this email/) });
    expect(payments.findOneAndUpdate).not.toHaveBeenCalled();

    payments.findOne.mockResolvedValueOnce(paid({ receiptEmailCount: 5 }));
    payments.findOneAndUpdate.mockResolvedValueOnce(null);
    expect((await ask({ secret, email: 'b@example.com' })).error?.statusCode).toBe(429);
    // Counted in one step, only while it's under the limit.
    expect(payments.findOneAndUpdate.mock.calls[0]).toEqual([
      { _id: PAYMENT_ID, status: 'succeeded', receiptEmailCount: { $not: { $gte: 5 } } },
      { $inc: { receiptEmailCount: 1 } },
      { new: true },
    ]);
    expect(stripe.charges.update).not.toHaveBeenCalled();
  });

  it("when Stripe can't send it, it doesn't count, nothing is saved, and the customer is told what to do", async () => {
    const fails = async (problem: unknown) => {
      payments.updateOne.mockClear();
      payments.findOne.mockResolvedValueOnce(paid());
      payments.findOneAndUpdate.mockResolvedValueOnce(paid({ receiptEmailCount: 1 }));
      stripe.charges.update.mockRejectedValueOnce(problem);
      const { error } = await ask({ secret, email: 'a@example.com' });
      expect(payments.updateOne.mock.calls).toEqual([[{ _id: PAYMENT_ID }, { $inc: { receiptEmailCount: -1 } }]]);
      return error;
    };
    expect(await fails({ type: 'StripeConnectionError' })).toMatchObject({ statusCode: 502, message: "We couldn't send your receipt just now. Please try again in a moment, or print it instead." });
    expect(await fails({ type: 'StripeInvalidRequestError', param: 'receipt_email' })).toMatchObject({ statusCode: 400, message: expect.stringMatching(/didn't work/) });
  });

  it("finds the payment's charge when it wasn't saved, and still succeeds if Suprah can't save the email", async () => {
    payments.findOne.mockResolvedValueOnce(paid({ stripeChargeId: undefined }));
    payments.findOneAndUpdate.mockResolvedValueOnce(paid());
    stripe.paymentIntents.retrieve.mockResolvedValueOnce({ id: 'pi_1', latest_charge: 'ch_from_stripe' });
    stripe.charges.update.mockResolvedValueOnce({});
    payments.updateOne.mockRejectedValueOnce(new Error('database busy'));
    const { res, error } = await ask({ secret, email: 'a@example.com' });
    expect(error).toBeUndefined();
    expect(res.body.data).toEqual({ sent: true });
    expect(stripe.charges.update.mock.calls[0][0]).toBe('ch_from_stripe');
  });

  it('is open without signing in, with its own limit on tries', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/payment.routes.ts'), 'utf8');
    const open = routes.slice(0, routes.indexOf('router.use(auth());'));
    expect(open).toContain("router.post('/pay-link/email-receipt', payLinkLimiter('receipt', 10), paymentController.emailPayLinkReceipt);");
  });
});

describe('pay links: paying without an account', () => {
  const view = (body: Record<string, unknown>) => call(paymentController.viewPayLink, { body });
  const pay = (body: Record<string, unknown>) => call(paymentController.payWithPayLink, { body });

  it("a missing, malformed or injected secret gets the same answer and never reaches the database", async () => {
    for (const secret of [undefined, '', 'short', { $ne: '' }, ['x']]) {
      const { error } = await view({ secret });
      expect(error?.statusCode).toBe(404);
      expect(error?.message).toMatch(/This payment link isn't working/);
    }
    expect(payments.findOne).not.toHaveBeenCalled();
  });

  it('an unknown or replaced link, or a dealership bill, gets that same answer', async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(null);
    expect((await view({ secret })).error?.statusCode).toBe(404);
    expect(payments.findOne).toHaveBeenCalledWith({ payLinkHash: sha256(secret) });

    payments.findOne.mockResolvedValueOnce(invoice({ organizationId: 'suprah', billedTo: 'dealership' }));
    expect((await view({ secret })).error?.statusCode).toBe(404);
  });

  it("shows the invoice with nothing private, and isn't kept in any cache", async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(invoice());
    const { res, error } = await view({ secret });
    expect(error).toBeUndefined();
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ state: 'due', dealershipName: 'Action Auto Utah', amount: 250 });
    expect(JSON.stringify(res.body)).not.toMatch(/pat@example\.com|555-0100|Pat Lee|Staff only|cus_1|64b7f0c2a1b2c3d4e5f60901/);
  });

  it('back from Stripe without paying: the payment page is closed and the invoice is due again', async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(invoice({ status: 'processing', stripeCheckoutSessionId: 'cs_1' }));
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ id: 'cs_1', status: 'expired', payment_status: 'unpaid' });
    payments.findById.mockResolvedValueOnce(invoice({ status: 'pending', stripeCheckoutSessionId: 'cs_1' }));
    const { res } = await view({ secret, left: true });
    expect(payments.updateOne).toHaveBeenCalledWith({ _id: PAYMENT_ID, status: 'processing' }, { $set: { status: 'pending' } });
    expect(res.body.data.state).toBe('due');
  });

  it('back from Stripe after paying: marked paid once, and the page says so', async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(invoice({ status: 'processing', stripeCheckoutSessionId: 'cs_1' }));
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ id: 'cs_1', status: 'complete', payment_status: 'paid', payment_intent: 'pi_1' });
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice({ status: 'succeeded', paidAt: new Date() }));
    users.findOne.mockReturnValue({ select: () => Promise.resolve(null) });
    payments.findById.mockResolvedValueOnce(invoice({ status: 'succeeded', paidAt: new Date(), stripePaymentIntentId: 'pi_1' }));
    const card = { type: 'card', card: { brand: 'visa', last4: '4242' } };
    stripe.paymentIntents.retrieve
      .mockResolvedValueOnce({ id: 'pi_1', latest_charge: 'ch_1' })
      .mockResolvedValueOnce({ id: 'pi_1', latest_charge: { id: 'ch_1', payment_method_details: card } });
    stripe.charges.retrieve.mockResolvedValueOnce({ id: 'ch_1', receipt_url: 'https://pay.stripe.com/receipts/x', payment_method_details: card });
    const { res } = await view({ secret });
    expect(payments.findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: PAYMENT_ID, status: { $nin: ['succeeded', 'refunded'] } });
    // Stripe's receipt is saved here too, so the customer's SuprahPay page can open it (2026-12-15); the card isn't.
    expect(payments.findOneAndUpdate.mock.calls[0][1].$set).toMatchObject({
      stripePaymentIntentId: 'pi_1', stripeChargeId: 'ch_1', receiptUrl: 'https://pay.stripe.com/receipts/x', paymentMethod: 'card',
    });
    expect(JSON.stringify(payments.findOneAndUpdate.mock.calls)).not.toContain('4242');
    expect(res.body.data).toMatchObject({ state: 'paid', card: { brand: 'Visa', last4: '4242' }, lineItems: [{ label: 'Window tint' }] });
  });

  it("a paid invoice's link opens its receipt any time, with or without Stripe's answer, and saves nothing", async () => {
    const { secret } = newPayLink();
    const paid = invoice({ status: 'succeeded', paidAt: new Date('2026-10-01T16:00:00.000Z'), payLinkExpiresAt: new Date('2026-10-30T00:00:00.000Z'), stripePaymentIntentId: 'pi_9' });
    payments.findOne.mockResolvedValueOnce(paid).mockResolvedValueOnce(paid);
    stripe.paymentIntents.retrieve.mockResolvedValueOnce({ id: 'pi_9', latest_charge: { id: 'ch_9', payment_method_details: { card: { brand: 'mastercard', last4: '4444' } } } });
    const first = await view({ secret });
    expect(first.res.body.data).toMatchObject({ state: 'paid', amount: 250, card: { brand: 'Mastercard', last4: '4444' } });
    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledWith('pi_9', { expand: ['latest_charge'] }, { timeout: 5000, maxNetworkRetries: 0 });
    expect(JSON.stringify(first.res.body)).not.toMatch(/pat@example\.com|555-0100|Pat Lee|Staff only|cus_1|pi_9|ch_9/);

    stripe.paymentIntents.retrieve.mockRejectedValueOnce(new Error('Stripe is down'));
    const second = await view({ secret });
    expect(second.error).toBeUndefined();
    expect(second.res.body.data).toMatchObject({ state: 'paid', amount: 250 });
    expect(second.res.body.data.card).toBeUndefined();

    expect(payments.findOneAndUpdate).not.toHaveBeenCalled();
    expect(payments.updateOne).not.toHaveBeenCalled();
  });

  it("an unpaid invoice never asks Stripe for a card", async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(invoice({ stripePaymentIntentId: 'pi_old' }));
    expect((await view({ secret })).res.body.data.card).toBeUndefined();
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it("opens Stripe's page for an unpaid invoice; the secret never goes to Stripe", async () => {
    const { secret } = newPayLink();
    payments.findOne.mockResolvedValueOnce(invoice());
    stripe.checkout.sessions.create.mockResolvedValueOnce({ id: 'cs_2', url: 'https://checkout.stripe.com/c/pay/cs_2' });
    payments.findOneAndUpdate.mockResolvedValueOnce(invoice({ status: 'processing', stripeCheckoutSessionId: 'cs_2' }));
    const { res, error } = await pay({ secret });
    expect(error).toBeUndefined();
    expect(res.body.data).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_2' });
    const params = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.success_url).toMatch(/\/pay\/invoice\?back=paid$/);
    expect(params.cancel_url).toMatch(/\/pay\/invoice\?back=left$/);
    expect(JSON.stringify(params)).not.toContain(secret);
    expect(params.line_items[0].price_data.unit_amount).toBe(25000);
  });

  it("refuses an expired link, a paid or cancelled invoice, and one over SuprahPay's limit", async () => {
    const { secret } = newPayLink();
    const tryPay = async (fields: Record<string, unknown>, platform?: Record<string, unknown>) => {
      if (platform) configs.findOne.mockReturnValueOnce(lean({ value: platform }));
      payments.findOne.mockResolvedValueOnce(invoice(fields));
      return (await pay({ secret })).error;
    };
    expect(await tryPay({ payLinkExpiresAt: new Date(Date.now() - 1000) })).toMatchObject({
      statusCode: 410, message: 'This payment link has expired. Ask Action Auto Utah to send the invoice again.',
    });
    expect(await tryPay({ status: 'succeeded' })).toMatchObject({ statusCode: 409, message: 'This invoice is already paid. Thank you!' });
    expect(await tryPay({ status: 'cancelled' })).toMatchObject({ statusCode: 400 });
    clearPlatformSettingsCache();
    expect(await tryPay({}, { feePercent: 0, maxPaymentAmount: 100 })).toMatchObject({ statusCode: 400 });
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});
