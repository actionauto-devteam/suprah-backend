import mongoose, { Document, Schema } from 'mongoose';

export const SALE_AUTHORITIES = ['funded', 'signed', 'lead_sold'] as const;
export type SaleAuthority = (typeof SALE_AUTHORITIES)[number];

export interface ILifetimeValueSettings extends Document {
  organizationId: string;
  /** Off until the dealership updates privacy disclosures and turns tracking on. */
  trackingEnabled: boolean;
  /**
   * Which sale record is treated as a completed deal.
   * Default `funded`: Deal Desk funded or DealersCloud Contracted/Funded.
   * `signed` also counts Deal Desk signed. `lead_sold` also counts a lead marked Sold.
   */
  saleAuthority: SaleAuthority;
  /** How long customer activity events are kept. Sale records are dealership business records and are not deleted by this clock. */
  activityRetentionDays: number;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const LifetimeValueSettingsSchema = new Schema<ILifetimeValueSettings>(
  {
    organizationId: { type: String, required: true, unique: true },
    trackingEnabled: { type: Boolean, default: false },
    saleAuthority: { type: String, enum: SALE_AUTHORITIES, default: 'funded' },
    activityRetentionDays: { type: Number, default: 2555, min: 30, max: 3650 },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true },
);

export default mongoose.model<ILifetimeValueSettings>('LifetimeValueSettings', LifetimeValueSettingsSchema);
