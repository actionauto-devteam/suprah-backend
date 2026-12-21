import crypto from 'crypto';
import { isAwaitingPayment } from './customerPayments';

/**
 * Private pay links for SuprahPay invoices (2026-12-09).
 *
 * A customer can pay an invoice from its email or text without a Suprah
 * account. Each link carries a long random secret made for that one invoice
 * (never the invoice number). Suprah keeps only a fingerprint (SHA-256) of the
 * secret, so the database never holds a working link. An unpaid invoice can be
 * paid with its link for 30 days; sending the invoice again makes a new link
 * and the old one stops working. Once it's paid, the link opens the receipt
 * (2026-12-15).
 *
 * The secret sits after "#" in the address, which browsers never send to a
 * server, so it stays out of website and server logs and isn't passed on to
 * other sites. The pay page sends it to Suprah's server in the request body.
 */

/** Where customers open Suprah (also where Stripe sends them back). */
export const CUSTOMER_APP_URL =
  process.env.CUSTOMER_APP_URL ||
  process.env.CLIENT_URL ||
  process.env.FRONTEND_URL ||
  'http://localhost:3000';

/** The customer app address without a trailing "/". */
function appBase(): string {
  let url = CUSTOMER_APP_URL;
  while (url.endsWith("/")) url = url.slice(0, -1);
  return url;
}

/** How long a link works. */
export const PAY_LINK_DAYS = 30;
/** Staff can't send the same invoice again sooner than this (double clicks, repeated sends). */
export const PAY_LINK_RESEND_WAIT_MS = 2 * 60 * 1000;
/** How many times a customer can ask for a paid invoice's receipt by email from its link. */
export const RECEIPT_EMAILS_PER_INVOICE = 5;
/** Utah time, for the dates customers read. */
const STORE_TIME_ZONE = 'America/Denver';

/** 32 random bytes in base64url: always 43 letters, digits, "-" or "_". */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface NewPayLink {
  secret: string;
  hash: string;
  expiresAt: Date;
}

export function payLinkHash(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** A new link for an invoice, working for PAY_LINK_DAYS from `now`. */
export function newPayLink(now: Date = new Date()): NewPayLink {
  const secret = crypto.randomBytes(32).toString('base64url');
  return { secret, hash: payLinkHash(secret), expiresAt: new Date(now.getTime() + PAY_LINK_DAYS * 24 * 60 * 60 * 1000) };
}

/** The fingerprint of a secret a visitor sent, or null when it isn't one Suprah could have made. */
export function payLinkHashFrom(value: unknown): string | null {
  return typeof value === 'string' && SECRET_PATTERN.test(value) ? payLinkHash(value) : null;
}

/** The address customers open. */
export function payLinkUrl(secret: string): string {
  return `${appBase()}/pay/invoice#${secret}`;
}

/** Where Stripe's payment page sends the customer back to (the page keeps the secret itself). */
export function payLinkReturnUrls(): { success: string; cancel: string } {
  const page = `${appBase()}/pay/invoice`;
  return { success: `${page}?back=paid`, cancel: `${page}?back=left` };
}

const EMAIL_PATTERN = /^[^\s@<>"'(),;:\\]+@[^\s@<>"'(),;:\\]+\.[^\s@<>"'(),;:\\]+$/;

/** The email address a customer typed for their receipt, or null when it isn't one. */
export function receiptEmailFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
}

export function payLinkExpired(expiresAt: Date | string | null | undefined, now: Date = new Date()): boolean {
  const ends = expiresAt ? new Date(expiresAt).getTime() : Number.NaN;
  return !Number.isFinite(ends) || ends <= now.getTime();
}

// ─── What the pay page shows ──────────────────────────────────────────────────

export type PayLinkState = 'due' | 'paid' | 'cancelled' | 'refunded' | 'expired';

export interface PayLinkInvoice {
  status?: string | null;
  amount?: number | null;
  currency?: string | null;
  invoiceNumber?: string | null;
  description?: string | null;
  lineItems?: Array<{ label?: string; kind?: string; quantity?: number; unitPrice?: number; lineTotal?: number }> | null;
  subtotal?: number | null;
  taxRate?: number | null;
  taxAmount?: number | null;
  dueDate?: Date | string | null;
  customerNote?: string | null;
  paidAt?: Date | string | null;
  refundedAmount?: number | null;
  payLinkExpiresAt?: Date | string | null;
  customerEmail?: string | null;
  receiptEmail?: string | null;
}

