import mongoose, { Document, Schema } from 'mongoose';

export interface OnboardingChecklistTemplateItem {
  id: string;
  label: string;
  title: string;
  description?: string;
  owner?: string | null;
  system?: string;
  provenance?: 'found' | 'inferred';
  needsReview?: boolean;
  review?: string;
  condition?: string;
  sectionId?: string;
  placeholder: boolean;
}

export interface IOnboardingChecklistTemplate extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealershipId?: mongoose.Types.ObjectId;
  department: string;
  title: string;
  description?: string;
  items: OnboardingChecklistTemplateItem[];
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ItemSchema = new Schema<OnboardingChecklistTemplateItem>(
  {
    id: { type: String, required: true },
    label: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String },
    owner: { type: String, default: null },
    system: { type: String },
    provenance: { type: String, enum: ['found', 'inferred'] },
    needsReview: { type: Boolean, default: false },
    review: { type: String },
    condition: { type: String },
    sectionId: { type: String },
    placeholder: { type: Boolean, default: false },
  },
  { _id: false },
);

const OnboardingChecklistTemplateSchema = new Schema<IOnboardingChecklistTemplate>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    department: { type: String, required: true, trim: true, default: 'general' },
    title: { type: String, required: true, trim: true },
    description: { type: String },
    items: { type: [ItemSchema], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
  },
  { timestamps: true },
);

OnboardingChecklistTemplateSchema.index({ organizationId: 1, department: 1 }, { unique: true });

const OnboardingChecklistTemplate = (mongoose.models.OnboardingChecklistTemplate
  || mongoose.model<IOnboardingChecklistTemplate>('OnboardingChecklistTemplate', OnboardingChecklistTemplateSchema)) as mongoose.Model<IOnboardingChecklistTemplate>;

export default OnboardingChecklistTemplate;
