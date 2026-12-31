import mongoose, { Document, Schema } from 'mongoose';

export const EXTERNAL_REP_SCOPES = ['rep:messages', 'rep:calls'] as const;
export type ExternalRepScope = (typeof EXTERNAL_REP_SCOPES)[number];

/** Org-bound API key for the external sales rep. Only the hash is stored. */
export interface IExternalRepApiKey extends Document {
  organizationId: mongoose.Types.ObjectId;
  name: string;
  keyHash: string;
  keyPrefix: string;
  scopes: ExternalRepScope[];
  lastUsedAt?: Date | null;
  revokedAt?: Date | null;
  createdById?: mongoose.Types.ObjectId | null;
  createdByName: string;
  createdAt: Date;
  updatedAt: Date;
}

const ExternalRepApiKeySchema = new Schema<IExternalRepApiKey>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, default: 'External rep', trim: true, maxlength: 80 },
    keyHash: { type: String, required: true, unique: true, index: true },
    keyPrefix: { type: String, required: true },
    scopes: { type: [String], enum: EXTERNAL_REP_SCOPES, default: ['rep:messages'] },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    createdById: { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
    createdByName: { type: String, default: '' },
  },
  { timestamps: true },
);

ExternalRepApiKeySchema.index({ organizationId: 1, revokedAt: 1, createdAt: -1 });

const ExternalRepApiKey = mongoose.model<IExternalRepApiKey>('ExternalRepApiKey', ExternalRepApiKeySchema);

export default ExternalRepApiKey;
