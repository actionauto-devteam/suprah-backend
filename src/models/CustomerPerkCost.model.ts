import mongoose, { Document, Schema } from 'mongoose';

export const PERK_COST_SOURCES = ['referral_reward', 'discount_token', 'wallet_adjustment', 'admin_reward'] as const;
export type PerkCostSource = (typeof PERK_COST_SOURCES)[number];

/**
 * Cost of a reward or discount given to a customer.
 * Dollar rewards are subtracted from headline lifetime value. A discount
 * already reflected in the sale's profit is flagged and not subtracted again.
 */
export interface ICustomerPerkCost extends Document {
  organizationId: string;
  customerId?: mongoose.Types.ObjectId | null;
  userId?: mongoose.Types.ObjectId | null;
  source: PerkCostSource;
  sourceId: string;
  amount: number | null;
  amountMeaning: 'dollars' | 'percent_only' | 'unknown';
  discountPercent?: number | null;
  /** True when the sale profit already includes this discount. */
  alreadyInSaleProfit?: boolean;
  occurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CustomerPerkCostSchema = new Schema<ICustomerPerkCost>(
  {
    organizationId: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    source: { type: String, enum: PERK_COST_SOURCES, required: true },
    sourceId: { type: String, required: true },
    amount: { type: Number, default: null },
    amountMeaning: { type: String, enum: ['dollars', 'percent_only', 'unknown'], required: true },
    discountPercent: { type: Number, default: null },
    alreadyInSaleProfit: { type: Boolean, default: false },
    occurredAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: true },
);

CustomerPerkCostSchema.index({ organizationId: 1, source: 1, sourceId: 1 }, { unique: true, name: 'ltv_perk_cost_source' });
CustomerPerkCostSchema.index({ organizationId: 1, customerId: 1, occurredAt: -1 });
CustomerPerkCostSchema.index({ organizationId: 1, userId: 1, occurredAt: -1 });

export default mongoose.model<ICustomerPerkCost>('CustomerPerkCost', CustomerPerkCostSchema);
