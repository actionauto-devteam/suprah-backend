import mongoose, { Document, Schema } from 'mongoose';

export interface EmployerWorkLocation {
  id: string;
  name: string;
  streetAddress: string;
  city?: string;
  state?: string;
  zip?: string;
}

export interface IEmployerOnboardingSettings extends Document {
  organizationId: mongoose.Types.ObjectId;
  ein?: string;
  legalBusinessName?: string;
  locations: EmployerWorkLocation[];
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const LocationSchema = new Schema<EmployerWorkLocation>(
  {
    id: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    streetAddress: { type: String, required: true, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    zip: { type: String, trim: true },
  },
  { _id: false },
);

const EmployerOnboardingSettingsSchema = new Schema<IEmployerOnboardingSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    ein: { type: String, trim: true },
    legalBusinessName: { type: String, trim: true },
    locations: { type: [LocationSchema], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
  },
  { timestamps: true },
);

const EmployerOnboardingSettings = (mongoose.models.EmployerOnboardingSettings
  || mongoose.model<IEmployerOnboardingSettings>('EmployerOnboardingSettings', EmployerOnboardingSettingsSchema)) as mongoose.Model<IEmployerOnboardingSettings>;

export default EmployerOnboardingSettings;
