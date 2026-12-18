import mongoose, { Document, Model, Schema } from 'mongoose';

export interface IRepoUpdateChanges {
  added: string[];
  modified: string[];
  removed: string[];
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface IRepoUpdate extends Document {
  repoKey: string;
  repoFullName: string;
  repoName: string;
  displayName: string;
  category: string;
  branch: string;
  commitId: string;
  shortCommitId: string;
  commitMessage: string;
  commitTitle: string;
  authorName: string;
  authorUsername: string;
  authorEmail: string;
  authorAvatarUrl: string;
  pusherName: string;
  timestamp: Date;
  commitUrl: string;
  compareUrl: string;
  changes: IRepoUpdateChanges;
  source: 'webhook' | 'poll';
  createdAt: Date;
  updatedAt: Date;
}

const ChangesSchema = new Schema<IRepoUpdateChanges>(
  {
    added: { type: [String], default: [] },
    modified: { type: [String], default: [] },
    removed: { type: [String], default: [] },
    filesChanged: { type: Number, default: 0 },
    additions: { type: Number, default: 0 },
    deletions: { type: Number, default: 0 },
  },
  { _id: false },
);

const RepoUpdateSchema = new Schema<IRepoUpdate>(
  {
    repoKey: { type: String, required: true, trim: true, index: true },
    repoFullName: { type: String, required: true, trim: true },
    repoName: { type: String, required: true, trim: true },
    displayName: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true, lowercase: true },
    branch: { type: String, required: true, trim: true },
    commitId: { type: String, required: true, trim: true, lowercase: true },
    shortCommitId: { type: String, required: true, trim: true, lowercase: true },
    commitMessage: { type: String, default: '' },
    commitTitle: { type: String, default: '' },
    authorName: { type: String, default: '' },
    authorUsername: { type: String, default: '' },
    authorEmail: { type: String, default: '' },
    authorAvatarUrl: { type: String, default: '' },
    pusherName: { type: String, default: '' },
    timestamp: { type: Date, required: true },
    commitUrl: { type: String, default: '' },
    compareUrl: { type: String, default: '' },
    changes: { type: ChangesSchema, default: () => ({}) },
    source: { type: String, enum: ['webhook', 'poll'], required: true },
  },
  { timestamps: true },
);

RepoUpdateSchema.index({ timestamp: -1, _id: -1 });
RepoUpdateSchema.index({ repoFullName: 1, commitId: 1 }, { unique: true });
RepoUpdateSchema.index({ category: 1, timestamp: -1 });
RepoUpdateSchema.index({ repoKey: 1, timestamp: -1 });
RepoUpdateSchema.index({ branch: 1, timestamp: -1 });

export const RepoUpdate: Model<IRepoUpdate> =
  (mongoose.models.RepoUpdate as Model<IRepoUpdate>) ||
  mongoose.model<IRepoUpdate>('RepoUpdate', RepoUpdateSchema);

export default RepoUpdate;
