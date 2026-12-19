import mongoose, { Document, Schema } from 'mongoose';

/** Org-level SupraSpace agent webhook settings. The secret is ciphertext only. */
export interface ISupraSpaceAgentConfig extends Document {
  organizationId: mongoose.Types.ObjectId;
  webhookUrl: string;
  webhookSecretCiphertext: string;
  enabled: boolean;
  grokToggleUserIds: mongoose.Types.ObjectId[];
  updatedById?: mongoose.Types.ObjectId | null;
  updatedByName: string;
  createdAt: Date;
  updatedAt: Date;
}

const SupraSpaceAgentConfigSchema = new Schema<ISupraSpaceAgentConfig>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true, index: true },
    webhookUrl: { type: String, default: '', trim: true },
    webhookSecretCiphertext: { type: String, default: '' },
    enabled: { type: Boolean, default: false },
    grokToggleUserIds: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    updatedById: { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
    updatedByName: { type: String, default: '' },
  },
  { timestamps: true },
);

const SupraSpaceAgentConfig = mongoose.model<ISupraSpaceAgentConfig>(
  'SupraSpaceAgentConfig',
  SupraSpaceAgentConfigSchema,
);

export default SupraSpaceAgentConfig;
