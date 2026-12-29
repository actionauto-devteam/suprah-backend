import mongoose, { Document, Schema } from 'mongoose';

export interface IUserBlock extends Document {
  organizationId: string;
  blockerActorId: string;
  blockerUserId?: string | null;
  blockerCrmUserId?: string | null;
  blockedActorId: string;
  blockedUserId?: string | null;
  blockedCrmUserId?: string | null;
  blockedLabel?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const UserBlockSchema = new Schema<IUserBlock>(
  {
    organizationId: { type: String, required: true, index: true },
    blockerActorId: { type: String, required: true },
    blockerUserId: { type: String, default: null },
    blockerCrmUserId: { type: String, default: null },
    blockedActorId: { type: String, required: true },
    blockedUserId: { type: String, default: null },
    blockedCrmUserId: { type: String, default: null },
    blockedLabel: { type: String, default: null },
  },
  { timestamps: true },
);

UserBlockSchema.index(
  { organizationId: 1, blockerActorId: 1, blockedActorId: 1 },
  { unique: true },
);
UserBlockSchema.index({ organizationId: 1, blockerUserId: 1 });
UserBlockSchema.index({ organizationId: 1, blockerCrmUserId: 1 });
UserBlockSchema.index({ organizationId: 1, blockedUserId: 1 });
UserBlockSchema.index({ organizationId: 1, blockedCrmUserId: 1 });

const UserBlock = mongoose.model<IUserBlock>('UserBlock', UserBlockSchema);

export default UserBlock;