export interface PayLinkLine {
  label: string;
  kind: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

/** The card on a receipt: its kind and last 4 digits, nothing else. */
export interface PayLinkCard {
  brand: string;
  last4: string;
}

export interface PayLinkView {
  state: PayLinkState;
  dealershipName: string;
  invoiceNumber?: string;
  description?: string;
  lineItems?: PayLinkLine[];
  subtotal?: number;
  taxRate?: number;
  taxAmount?: number;
  amount?: number;
  currency?: string;
  dueDate?: string;
  customerNote?: string;
  paidAt?: string;
  /** Paid invoices only: the card, when Stripe says, and what was refunded since. */
  card?: PayLinkCard;
  refundedAmount?: number;
  /** Paid invoices only: whether Stripe has an email for the receipt. Which email is never shown. */
  receiptEmailed?: boolean;
  linkExpiresAt?: string;
}

const isoOf = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};
const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const CARD_NAMES: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  discover: 'Discover',
  diners: 'Diners Club',
  jcb: 'JCB',
  unionpay: 'UnionPay',
};

/** The card from what Stripe says about a payment, or undefined when it wasn't a card. */
export function payLinkCardFrom(
  method: { card?: { brand?: string | null; last4?: string | null } | null } | null | undefined,
): PayLinkCard | undefined {
  const last4 = method?.card?.last4;
  if (typeof last4 !== 'string' || !/^\d{4}$/.test(last4)) return undefined;
  return { brand: CARD_NAMES[String(method?.card?.brand ?? '').toLowerCase()] ?? 'Card', last4 };
}

/**
 * What the pay page may show for an invoice. Only what's needed to pay it, or
 * its receipt once it's paid: never the customer's name, email or phone, staff
 * notes, who sent it, or any Stripe or Suprah reference. A cancelled, refunded
 * or expired one shows only which dealership it's from.
 */
export function payLinkView(
  invoice: PayLinkInvoice,
  dealershipName: string,
  { now = new Date(), card, receiptEmailed }: { now?: Date; card?: PayLinkCard; receiptEmailed?: boolean } = {},
): PayLinkView {
  const dealership = String(dealershipName || '').trim();
  const paid = invoice.status === 'succeeded';
  if (invoice.status === 'refunded') return { state: 'refunded', dealershipName: dealership };
  if (!paid && !isAwaitingPayment(invoice.status)) return { state: 'cancelled', dealershipName: dealership };
  if (!paid && payLinkExpired(invoice.payLinkExpiresAt, now)) return { state: 'expired', dealershipName: dealership };

  const lines = Array.isArray(invoice.lineItems)
    ? invoice.lineItems.map((line) => ({
      label: String(line?.label ?? ''),
      kind: String(line?.kind ?? 'product'),
      quantity: numberOf(line?.quantity) ?? 1,
      unitPrice: numberOf(line?.unitPrice) ?? 0,
      lineTotal: numberOf(line?.lineTotal) ?? 0,
    }))
    : undefined;
  const billed = {
    dealershipName: dealership,
    invoiceNumber: invoice.invoiceNumber || undefined,
    description: invoice.description || undefined,
    lineItems: lines && lines.length ? lines : undefined,
    subtotal: numberOf(invoice.subtotal),
    taxRate: numberOf(invoice.taxRate),
    taxAmount: numberOf(invoice.taxAmount),
    amount: numberOf(invoice.amount),
    currency: invoice.currency || 'usd',
  };
  if (paid) {
    const refunded = numberOf(invoice.refundedAmount) ?? 0;
    return {
      state: 'paid',
      ...billed,
      paidAt: isoOf(invoice.paidAt),
      card,
      refundedAmount: refunded > 0 ? refunded : undefined,
      receiptEmailed: Boolean(receiptEmailed || invoice.customerEmail || invoice.receiptEmail),
    };
  }
  return {
    state: 'due',
    ...billed,
    dueDate: isoOf(invoice.dueDate),
    customerNote: invoice.customerNote || undefined,
    linkExpiresAt: isoOf(invoice.payLinkExpiresAt),
  };
}

// ─── The email and the text ───────────────────────────────────────────────────

