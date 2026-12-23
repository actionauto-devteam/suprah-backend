import mongoose, { Document, Schema } from 'mongoose';

export interface ILeaderboardSettings extends Document {
  organizationId: mongoose.Types.ObjectId;
  timezone: string;
  columns: { employees?: string[]; locations?: string[] };
  scoringWeights?: Record<string, unknown>;
  updatedBy?: { id?: string; kind?: string; name?: string };
  createdAt: Date;
  updatedAt: Date;
}

const LeaderboardSettingsSchema = new Schema<ILeaderboardSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    timezone: { type: String, default: 'America/Denver', trim: true, maxlength: 64 },
    columns: {
      employees: { type: [String], default: undefined },
      locations: { type: [String], default: undefined },
    },
    scoringWeights: { type: Schema.Types.Mixed, default: undefined },
    updatedBy: {
      id: { type: String },
      kind: { type: String, enum: ['crm', 'main'] },
      name: { type: String, trim: true, maxlength: 120 },
    },
  },
  { timestamps: true },
);

export default (mongoose.models.LeaderboardSettings as mongoose.Model<ILeaderboardSettings>) ||
  mongoose.model<ILeaderboardSettings>('LeaderboardSettings', LeaderboardSettingsSchema);
