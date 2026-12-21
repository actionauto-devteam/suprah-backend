import mongoose, { Document, Schema } from 'mongoose';

export interface IPaymentLineItem {
  label: string;
  kind: 'product' | 'fee' | 'charge' | 'discount';
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface IPayment extends Document {
  organizationId: string;
  orgId?: mongoose.Types.ObjectId;
  /** The customer's email, or their phone number when the invoice has no email. */
  customerId: string;

  customerName: string;
  /** Missing on an invoice sent by text to a customer without an email (2026-12-16). */
  customerEmail?: string;
  customerPhone?: string;

  amount: number;
  subtotal?: number;
  taxRate?: number;
  taxAmount?: number;
  lineItems?: IPaymentLineItem[];

  currency: string;
  description: string;
  status: 'pending' | 'processing' | 'succeeded' | 'failed' | 'refunded' | 'cancelled';

  source?: 'manual' | 'aftermarket';
  aftermarketProductId?: mongoose.Types.ObjectId;
  inquiryId?: mongoose.Types.ObjectId;

  stripePaymentIntentId?: string;
  stripeCheckoutSessionId?: string;
  stripeCustomerId?: string;
  stripeChargeId?: string;
  paymentMethod?: string;
  receiptUrl?: string;

  quoteId?: mongoose.Types.ObjectId;
  shipmentId?: mongoose.Types.ObjectId;
  loadId?: mongoose.Types.ObjectId;
  /** The CRM lead a staff payment request was sent from (2026-12-08), so One Room shows it in that customer's chat. */
  leadId?: mongoose.Types.ObjectId;
  invoiceNumber?: string;

  failureReason?: string;
  notes?: string;
  /** Shown to the customer on their invoice; `notes` stay with the dealership (2026-11-20). */
  customerNote?: string;
  /** What the payment is for (2026-11-21): shipping, car_deposit, aftermarket, service, down_payment, vehicle (2026-11-26) or other. */
  purpose?: string;
  /** Suprah's fee rate (percent) when the invoice was created, for the dealership's payout. */
  suprahFeePercent?: number;
  /** Suprah's fixed fee (dollars) when the invoice was created (2026-12-11); missing on older invoices = $0. */
  suprahFeeFixed?: number;
  paidAt?: Date;
  dueDate?: Date;

  /** Total refunded so far. A partly refunded payment stays "succeeded";
   *  only a full refund marks it "refunded". */
  refundedAmount?: number;
  refundedAt?: Date;
  /** Stripe card payments that came in after this invoice was already paid
   *  (2026-11-25): Suprah's admins are told once so they can be refunded. */
  secondChargeIds?: string[];
  /**
   * Shipping Suprah bills for a load (2026-11-25): to the load's customer or
   * to the dealership. These are Suprah's money: organizationId is
   * SUPRAH_BILLING_ORG (so no dealership total or payout counts them) and
   * forOrganizationId is the dealership whose load it is.
   */
  billedTo?: 'customer' | 'dealership';
  forOrganizationId?: string;

  /** A card dispute (chargeback). Revenue counts the payment until the bank
   *  decides; a lost dispute is left out like a refund. */
  stripeDisputeId?: string;
  disputeStatus?: 'open' | 'won' | 'lost';
  disputedAmount?: number;
  disputeReason?: string;
  disputedAt?: Date;
  disputeClosedAt?: Date;

  /**
   * The invoice's private pay link (2026-12-09): only a fingerprint of the
   * link's secret is kept, and it's never sent back by a read. Sending the
   * invoice again replaces it, so the older link stops working.
   */
  payLinkHash?: string;
  /** When the invoice was last sent to the customer with a pay link. */
  payLinkSentAt?: Date;
  /** When that link stops working. */
  payLinkExpiresAt?: Date;
  /**
   * Where the customer last asked for their receipt on the pay page, after
   * paying (2026-12-16). Typed by whoever has the link, so it's only for
   * Stripe's receipts: it never replaces customerEmail, which decides whose
   * Suprah account shows the invoice.
   */
  receiptEmail?: string;
  receiptEmailAt?: Date;
  /** How many times a receipt was asked for that way (limited per invoice). */
  receiptEmailCount?: number;

  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const InvoiceCounterSchema = new Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});
const InvoiceCounter = mongoose.models.InvoiceCounter || mongoose.model('InvoiceCounter', InvoiceCounterSchema);

const LineItemSchema = new Schema<IPaymentLineItem>(
  {
    label: { type: String, required: true, trim: true },
    kind: {
      type: String,
      enum: ['product', 'fee', 'charge', 'discount'],
      default: 'product',
    },
    quantity: { type: Number, required: true, min: 0, default: 1 },
    unitPrice: { type: Number, required: true },
    lineTotal: { type: Number, required: true },
  },
  { _id: false }
);

