import mongoose, { Document, Schema } from 'mongoose';

export const APP_LINK_METHODS = ['email', 'phone', 'email_and_phone', 'garage_transfer', 'manual'] as const;
export const APP_LINK_CONFIDENCE = ['high', 'medium', 'low'] as const;

/**
 * Analytics-only join between an app login and a CRM customer.
 * This record must never grant access to CRM, garage, or account data.
 */
export interface ICustomerAppLink extends Document {
  organizationId: string;
  userId?: mongoose.Types.ObjectId | null;
  customerId: mongoose.Types.ObjectId;
  method: (typeof APP_LINK_METHODS)[number];
  confidence: (typeof APP_LINK_CONFIDENCE)[number];
  analyticsOnly: true;
  linkedAt: Date;
  deidentifiedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CustomerAppLinkSchema = new Schema<ICustomerAppLink>(
  {
    organizationId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
    method: { type: String, enum: APP_LINK_METHODS, required: true },
    confidence: { type: String, enum: APP_LINK_CONFIDENCE, required: true },
    analyticsOnly: { type: Boolean, default: true, immutable: true },
    linkedAt: { type: Date, default: Date.now },
    deidentifiedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

CustomerAppLinkSchema.index(
  { organizationId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { userId: { $type: 'objectId' } }, name: 'ltv_app_link_user' },
);
CustomerAppLinkSchema.index({ organizationId: 1, customerId: 1 });

export default mongoose.model<ICustomerAppLink>('CustomerAppLink', CustomerAppLinkSchema);
