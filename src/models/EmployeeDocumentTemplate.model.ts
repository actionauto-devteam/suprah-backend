import mongoose, { Document, Schema } from 'mongoose';
import {
  EmployeeDocumentField,
  PolicySection,
  TARGET_AUDIENCES,
  TEMPLATE_CATEGORIES,
  TargetAudience,
  TemplateCategory,
} from '../services/employeeDocs/types';

export interface IEmployeeDocumentTemplate extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealershipId?: mongoose.Types.ObjectId;
  ownerId?: mongoose.Types.ObjectId;
  defaultReviewerIds: mongoose.Types.ObjectId[];
  title: string;
  slug: string;
  description: string;
  category: TemplateCategory;
  targetAudience: TargetAudience;
  requiresCountersign: boolean;
  version: number;
  isActive: boolean;
  isBuiltIn: boolean;
  pageCount: number;
  storageKey: string;
  sha256: string;
  createdBy?: mongoose.Types.ObjectId;
  fields: EmployeeDocumentField[];
  policySections: PolicySection[];
  packetLayout?: {
    pageCount: number;
    pages: Array<{ page: number; width: number; height: number; kind: string; title: string }>;
    policyPages: number[];
    formPages: number[];
    acknowledgePages: number[];
  };
  createdAt: Date;
  updatedAt: Date;
}

const FieldSchema = new Schema<EmployeeDocumentField>(
  {
    name: { type: String, required: true },
    pdfName: { type: String, required: true },
    label: { type: String, required: true },
    type: { type: String, required: true },
    page: { type: Number, required: true },
    rect: {
      x: { type: Number, required: true },
      y: { type: Number, required: true },
      width: { type: Number, required: true },
      height: { type: Number, required: true },
    },
    options: [{ type: String }],
    required: { type: Boolean, default: false },
    sensitive: { type: Boolean, default: false },
    role: { type: String, enum: ['employee', 'manager'], default: 'employee' },
    section: { type: String },
    canonicalKey: { type: String },
    stepGroup: { type: String },
  },
  { _id: false },
);

const PolicySectionSchema = new Schema<PolicySection>(
  {
    id: { type: String, required: true },
    title: { type: String, required: true },
    pages: [{ type: Number }],
    summary: { type: String },
  },
  { _id: false },
);

const EmployeeDocumentTemplateSchema = new Schema<IEmployeeDocumentTemplate>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    defaultReviewerIds: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    category: { type: String, enum: TEMPLATE_CATEGORIES, default: 'other' },
    targetAudience: { type: String, enum: TARGET_AUDIENCES, default: 'all' },
    requiresCountersign: { type: Boolean, default: true },
    version: { type: Number, default: 1 },
    isActive: { type: Boolean, default: true, index: true },
    isBuiltIn: { type: Boolean, default: false },
    pageCount: { type: Number, default: 0 },
    storageKey: { type: String, required: true },
    sha256: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
    fields: { type: [FieldSchema], default: [] },
    policySections: { type: [PolicySectionSchema], default: [] },
    packetLayout: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

EmployeeDocumentTemplateSchema.index({ organizationId: 1, slug: 1 }, { unique: true });
EmployeeDocumentTemplateSchema.index({ dealershipId: 1, slug: 1 });
EmployeeDocumentTemplateSchema.index({ ownerId: 1, organizationId: 1 });

const EmployeeDocumentTemplate = (mongoose.models.EmployeeDocumentTemplate
  || mongoose.model<IEmployeeDocumentTemplate>('EmployeeDocumentTemplate', EmployeeDocumentTemplateSchema)) as mongoose.Model<IEmployeeDocumentTemplate>;

export default EmployeeDocumentTemplate;
