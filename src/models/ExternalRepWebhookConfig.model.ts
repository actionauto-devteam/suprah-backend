import mongoose, { Document, Schema } from 'mongoose';

export const EXTERNAL_REP_WEBHOOK_EVENTS = ['new_lead', 'customer_reply', 'handoff', 'test'] as const;
export type ExternalRepWebhookEvent = (typeof EXTERNAL_REP_WEBHOOK_EVENTS)[number];

/** Per-org outbound webhook for the external AI sales rep. Secret is ciphertext only. */
export interface IExternalRepWebhookConfig extends Document {
  organizationId: mongoose.Types.ObjectId;
  enabled: boolean;
  url: string;
  secretCiphertext: string;
  events: ExternalRepWebhookEvent[];
  updatedById?: mongoose.Types.ObjectId | null;
  updatedByName: string;
  createdAt: Date;
  updatedAt: Date;
}

const ExternalRepWebhookConfigSchema = new Schema<IExternalRepWebhookConfig>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true, index: true },
    enabled: { type: Boolean, default: false },
    url: { type: String, default: '', trim: true },
    secretCiphertext: { type: String, default: '' },
    events: {
      type: [String],
      enum: EXTERNAL_REP_WEBHOOK_EVENTS,
      default: ['new_lead', 'customer_reply', 'handoff'],
    },
    updatedById: { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
    updatedByName: { type: String, default: '' },
  },
  { timestamps: true },
);

const ExternalRepWebhookConfig = mongoose.model<IExternalRepWebhookConfig>(
  'ExternalRepWebhookConfig',
  ExternalRepWebhookConfigSchema,
);

export default ExternalRepWebhookConfig;
