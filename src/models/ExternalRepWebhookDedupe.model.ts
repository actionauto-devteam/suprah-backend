import mongoose, { Document, Schema } from 'mongoose';

/** One outbound webhook per lead per inbound message id. */
export interface IExternalRepWebhookDedupe extends Document {
  organizationId: string;
  leadId: string;
  inboundMessageId: string;
  event: string;
  createdAt: Date;
}

const ExternalRepWebhookDedupeSchema = new Schema<IExternalRepWebhookDedupe>(
  {
    organizationId: { type: String, required: true },
    leadId: { type: String, required: true },
    inboundMessageId: { type: String, required: true },
    event: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

ExternalRepWebhookDedupeSchema.index(
  { organizationId: 1, leadId: 1, inboundMessageId: 1 },
  { unique: true },
);
ExternalRepWebhookDedupeSchema.index({ createdAt: 1 }, { expireAfterSeconds: 14 * 24 * 60 * 60 });

const ExternalRepWebhookDedupe = mongoose.model<IExternalRepWebhookDedupe>(
  'ExternalRepWebhookDedupe',
  ExternalRepWebhookDedupeSchema,
);

export default ExternalRepWebhookDedupe;
