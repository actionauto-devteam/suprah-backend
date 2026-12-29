import mongoose, { Document, Schema } from 'mongoose';

export interface IMemberVerificationToken extends Document {
  organizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  revokedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const MemberVerificationTokenSchema = new Schema<IMemberVerificationToken>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, index: true },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

MemberVerificationTokenSchema.index({ userId: 1, revokedAt: 1, expiresAt: 1 });

export default mongoose.model<IMemberVerificationToken>('MemberVerificationToken', MemberVerificationTokenSchema);
