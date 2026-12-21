import mongoose from 'mongoose';
import Payment from '../models/Payment.model';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { notifyOrgAdmins, safeCreateNotification } from '../utils/safeNotification';
import { AWAITING_PAYMENT_STATUSES } from '../utils/customerPayments';
import { isSuprahBilled } from '../utils/loadBilling';
import { invoiceTextsOn } from './suprahPaySettings.service';
import {
  PAY_LINK_RESEND_WAIT_MS,
  invoiceEmail,
  invoiceText,
  newPayLink,
  payLinkUrl,
} from '../utils/invoicePayLink';

/**
 * Sends a SuprahPay invoice to the customer with its private pay link
 * (2026-12-09): by email when the invoice has one, by text when asked and it
 * has a phone number, and as a notice in their Suprah account when they have one.
 * Customers don't need an account to pay. Texts go only once a super admin
 * has turned invoice texts on (2026-12-10); until then, email only.
 *
 * - Staff "Send to customer": email and text (the text comes from the
 *   dealership's texting number, in the staff member's name).
 * - Automatic invoices (a load's shipping or car invoice, an Aftermarket
 *   invoice): email only.
 *
 * Invoice emails are bills, so they still go to customers who unsubscribed
 * from the dealership's marketing emails. Texts never go to anyone who replied
 * STOP. Nothing about the customer or the link is written to the server log.
 */

/** no_email: the invoice has only a phone number (2026-12-16). */
export type EmailOutcome = 'sent' | 'failed' | 'no_email';
/** texts_off: invoice texts aren't turned on yet (a super admin's switch, 2026-12-10), so it went by email only. */
export type TextOutcome = 'sent' | 'not_asked' | 'texts_off' | 'no_phone' | 'opted_out' | 'not_allowed' | 'bad_number' | 'failed';

export interface InvoiceDelivery {
  email: EmailOutcome;
  text: TextOutcome;
  /** Whether the customer also got a notice in their Suprah account. */
  portal: boolean;
  linkExpiresAt: string;
}

export interface InvoiceSender {
  userId: string;
  name?: string;
}

export interface SendInvoiceOptions {
  /** Also text the link to the invoice's phone number. */
  text: boolean;
  /** The staff member sending it (texts show their name); automatic sends leave it out. */
  sender?: InvoiceSender;
  /** Refuse a second send within PAY_LINK_RESEND_WAIT_MS (staff sends). */
  waitBetweenSends?: boolean;
  /** The notice for a customer with a Suprah account; leave out when the caller sends its own. */
  portalNotice?: { title: string; message: string };
}

/** The dealership an invoice belongs to: for Suprah's own shipping invoices, the load's dealership. */
const dealershipIdOf = (payment: { organizationId?: unknown; forOrganizationId?: unknown }) =>
  String((isSuprahBilled(payment) ? payment.forOrganizationId : payment.organizationId) ?? '');

