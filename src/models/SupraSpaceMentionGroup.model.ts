import mongoose, { Document, Schema } from 'mongoose';

export interface ISupraSpaceMentionGroup extends Document {
  organizationId: mongoose.Types.ObjectId;
  name: string;
  handle: string;
  members: mongoose.Types.ObjectId[];
  locationId?: mongoose.Types.ObjectId | null;
  createdBy: mongoose.Types.ObjectId;
  updatedBy: mongoose.Types.ObjectId;
  isActive: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const SupraSpaceMentionGroupSchema = new Schema<ISupraSpaceMentionGroup>(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    handle: { type: String, required: true, trim: true, lowercase: true, maxlength: 40 },
    members: [{ type: Schema.Types.ObjectId, ref: 'CrmUser', required: true }],
    locationId: { type: Schema.Types.ObjectId, ref: 'CrmLocation', default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true },
    isActive: { type: Boolean, default: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

SupraSpaceMentionGroupSchema.index(
  { organizationId: 1, handle: 1 },
  { unique: true, partialFilterExpression: { isActive: true }, name: 'supraspace_mention_group_org_handle' },
);
SupraSpaceMentionGroupSchema.index({ organizationId: 1, isActive: 1, name: 1 });
SupraSpaceMentionGroupSchema.index({ organizationId: 1, members: 1, isActive: 1 });

const SupraSpaceMentionGroup = mongoose.model<ISupraSpaceMentionGroup>(
  'SupraSpaceMentionGroup',
  SupraSpaceMentionGroupSchema,
);

export default SupraSpaceMentionGroup;
