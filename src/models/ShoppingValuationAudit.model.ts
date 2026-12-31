import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IShoppingValuationAudit extends Document {
  organizationId: Types.ObjectId;
  action: string;
  actorType: 'staff' | 'customer' | 'assistant' | 'system';
  actorId: string | null;
  lookupId: string | null;
  details: Record<string, unknown>;
  createdAt: Date;
}

const ShoppingValuationAuditSchema = new Schema<IShoppingValuationAudit>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    action: { type: String, required: true },
    actorType: { type: String, enum: ['staff', 'customer', 'assistant', 'system'], required: true },
    actorId: { type: String, default: null },
    lookupId: { type: String, default: null },
    details: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'shopping_valuation_audits' },
);

ShoppingValuationAuditSchema.index({ organizationId: 1, createdAt: -1 });

export const ShoppingValuationAudit =
  (mongoose.models.ShoppingValuationAudit as mongoose.Model<IShoppingValuationAudit>) ||
  mongoose.model<IShoppingValuationAudit>('ShoppingValuationAudit', ShoppingValuationAuditSchema);
