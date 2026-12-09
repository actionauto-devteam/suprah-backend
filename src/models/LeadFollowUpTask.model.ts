import mongoose, { Document, Schema, Types } from 'mongoose';

export const FOLLOW_UP_STATUSES = ['open', 'done'] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];

export interface ILeadFollowUpTask extends Document {
  organizationId: Types.ObjectId;
  leadId: Types.ObjectId;
  ownerId: Types.ObjectId;
  ownerName: string;
  dueAt: Date;
  note: string;
  status: FollowUpStatus;
  notifiedAt?: Date | null;
  claimedAt?: Date | null;
  notifyAttempts?: number;
  doneAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const LeadFollowUpTaskSchema = new Schema<ILeadFollowUpTask>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    ownerId: { type: Schema.Types.ObjectId, required: true },
    ownerName: { type: String, default: '', maxlength: 200 },
    dueAt: { type: Date, required: true },
    note: { type: String, default: '', maxlength: 500, trim: true },
    status: { type: String, enum: FOLLOW_UP_STATUSES, default: 'open' },
    notifiedAt: { type: Date, default: null },
    claimedAt: { type: Date, default: null },
    notifyAttempts: { type: Number, default: 0 },
    doneAt: { type: Date, default: null },
  },
  { timestamps: true },
);

LeadFollowUpTaskSchema.index({ status: 1, notifiedAt: 1, dueAt: 1 });
LeadFollowUpTaskSchema.index({ organizationId: 1, ownerId: 1, status: 1, dueAt: 1 });
LeadFollowUpTaskSchema.index({ organizationId: 1, leadId: 1, status: 1 });

const LeadFollowUpTask = mongoose.model<ILeadFollowUpTask>('LeadFollowUpTask', LeadFollowUpTaskSchema);

export default LeadFollowUpTask;
