import mongoose, { Document, Schema } from 'mongoose';

export const ONBOARDING_STATUSES = [
  'invite_issued',
  'invite_used',
  'account_created',
  'garage_transferred',
] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

/**
 * Lasting onboarding history for one invite or account.
 * Invite short codes, passwords, and other secrets are never stored here.
 */
export interface ICustomerOnboarding extends Document {
  organizationId: string;
  inviteTokenId?: mongoose.Types.ObjectId | null;
  inviteIssuedAt?: Date | null;
  inviteUsedAt?: Date | null;
  inviteMultiUse?: boolean;
  userId?: mongoose.Types.ObjectId | null;
  accountCreatedAt?: Date | null;
  accountCreatedVia?: 'invite' | 'bulk' | 'referral' | 'other' | null;
  garageTransferId?: mongoose.Types.ObjectId | null;
  garageTransferredAt?: Date | null;
  customerId?: mongoose.Types.ObjectId | null;
  leadId?: mongoose.Types.ObjectId | null;
  purchaseId?: mongoose.Types.ObjectId | null;
  vin?: string;
  status: OnboardingStatus;
  accountDeidentifiedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CustomerOnboardingSchema = new Schema<ICustomerOnboarding>(
  {
    organizationId: { type: String, required: true, index: true },
    inviteTokenId: { type: Schema.Types.ObjectId, ref: 'CustomerInviteToken', default: null },
    inviteIssuedAt: { type: Date, default: null },
    inviteUsedAt: { type: Date, default: null },
    inviteMultiUse: { type: Boolean, default: false },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    accountCreatedAt: { type: Date, default: null },
    accountCreatedVia: { type: String, enum: ['invite', 'bulk', 'referral', 'other', null], default: null },
    garageTransferId: { type: Schema.Types.ObjectId, ref: 'GarageTransfer', default: null },
    garageTransferredAt: { type: Date, default: null },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    purchaseId: { type: Schema.Types.ObjectId, ref: 'CustomerPurchase', default: null },
    vin: { type: String, default: '' },
    status: { type: String, enum: ONBOARDING_STATUSES, required: true },
    accountDeidentifiedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

CustomerOnboardingSchema.index(
  { organizationId: 1, inviteTokenId: 1 },
  { unique: true, partialFilterExpression: { inviteTokenId: { $type: 'objectId' } }, name: 'ltv_onboarding_invite' },
);
CustomerOnboardingSchema.index(
  { organizationId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { userId: { $type: 'objectId' } }, name: 'ltv_onboarding_user' },
);
CustomerOnboardingSchema.index({ organizationId: 1, inviteIssuedAt: -1 });
CustomerOnboardingSchema.index({ organizationId: 1, accountCreatedAt: -1 });

export default mongoose.model<ICustomerOnboarding>('CustomerOnboarding', CustomerOnboardingSchema);
