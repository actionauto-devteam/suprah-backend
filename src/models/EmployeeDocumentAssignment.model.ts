import mongoose, { Document, Schema } from 'mongoose';
import { ASSIGNMENT_STATUSES, AssignmentStatus } from '../services/employeeDocs/types';

export interface EmployeeSignatureRecord {
  signerName: string;
  signerEmail: string;
  signedAt: Date;
  ipAddress?: string;
  userAgent?: string;
  consentAccepted: boolean;
  signatureSha256: string;
}

export interface ManagerCountersignRecord {
  signerId: mongoose.Types.ObjectId;
  signerName: string;
  signedAt: Date;
  ipAddress?: string;
  userAgent?: string;
  note?: string;
}

export interface IEmployeeDocumentAssignment extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealershipId?: mongoose.Types.ObjectId;
  ownerId?: mongoose.Types.ObjectId;
  templateId: mongoose.Types.ObjectId;
  templateVersion: number;
  templateTitle: string;
  employeeId: mongoose.Types.ObjectId;
  employeeName: string;
  employeeEmail: string;
  assignedBy: mongoose.Types.ObjectId;
  authorizedReviewerIds: mongoose.Types.ObjectId[];
  dueDate?: Date;
  note?: string;
  status: AssignmentStatus;
  fieldValues: Record<string, string | boolean>;
  encryptedFieldValues: Record<string, string>;
  maskedSensitiveSummary: Record<string, string>;
  canonicalValues: Record<string, string>;
  employeeSignature?: EmployeeSignatureRecord;
  employeeSignatureStorageKey?: string;
  managerCountersign?: ManagerCountersignRecord;
  managerSignatureStorageKey?: string;
  signedPdfStorageKey?: string;
  signedPdfSha256?: string;
  lastViewedAt?: Date;
  remindedAt?: Date;
  voidReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const EmployeeDocumentAssignmentSchema = new Schema<IEmployeeDocumentAssignment>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    templateId: { type: Schema.Types.ObjectId, ref: 'EmployeeDocumentTemplate', required: true, index: true },
    templateVersion: { type: Number, required: true },
    templateTitle: { type: String, required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true, index: true },
    employeeName: { type: String, required: true },
    employeeEmail: { type: String, required: true },
    assignedBy: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true },
    authorizedReviewerIds: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    dueDate: { type: Date },
    note: { type: String },
    status: { type: String, enum: ASSIGNMENT_STATUSES, default: 'assigned', index: true },
    fieldValues: { type: Schema.Types.Mixed, default: {} },
    encryptedFieldValues: { type: Schema.Types.Mixed, default: {} },
    maskedSensitiveSummary: { type: Schema.Types.Mixed, default: {} },
    canonicalValues: { type: Schema.Types.Mixed, default: {} },
    employeeSignature: {
      signerName: String,
      signerEmail: String,
      signedAt: Date,
      ipAddress: String,
      userAgent: String,
      consentAccepted: Boolean,
      signatureSha256: String,
    },
    employeeSignatureStorageKey: { type: String },
    managerCountersign: {
      signerId: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
      signerName: String,
      signedAt: Date,
      ipAddress: String,
      userAgent: String,
      note: String,
    },
    managerSignatureStorageKey: { type: String },
    signedPdfStorageKey: { type: String },
    signedPdfSha256: { type: String },
    lastViewedAt: { type: Date },
    remindedAt: { type: Date },
    voidReason: { type: String },
  },
  { timestamps: true },
);

EmployeeDocumentAssignmentSchema.index({ organizationId: 1, employeeId: 1, status: 1 });
EmployeeDocumentAssignmentSchema.index({ organizationId: 1, templateId: 1, status: 1 });
EmployeeDocumentAssignmentSchema.index({ dealershipId: 1, employeeId: 1, status: 1 });
EmployeeDocumentAssignmentSchema.index({ organizationId: 1, authorizedReviewerIds: 1 });
EmployeeDocumentAssignmentSchema.index({ ownerId: 1, organizationId: 1 });

const EmployeeDocumentAssignment = (mongoose.models.EmployeeDocumentAssignment
  || mongoose.model<IEmployeeDocumentAssignment>('EmployeeDocumentAssignment', EmployeeDocumentAssignmentSchema)) as mongoose.Model<IEmployeeDocumentAssignment>;

export default EmployeeDocumentAssignment;