const money = (value: number) =>
  `$${(Number.isFinite(value) ? value : 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function dealershipNameOf(id: string): Promise<string> {
  if (!mongoose.isValidObjectId(id)) return '';
  const org = await Organization.findById(id).select('name').lean<{ name?: string }>();
  return String(org?.name ?? '').trim();
}

/** Why an invoice couldn't get a new link: the plain reason staff see. */
async function refusalFor(paymentId: unknown, now: Date): Promise<ApiError> {
  const current = await Payment.findById(paymentId)
    .select('status billedTo payLinkSentAt')
    .lean<{ status?: string; billedTo?: string; payLinkSentAt?: Date }>();
  if (!current) return new ApiError(404, 'That invoice could not be found.');
  if (current.billedTo === 'dealership') {
    return new ApiError(400, "This is a dealership's bill from Suprah. It's paid on the dealership's SuprahPay page, so it isn't sent to a customer.");
  }
  if (!(AWAITING_PAYMENT_STATUSES as readonly string[]).includes(String(current.status))) {
    return new ApiError(400, "This invoice isn't waiting for payment, so it can't be sent.");
  }
  const sentAt = current.payLinkSentAt ? new Date(current.payLinkSentAt).getTime() : 0;
  if (sentAt && now.getTime() - sentAt < PAY_LINK_RESEND_WAIT_MS) {
    return new ApiError(429, 'This invoice was sent less than 2 minutes ago. Please wait a moment before sending it again.');
  }
  return new ApiError(409, 'This invoice changed a moment ago. Refresh and try again.');
}

/**
 * An email or texting error, safe for the server log: an email provider's
 * error can repeat the address it refused, and a texting error the number.
 * Short codes that say why (like "550 5.1.1") are kept.
 */
const errorForLog = (error: unknown) =>
  String((error as Error)?.message ?? '')
    .replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{5,}\d/g, (run) => (run.replace(/\D/g, '').length >= 7 ? '[number]' : run))
    .slice(0, 300);

/** Texts the link; never throws. */
async function textInvoice(
  dealershipId: string,
  phone: string,
  body: string,
  customerName: string,
  sender?: InvoiceSender,
): Promise<TextOutcome> {
  try {
    const communication = await import('./communication.service');
    const sent = sender
      ? await communication.sendStaffAttributedSms({
        orgId: dealershipId,
        toPhone: phone,
        body,
        customerName,
        actor: { userId: sender.userId, name: sender.name },
      })
      : await communication.sendSystemSms({ orgId: dealershipId, toPhone: phone, body, customerName });
    return sent === false ? 'opted_out' : 'sent';
  } catch (error) {
    const [{ isContactRestrictedError }, { isSmsDestinationError }, { SmsDeliveryUncertainError }] = await Promise.all([
      import('./contactRestriction.service'),
      import('../utils/smsDestination'),
      import('./communication.service'),
    ]);
    if (isContactRestrictedError(error)) return 'not_allowed';
    if (isSmsDestinationError(error)) return 'bad_number';
    // The texting service took it, but its record couldn't be confirmed.
    if (error instanceof SmsDeliveryUncertainError && error.providerMessageId) return 'sent';
    logger.warn({ err: errorForLog(error) }, 'SuprahPay invoice text not sent');
    return 'failed';
  }
}

/** Emails the link; never throws. */
async function emailInvoice(dealershipId: string, to: string, content: { subject: string; text: string; html: string }): Promise<EmailOutcome> {
  try {
    const { default: emailService } = await import('./email.service');
    await emailService.sendEmail({ to, ...content, ...(mongoose.isValidObjectId(dealershipId) ? { organizationId: dealershipId } : {}) });
    return 'sent';
  } catch (error) {
    logger.warn({ err: errorForLog(error) }, 'SuprahPay invoice email not sent');
    return 'failed';
  }
}

/**
 * Gives the invoice a new pay link and sends it. The old link stops working
 * at once. Refused (nothing sent) when the invoice isn't waiting for payment,
 * is a dealership's bill from Suprah, or staff sent it moments ago. When
 * neither the email nor the text went out, the new link is removed again and
 * a 502 says so, so staff can fix the details and send it again.
 */
export async function sendInvoiceToCustomer(paymentId: unknown, options: SendInvoiceOptions): Promise<InvoiceDelivery> {
  if (!mongoose.isValidObjectId(paymentId)) throw new ApiError(404, 'That invoice could not be found.');
  const now = new Date();
  const link = newPayLink(now);

  const waitFilter = options.waitBetweenSends
    ? {
      $or: [
        { payLinkSentAt: { $exists: false } },
        { payLinkSentAt: null },
        { payLinkSentAt: { $lte: new Date(now.getTime() - PAY_LINK_RESEND_WAIT_MS) } },
      ],
    }
    : {};
  // One step: only an unpaid invoice that isn't a dealership's bill gets the
  // new link, so two sends at once can't both go out.
  const payment = await Payment.findOneAndUpdate(
    {
      _id: paymentId,
      status: { $in: [...AWAITING_PAYMENT_STATUSES] },
      billedTo: { $ne: 'dealership' },
      ...waitFilter,
    },
    { $set: { payLinkHash: link.hash, payLinkSentAt: now, payLinkExpiresAt: link.expiresAt } },
    { new: true },
  );
  if (!payment) throw await refusalFor(paymentId, now);

  const dealershipId = dealershipIdOf(payment);
  const dealershipName = await dealershipNameOf(dealershipId);
  const url = payLinkUrl(link.secret);
  const customerEmail = String(payment.customerEmail ?? '').trim().toLowerCase();
  const customerName = String(payment.customerName ?? '').trim();
  const phone = String(payment.customerPhone ?? '').trim();

  const email = customerEmail
    ? await emailInvoice(dealershipId, customerEmail, invoiceEmail({
      customerName,
      dealershipName,
      amount: payment.amount,
      description: payment.description,
      invoiceNumber: payment.invoiceNumber,
      dueDate: payment.dueDate,
      url,
      expiresAt: link.expiresAt,
    }))
    : 'no_email';

  let text: TextOutcome = 'not_asked';
  if (options.text) {
    if (!(await invoiceTextsOn())) text = 'texts_off';
    else {
      text = phone
        ? await textInvoice(dealershipId, phone, invoiceText({ dealershipName, amount: payment.amount, url, expiresAt: link.expiresAt }), customerName, options.sender)
        : 'no_phone';
    }
  }

  let portal = false;
  if (options.portalNotice && customerEmail) {
    try {
      const customer = await User.findOne({ email: customerEmail, emailVerified: true }).select('_id').lean<{ _id: unknown }>();
      if (customer) {
        await safeCreateNotification({
          userId: String(customer._id),
          organizationId: dealershipId,
          type: 'payment_request',
          title: options.portalNotice.title,
          message: options.portalNotice.message,
          metadata: {
            paymentId: String(payment._id),
            amount: payment.amount,
            description: payment.description,
            invoiceNumber: payment.invoiceNumber,
            route: '/customer/payments',
          },
        });
        portal = true;
      }
    } catch {
      // The email and text already went out.
    }
  }

  if (email !== 'sent' && text !== 'sent') {
    // Nobody got this link: remove it (unless a newer send replaced it), so
    // staff can correct the details and send again straight away.
    await Payment.updateOne(
      { _id: payment._id, payLinkHash: link.hash },
      { $unset: { payLinkHash: 1, payLinkSentAt: 1, payLinkExpiresAt: 1 } },
    ).catch(() => undefined);
    logger.warn({ paymentId: String(payment._id), text }, 'SuprahPay invoice could not be sent by email or text');
    throw new ApiError(502, sendFailureMessage(text, email));
  }

  logger.info({ paymentId: String(payment._id), email, text, portal }, 'SuprahPay invoice sent with a pay link');
  return { email, text, portal, linkExpiresAt: link.expiresAt.toISOString() };
}

function sendFailureMessage(text: TextOutcome, email: EmailOutcome): string {
  const textPart: Partial<Record<TextOutcome, string>> = {
    no_phone: ' There is no phone number on it for a text.',
    opted_out: ' The customer replied STOP to texts from your dealership, so no text was sent.',
    not_allowed: ' The customer is marked as not to be contacted, so no text was sent.',
    bad_number: " The phone number on it can't get texts.",
  };
  if (email === 'no_email') {
    const why = text === 'texts_off' ? ' Invoice texts are turned off right now.' : textPart[text] ?? ' The text didn\'t go through. Try again in a few minutes.';
    return `The invoice couldn't be sent. It has no email, so it can only go by text.${why} You can also cancel it and make a new one with the customer's email.`;
  }
  return `The invoice couldn't be sent: the email didn't go through.${textPart[text] ?? ''} Check the customer's email address and try again in a few minutes.`;
}

