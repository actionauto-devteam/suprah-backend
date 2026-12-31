import mongoose, { Document, Schema } from 'mongoose';

/**
 * Per-dealership launch loyalty rules. Every dealer-funded switch stays off
 * and every amount stays unset until an admin configures it. No default
 * dollar amounts are stored here.
 */
export interface ILoyaltyLaunchSettings extends Document {
  organizationId: mongoose.Types.ObjectId;
  memberPricingEnabled: boolean;
  memberPricingCapPerCustomer?: number | null;
  memberPricingMaxShareOfMargin?: number | null;
  automaticCashReferralPayouts: boolean;
  cashWithdrawalsEnabled: boolean;
  referralRewardEnabled: boolean;
  referralRewardAmount?: number | null;
  referralRewardCapPerCustomer?: number | null;
  referralRewardMaxShareOfMargin?: number | null;
  counterOfferText: string;
  counterOfferTerms: string;
  updatedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const LoyaltyLaunchSettingsSchema = new Schema<ILoyaltyLaunchSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true, index: true },
    memberPricingEnabled: { type: Boolean, default: false },
    memberPricingCapPerCustomer: { type: Number, default: null },
    memberPricingMaxShareOfMargin: { type: Number, default: null },
    automaticCashReferralPayouts: { type: Boolean, default: false },
    cashWithdrawalsEnabled: { type: Boolean, default: false },
    referralRewardEnabled: { type: Boolean, default: false },
    referralRewardAmount: { type: Number, default: null },
    referralRewardCapPerCustomer: { type: Number, default: null },
    referralRewardMaxShareOfMargin: { type: Number, default: null },
    counterOfferText: { type: String, default: '', trim: true, maxlength: 500 },
    counterOfferTerms: { type: String, default: '', trim: true, maxlength: 4000 },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);

export default mongoose.model<ILoyaltyLaunchSettings>('LoyaltyLaunchSettings', LoyaltyLaunchSettingsSchema);