const PaymentSchema: Schema<IPayment> = new Schema(
  {
    organizationId: { type: String, required: true },
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    customerId: { type: String, required: true, index: true },
    customerName: { type: String, required: true, trim: true },
    customerEmail: {
      type: String,
      // An email, or a phone number the invoice can be texted to (2026-12-16).
      required: [function (this: { customerPhone?: string }) { return !this.customerPhone; }, "An invoice needs the customer's email or phone number."],
      trim: true,
      lowercase: true,
    },
    customerPhone: { type: String, trim: true },

    amount: { type: Number, required: true, min: 0 },
    subtotal: { type: Number, min: 0 },
    taxRate: { type: Number, min: 0, default: 0 },
    taxAmount: { type: Number, min: 0, default: 0 },
    lineItems: { type: [LineItemSchema], default: undefined },

    currency: { type: String, default: 'usd', lowercase: true },
    description: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ['pending', 'processing', 'succeeded', 'failed', 'refunded', 'cancelled'],
      default: 'pending',
      index: true,
    },

    source: { type: String, enum: ['manual', 'aftermarket'], default: 'manual', index: true },
    aftermarketProductId: { type: Schema.Types.ObjectId, ref: 'AftermarketProduct', index: true },
    inquiryId: { type: Schema.Types.ObjectId, ref: 'AftermarketInquiry', index: true },

    stripePaymentIntentId: { type: String, trim: true, sparse: true, unique: true },
    stripeCheckoutSessionId: { type: String, trim: true, sparse: true, index: true },
    stripeCustomerId: { type: String, trim: true },
    stripeChargeId: { type: String, trim: true },
    paymentMethod: { type: String, trim: true },
    receiptUrl: { type: String, trim: true },

    quoteId: { type: Schema.Types.ObjectId, ref: 'Quote' },
    shipmentId: { type: Schema.Types.ObjectId, ref: 'Shipment' },
    loadId: { type: Schema.Types.ObjectId, ref: 'Load' },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead' },
    invoiceNumber: { type: String, trim: true, index: true },

    failureReason: { type: String, trim: true },
    notes: { type: String, trim: true },
    customerNote: { type: String, trim: true, maxlength: 1000 },
    purpose: { type: String, enum: ['shipping', 'car_deposit', 'aftermarket', 'service', 'down_payment', 'vehicle', 'other'] },
    suprahFeePercent: { type: Number, min: 0, max: 100 },
    suprahFeeFixed: { type: Number, min: 0, max: 100 },
    paidAt: { type: Date },
    dueDate: { type: Date },
    refundedAmount: { type: Number, min: 0 },
    refundedAt: { type: Date },
    secondChargeIds: { type: [String], default: undefined },
    billedTo: { type: String, enum: ['customer', 'dealership'] },
    forOrganizationId: { type: String, index: true, sparse: true },
    stripeDisputeId: { type: String, trim: true },
    disputeStatus: { type: String, enum: ['open', 'won', 'lost'] },
    disputedAmount: { type: Number, min: 0 },
    disputeReason: { type: String, trim: true },
    disputedAt: { type: Date },
    disputeClosedAt: { type: Date },
    payLinkHash: { type: String, select: false, index: { unique: true, sparse: true } },
    payLinkSentAt: { type: Date },
    payLinkExpiresAt: { type: Date },
    receiptEmail: { type: String, trim: true, lowercase: true, maxlength: 254 },
    receiptEmailAt: { type: Date },
    receiptEmailCount: { type: Number, min: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

PaymentSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
PaymentSchema.index({ customerEmail: 1, status: 1, createdAt: -1 });
// One Room reads each dealership's payments that changed in the last hour (2026-12-08).
PaymentSchema.index({ organizationId: 1, updatedAt: -1 });
PaymentSchema.index({
  customerName: 'text',
  customerEmail: 'text',
  invoiceNumber: 'text',
  description: 'text',
});

PaymentSchema.pre('save', async function (next) {
  if (this.invoiceNumber) return next();

  const date = new Date();
  const yearMonth = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}`;
  const counterId = `${this.organizationId}:${yearMonth}`;

  const counter = await InvoiceCounter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );

  this.invoiceNumber = `INV-${yearMonth}-${String(counter.seq).padStart(4, '0')}`;
  next();
});

PaymentSchema.set('toJSON', { virtuals: true });
PaymentSchema.set('toObject', { virtuals: true });

const Payment = mongoose.model<IPayment>('Payment', PaymentSchema);
export default Payment;