/** What staff see after sending: which ways the invoice went out, and why not the others. */
export function deliverySummary(delivery: Pick<InvoiceDelivery, 'email' | 'text'>): string {
  const sentBy = [delivery.email === 'sent' ? 'email' : '', delivery.text === 'sent' ? 'text' : ''].filter(Boolean).join(' and ');
  const notes: string[] = [];
  if (delivery.email === 'failed') notes.push("The email didn't go through, so check the customer's email address.");
  const textNote: Partial<Record<TextOutcome, string>> = {
    no_phone: 'No text was sent because the invoice has no phone number.',
    opted_out: 'No text was sent because the customer replied STOP to texts from your dealership.',
    not_allowed: 'No text was sent because the customer is marked as not to be contacted.',
    bad_number: "No text was sent because the phone number on the invoice can't get texts.",
    failed: "The text didn't go through. The customer can still pay from the email.",
  };
  if (textNote[delivery.text]) notes.push(textNote[delivery.text] as string);
  return [`Invoice sent by ${sentBy} with a link to pay.`, ...notes].join(' ');
}

/**
 * Emails an automatic invoice (a load's shipping or car invoice, an
 * Aftermarket invoice) in the background. Never throws and never slows the
 * step that made the invoice. If the email can't be sent, the dealership's
 * admins are told so they can reach the customer.
 */
export function emailInvoiceInBackground(paymentId: unknown): void {
  void (async () => {
    try {
      await sendInvoiceToCustomer(paymentId, { text: false });
    } catch (error) {
      if (!(error instanceof ApiError) || error.statusCode !== 502) {
        logger.warn({ paymentId: String(paymentId), err: errorForLog(error) }, 'Automatic SuprahPay invoice email skipped');
        return;
      }
      try {
        const payment = await Payment.findById(paymentId)
          .select('organizationId forOrganizationId customerName amount invoiceNumber')
          .lean<{ organizationId?: string; forOrganizationId?: string; customerName?: string; amount?: number; invoiceNumber?: string }>();
        if (!payment) return;
        const who = String(payment.customerName ?? '').trim() || 'The customer';
        const which = payment.invoiceNumber ? `invoice ${payment.invoiceNumber}` : 'their invoice';
        await notifyOrgAdmins(
          dealershipIdOf(payment),
          'general',
          "Invoice email didn't go through",
          `We couldn't email ${who} ${which} for ${money(Number(payment.amount) || 0)}. Check the email address on it and let them know, or ask them to sign in to Suprah to pay it.`,
          { paymentId: String(paymentId), route: '/billing/payments' },
        );
      } catch {
        // Logged above; nothing else to do.
      }
    }
  })();
}
