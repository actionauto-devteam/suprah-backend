import mongoose, { Document, Schema } from 'mongoose';

export const CUSTOMER_ACTIVITY_TYPES = [
  'login',
  'account_created',
  'invite_used',
  'garage_transfer',
  'vehicle_saved',
  'app_open',
  'garage_view',
  'shop_view',
  'wishlist_view',
  'vehicle_view',
  'membership_view',
  'referral_share',
  'shipments_view',
] as const;
export type CustomerActivityType = (typeof CUSTOMER_ACTIVITY_TYPES)[number];

export const CLIENT_ACTIVITY_TYPES = [
  'app_open',
  'garage_view',
  'shop_view',
  'wishlist_view',
  'vehicle_view',
  'membership_view',
  'referral_share',
  'shipments_view',
] as const;

/** Lasting first-party customer activity. No third-party analytics SDK writes here. */
export interface ICustomerActivityEvent extends Document {
  organizationId: string;
  userId?: mongoose.Types.ObjectId | null;
  customerId?: mongoose.Types.ObjectId | null;
  type: CustomerActivityType;
  source: 'server' | 'client';
  occurredAt: Date;
  vehicleId?: mongoose.Types.ObjectId | null;
  deidentifiedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CustomerActivityEventSchema = new Schema<ICustomerActivityEvent>(
  {
    organizationId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
    type: { type: String, enum: CUSTOMER_ACTIVITY_TYPES, required: true },
    source: { type: String, enum: ['server', 'client'], required: true },
    occurredAt: { type: Date, required: true, default: Date.now },
    vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', default: null },
    deidentifiedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

CustomerActivityEventSchema.index({ organizationId: 1, occurredAt: -1 });
CustomerActivityEventSchema.index({ organizationId: 1, userId: 1, occurredAt: -1 });
CustomerActivityEventSchema.index({ organizationId: 1, customerId: 1, type: 1, occurredAt: -1 });
CustomerActivityEventSchema.index({ organizationId: 1, type: 1, occurredAt: -1 });

export default mongoose.model<ICustomerActivityEvent>('CustomerActivityEvent', CustomerActivityEventSchema);
