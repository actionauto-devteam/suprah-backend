import mongoose, { Document, Schema } from 'mongoose';

export interface EmployeeOnboardingChecklistItem {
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
  dueDate?: Date;
  placeholder: boolean;
  done: boolean;
  doneAt?: Date;
  doneBy?: mongoose.Types.ObjectId;
  doneByName?: string;
}

export interface IEmployeeOnboardingChecklist extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealershipId?: mongoose.Types.ObjectId;
  employeeId?: mongoose.Types.ObjectId;
  assignmentId: mongoose.Types.ObjectId;
  personnelRecordId?: mongoose.Types.ObjectId;
  employeeName: string;
  department: string;
  sections: string[];
  coordinatorId?: mongoose.Types.ObjectId;
  coordinatorName?: string;
  status: 'open' | 'completed';
  items: EmployeeOnboardingChecklistItem[];
  createdAt: Date;
  updatedAt: Date;
}

const ItemSchema = new Schema<EmployeeOnboardingChecklistItem>(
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
    dueDate: { type: Date },
    placeholder: { type: Boolean, default: false },
    done: { type: Boolean, default: false },
    doneAt: { type: Date },
    doneBy: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
    doneByName: { type: String },
  },
  { _id: false },
);

const EmployeeOnboardingChecklistSchema = new Schema<IEmployeeOnboardingChecklist>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'CrmUser', index: true },
    assignmentId: { type: Schema.Types.ObjectId, ref: 'EmployeeDocumentAssignment', required: true, unique: true },
    personnelRecordId: { type: Schema.Types.ObjectId, ref: 'EmployeePersonnelRecord' },
    employeeName: { type: String, required: true },
    department: { type: String, default: 'general' },
    sections: { type: [String], default: ['general'] },
    coordinatorId: { type: Schema.Types.ObjectId, ref: 'CrmUser', index: true },
    coordinatorName: { type: String },
    status: { type: String, enum: ['open', 'completed'], default: 'open', index: true },
    items: { type: [ItemSchema], default: [] },
  },
  { timestamps: true },
);

const EmployeeOnboardingChecklist = (mongoose.models.EmployeeOnboardingChecklist
  || mongoose.model<IEmployeeOnboardingChecklist>('EmployeeOnboardingChecklist', EmployeeOnboardingChecklistSchema)) as mongoose.Model<IEmployeeOnboardingChecklist>;

export default EmployeeOnboardingChecklist;
