import mongoose, { Document, Schema, Types } from 'mongoose';

export const SHOPPING_VALUATION_SCOPES = ['valuation:list', 'valuation:submit'] as const;
export type ShoppingValuationScope = (typeof SHOPPING_VALUATION_SCOPES)[number];

export interface IShoppingValuationApiKey extends Document {
  organizationId: Types.ObjectId;
  name: string;
  keyHash: string;
  keyPrefix: string;
  scopes: ShoppingValuationScope[];
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdById: Types.ObjectId | null;
  createdByName: string;
  createdAt: Date;
  updatedAt: Date;
}

const ShoppingValuationApiKeySchema = new Schema<IShoppingValuationApiKey>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, default: 'Valuation assistant', trim: true, maxlength: 80 },
    keyHash: { type: String, required: true, unique: true, index: true },
    keyPrefix: { type: String, required: true },
    scopes: { type: [String], enum: SHOPPING_VALUATION_SCOPES, default: ['valuation:list', 'valuation:submit'] },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    createdById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    createdByName: { type: String, default: '' },
  },
  { timestamps: true, collection: 'shopping_valuation_api_keys' },
);

ShoppingValuationApiKeySchema.index({ organizationId: 1, revokedAt: 1, createdAt: -1 });

export const ShoppingValuationApiKey =
  (mongoose.models.ShoppingValuationApiKey as mongoose.Model<IShoppingValuationApiKey>) ||
  mongoose.model<IShoppingValuationApiKey>('ShoppingValuationApiKey', ShoppingValuationApiKeySchema);
