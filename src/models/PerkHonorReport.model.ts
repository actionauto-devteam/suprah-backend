import mongoose, { Document, Schema } from 'mongoose';

export interface IPerkHonorReport extends Document {
  organizationId: mongoose.Types.ObjectId;
  customerUserId: mongoose.Types.ObjectId;
  perkId?: mongoose.Types.ObjectId | null;
  locationId?: mongoose.Types.ObjectId | null;
  locationName: string;
  details: string;
  status: 'open' | 'resolved';
  conversationId?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const PerkHonorReportSchema = new Schema<IPerkHonorReport>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    customerUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    perkId: { type: Schema.Types.ObjectId, ref: 'LoyaltyPerk', default: null },
    locationId: { type: Schema.Types.ObjectId, ref: 'ServiceLocation', default: null },
    locationName: { type: String, required: true, trim: true, maxlength: 200 },
    details: { type: String, default: '', trim: true, maxlength: 2000 },
    status: { type: String, enum: ['open', 'resolved'], default: 'open' },
    conversationId: { type: Schema.Types.ObjectId, ref: 'SupraSpaceConversation', default: null },
  },
  { timestamps: true },
);

PerkHonorReportSchema.index({ organizationId: 1, status: 1, createdAt: -1 });

export default mongoose.model<IPerkHonorReport>('PerkHonorReport', PerkHonorReportSchema);
