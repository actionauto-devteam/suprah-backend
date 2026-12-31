import mongoose, { Document, Schema, Types } from 'mongoose';

export const ASSISTANT_VALUATION_SOURCES = ['carketa', 'manheim'] as const;
export type AssistantValuationSource = (typeof ASSISTANT_VALUATION_SOURCES)[number];

export interface IShoppingEstimateSettings extends Document {
  organizationId: Types.ObjectId;
  enabled: boolean;
  standardTermMonths: number | null;
  assumedAprPercent: number | null;
  docFee: number | null;
  otherFees: number | null;
  taxRatePercent: number | null;
  taxTradeCredit: boolean | null;
  valuationMaxAgeDays: number | null;
  mileageConfirmationMaxAgeDays: number | null;
  mileageToleranceMiles: number | null;
  maxImplausibleJumpMiles: number | null;
  maxSwingPercent: number | null;
  assistantValuationSource: AssistantValuationSource | null;
  updatedBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const ShoppingEstimateSettingsSchema = new Schema<IShoppingEstimateSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    enabled: { type: Boolean, default: false },
    standardTermMonths: { type: Number, default: null },
    assumedAprPercent: { type: Number, default: null },
    docFee: { type: Number, default: null },
    otherFees: { type: Number, default: null },
    taxRatePercent: { type: Number, default: null },
    taxTradeCredit: { type: Boolean, default: null },
    valuationMaxAgeDays: { type: Number, default: null },
    mileageConfirmationMaxAgeDays: { type: Number, default: null },
    mileageToleranceMiles: { type: Number, default: null },
    maxImplausibleJumpMiles: { type: Number, default: null },
    maxSwingPercent: { type: Number, default: null },
    assistantValuationSource: {
      type: String,
      enum: [...ASSISTANT_VALUATION_SOURCES, null],
      default: null,
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true, collection: 'shopping_estimate_settings' },
);

export const ShoppingEstimateSettings =
  (mongoose.models.ShoppingEstimateSettings as mongoose.Model<IShoppingEstimateSettings>) ||
  mongoose.model<IShoppingEstimateSettings>('ShoppingEstimateSettings', ShoppingEstimateSettingsSchema);
