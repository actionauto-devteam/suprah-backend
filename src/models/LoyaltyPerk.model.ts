import mongoose, { Document, Schema } from 'mongoose';

export type LoyaltyPerkFunding = 'partner' | 'dealer';

export interface ILoyaltyPerk extends Document {
  organizationId: mongoose.Types.ObjectId;
  name: string;
  description: string;
  terms: string;
  funding: LoyaltyPerkFunding;
  partnerName: string;
  /** Admin-entered dealer cost per redemption. Required before a dealer-funded perk can be activated. */
  costAmount?: number | null;
  capPerCustomer?: number | null;
  maxShareOfMargin?: number | null;
  active: boolean;
  counterVisible: boolean;
  createdBy?: mongoose.Types.ObjectId | null;
  updatedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const LoyaltyPerkSchema = new Schema<ILoyaltyPerk>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    terms: { type: String, default: '', trim: true, maxlength: 4000 },
    funding: { type: String, enum: ['partner', 'dealer'], required: true },
    partnerName: { type: String, default: '', trim: true, maxlength: 120 },
    costAmount: { type: Number, default: null },
    capPerCustomer: { type: Number, default: null },
    maxShareOfMargin: { type: Number, default: null },
    active: { type: Boolean, default: false },
    counterVisible: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    updatedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true },
);

LoyaltyPerkSchema.index({ organizationId: 1, active: 1 });

export default mongoose.model<ILoyaltyPerk>('LoyaltyPerk', LoyaltyPerkSchema);