const money = (value: number) =>
  `$${(Number.isFinite(value) ? value : 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "January 8, 2027" in Utah time, for a moment in time (the link's end). */
function dayOf(value: Date): string {
  return value.toLocaleDateString('en-US', { timeZone: STORE_TIME_ZONE, month: 'long', day: 'numeric', year: 'numeric' });
}

/** A due date is a calendar day saved at midnight UTC, so it's read in UTC (never a day early). */
function dueDayOf(value: Date | string): string {
  return new Date(value).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
}

/** One line of plain text: no line breaks (they could start new email headers) and no extra spaces. */
const oneLine = (value: unknown, max: number) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface InvoiceMessageInput {
  customerName?: string | null;
  dealershipName?: string | null;
  amount: number;
  description?: string | null;
  invoiceNumber?: string | null;
  dueDate?: Date | string | null;
  url: string;
  expiresAt: Date;
}

/** The SuprahPay invoice email, in the dealership's name. */
export function invoiceEmail(input: InvoiceMessageInput): { subject: string; text: string; html: string } {
  const dealer = oneLine(input.dealershipName, 120) || 'Your dealership';
  const firstName = oneLine(input.customerName, 120).split(' ')[0] || 'there';
  const total = money(input.amount);
  const what = oneLine(input.description, 300);
  const number = oneLine(input.invoiceNumber, 60);
  const due = input.dueDate && Number.isFinite(new Date(input.dueDate).getTime()) ? dueDayOf(input.dueDate) : '';
  const until = dayOf(input.expiresAt);

  const subject = `SuprahPay invoice from ${dealer}: ${total}`;
  const details: Array<[string, string]> = [
    ['Amount', total],
    ...(what ? [['For', what] as [string, string]] : []),
    ...(number ? [['Invoice', number] as [string, string]] : []),
    ...(due ? [['Due', due] as [string, string]] : []),
  ];
  const howTo = `This link is just for you and works until ${until}. You don't need a Suprah account to pay. You pay by card on Stripe's secure page: your card details go straight to Stripe, and Suprah never stores them.`;
  const careful = `If you weren't expecting this invoice, contact ${dealer} before you pay.`;
  const footer = `Sent by ${dealer} through SuprahPay, Suprah AI's payment service.`;

  const text = [
    `Hi ${firstName},`,
    '',
    `${dealer} sent you an invoice.`,
    '',
    ...details.map(([label, value]) => `${label}: ${value}`),
    '',
    `Pay it here: ${input.url}`,
    '',
    howTo,
    careful,
    '',
    footer,
  ].join('\n');

  const rows = details
    .map(([label, value]) => `
          <tr>
            <td style="padding:6px 0;color:#6b7280;font-size:14px;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</td>
            <td style="padding:6px 0 6px 16px;color:#111827;font-size:14px;font-weight:bold;text-align:right;word-break:break-word;">${escapeHtml(value)}</td>
          </tr>`)
    .join('');
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:560px;margin:24px auto;background:#ffffff;border-radius:12px;overflow:hidden;">
    <div style="background:#16A34A;color:#ffffff;padding:24px;text-align:center;">
      <p style="margin:0;font-size:13px;letter-spacing:0.5px;opacity:0.95;">SuprahPay</p>
      <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;word-break:break-word;">Invoice from ${escapeHtml(dealer)}</h1>
    </div>
    <div style="padding:24px;font-size:15px;line-height:1.6;">
      <p style="margin:0 0 12px;">Hi <strong>${escapeHtml(firstName)}</strong>,</p>
      <p style="margin:0 0 16px;">${escapeHtml(dealer)} sent you an invoice.</p>
      <table role="presentation" style="width:100%;border-collapse:collapse;border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb;">${rows}
      </table>
      <p style="margin:24px 0;text-align:center;">
        <a href="${escapeHtml(input.url)}" style="display:inline-block;background:#16A34A;color:#ffffff;text-decoration:none;font-weight:bold;font-size:16px;padding:14px 28px;border-radius:8px;">Pay ${escapeHtml(total)}</a>
      </p>
      <p style="margin:0 0 12px;font-size:13px;color:#4b5563;">${escapeHtml(howTo)}</p>
      <p style="margin:0;font-size:13px;color:#4b5563;">${escapeHtml(careful)}</p>
    </div>
    <div style="text-align:center;color:#6b7280;font-size:12px;padding:16px 24px;background:#f9fafb;border-top:1px solid #e5e7eb;">
      ${escapeHtml(footer)}
    </div>
  </div>
</body>
</html>`;
  return { subject, text, html };
}

/** The SuprahPay invoice text: short, the dealership's name first, and how to stop texts. */
export function invoiceText(input: Pick<InvoiceMessageInput, 'dealershipName' | 'amount' | 'url' | 'expiresAt'>): string {
  const dealer = oneLine(input.dealershipName, 60) || 'Your dealership';
  return `${dealer}: you have a SuprahPay invoice for ${money(input.amount)}. Pay it securely here: ${input.url} (works until ${dayOf(input.expiresAt)}). Reply STOP to opt out.`;
}
