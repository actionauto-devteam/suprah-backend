import mongoose, { Schema, Document } from 'mongoose';

/**
 * One person's own settings for one message template: whether they pinned it
 * above the lead message box, and how often they used it. Kept apart from the
 * template so a team template can be pinned by some people and not others.
 */
export interface ICannedReplyPreference extends Document {
  organizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  replyId: mongoose.Types.ObjectId;
  pinned: boolean;
  pinnedAt?: Date | null;
  useCount: number;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CannedReplyPreferenceSchema: Schema<ICannedReplyPreference> = new Schema<ICannedReplyPreference>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    replyId: { type: Schema.Types.ObjectId, ref: 'CannedReply', required: true },
    pinned: { type: Boolean, default: false },
    pinnedAt: { type: Date, default: null },
    useCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

CannedReplyPreferenceSchema.index({ userId: 1, replyId: 1 }, { unique: true });
CannedReplyPreferenceSchema.index({ organizationId: 1, userId: 1, pinned: 1 });
CannedReplyPreferenceSchema.index({ replyId: 1 });

export default mongoose.model<ICannedReplyPreference>('CannedReplyPreference', CannedReplyPreferenceSchema);
