import mongoose, { Document, Schema } from 'mongoose';

export const DELAYED_REP_ALERT_STATUSES = ['pending', 'sent', 'skipped', 'failed'] as const;
export type DelayedRepAlertStatus = (typeof DELAYED_REP_ALERT_STATUSES)[number];

export interface IDelayedRepAlert extends Document {
  organizationId: string;
  leadId: string;
  kind: 'lead_message' | 'ai_handoff' | 'ai_note_mention';
  customerMessageAt: Date;
  dueAt: Date;
  status: DelayedRepAlertStatus;
  payload: {
    userIds?: string[];
    type: string;
    title: string;
    message: string;
    metadata?: Record<string, unknown>;
    notifyLeadPeople?: boolean;
    ownerIds?: string[];
    topicText?: string;
    tagText?: string;
  };
  lastError?: string;
  claimedAt?: Date | null;
  sentAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const DelayedRepAlertSchema = new Schema<IDelayedRepAlert>(
  {
    organizationId: { type: String, required: true, index: true },
    leadId: { type: String, required: true, index: true },
    kind: { type: String, enum: ['lead_message', 'ai_handoff', 'ai_note_mention'], required: true },
    customerMessageAt: { type: Date, required: true },
    dueAt: { type: Date, required: true, index: true },
    status: { type: String, enum: DELAYED_REP_ALERT_STATUSES, default: 'pending', index: true },
    payload: { type: Schema.Types.Mixed, required: true },
    lastError: { type: String, maxlength: 500 },
    claimedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true },
);

DelayedRepAlertSchema.index({ status: 1, dueAt: 1 });
DelayedRepAlertSchema.index({ organizationId: 1, leadId: 1, kind: 1, status: 1 });

export default mongoose.models.DelayedRepAlert
  || mongoose.model<IDelayedRepAlert>('DelayedRepAlert', DelayedRepAlertSchema);
