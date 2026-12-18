import mongoose, { Document, Model, Schema } from 'mongoose';

export interface ITrackedRepository extends Document {
  key: string;
  fullName: string;
  displayName: string;
  category: string;
  defaultBranch: string;
  repoUrl: string;
  enabled: boolean;
  lastSyncedAt?: Date | null;
  lastEtag?: string | null;
  lastEventsEtag?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const TrackedRepositorySchema = new Schema<ITrackedRepository>(
  {
    key: { type: String, required: true, unique: true, trim: true, lowercase: true },
    fullName: { type: String, required: true, unique: true, trim: true },
    displayName: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true, lowercase: true, index: true },
    defaultBranch: { type: String, required: true, trim: true, default: 'main' },
    repoUrl: { type: String, required: true, trim: true },
    enabled: { type: Boolean, default: true, index: true },
    lastSyncedAt: { type: Date, default: null },
    lastEtag: { type: String, default: null },
    lastEventsEtag: { type: String, default: null },
  },
  { timestamps: true },
);

export const TrackedRepository: Model<ITrackedRepository> =
  (mongoose.models.TrackedRepository as Model<ITrackedRepository>) ||
  mongoose.model<ITrackedRepository>('TrackedRepository', TrackedRepositorySchema);

export default TrackedRepository;
