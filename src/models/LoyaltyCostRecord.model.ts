import mongoose, { Document, Schema } from 'mongoose';

/**
 * Dollar cost of a dealer-funded reward. Field names are chosen so PR #103
 * lifetime-value tracking can join on organizationId + customerUserId +
 * sourceType/sourceId and subtract `amount` unless `alreadyInSaleProfit`.
 */
export type LoyaltyCostKind =
  | 'member_pricing'
  | 'dealer_perk'
  | 'referral_reward'
  | 'legacy_referral_cash';

export interface ILoyaltyCostRecord extends Document {
  organizationId: mongoose.Types.ObjectId;
  customerUserId: mongoose.Types.ObjectId;
  customerId?: string | null;
  kind: LoyaltyCostKind;
  funding: 'dealer' | 'partner';
  amount: number;
  currency: 'usd';
  alreadyInSaleProfit: boolean;
  sourceType: string;
  sourceId: string;
  paymentId?: mongoose.Types.ObjectId | null;
  referralId?: mongoose.Types.ObjectId | null;
  perkId?: mongoose.Types.ObjectId | null;
  saleMargin?: number | null;
  notes: string;
  occurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const LoyaltyCostRecordSchema = new Schema<ILoyaltyCostRecord>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    customerUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    customerId: { type: String, default: null },
    kind: {
      type: String,
      enum: ['member_pricing', 'dealer_perk', 'referral_reward', 'legacy_referral_cash'],
      required: true,
    },
    funding: { type: String, enum: ['dealer', 'partner'], required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, enum: ['usd'], default: 'usd' },
    alreadyInSaleProfit: { type: Boolean, default: false },
    sourceType: { type: String, required: true },
    sourceId: { type: String, required: true },
    paymentId: { type: Schema.Types.ObjectId, ref: 'Payment', default: null },
    referralId: { type: Schema.Types.ObjectId, ref: 'Referral', default: null },
    perkId: { type: Schema.Types.ObjectId, ref: 'LoyaltyPerk', default: null },
    saleMargin: { type: Number, default: null },
    notes: { type: String, default: '' },
    occurredAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

LoyaltyCostRecordSchema.index({ organizationId: 1, customerUserId: 1, occurredAt: -1 });
LoyaltyCostRecordSchema.index({ organizationId: 1, sourceType: 1, sourceId: 1 }, { unique: true });

export default mongoose.model<ILoyaltyCostRecord>('LoyaltyCostRecord', LoyaltyCostRecordSchema);
