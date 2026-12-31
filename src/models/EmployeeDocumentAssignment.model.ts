import mongoose, { Document, Schema } from 'mongoose';
import {
  ASSIGNMENT_STATUSES,
  AssignmentStatus,
  RECIPIENT_TYPES,
  RecipientType,
  SMS_DELIVERY_STATUSES,
  SmsDeliveryStatus,
} from '../services/employeeDocs/types';

export interface EmployeeSignatureRecord {
  signerName: string;
  signerEmail: string;
  signerPhone?: string;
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

export interface SmsDeliveryRecord {
  status: SmsDeliveryStatus;
  lastSentAt?: Date;
  sendCount: number;
  lastError?: string;
  providerMessageId?: string;
  toPhone?: string;
}

export interface EmailDeliveryRecord {
  status: SmsDeliveryStatus;
  lastSentAt?: Date;
  sendCount: number;
  lastError?: string;
  toEmail?: string;
}

export interface IEmployeeDocumentAssignment extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealershipId?: mongoose.Types.ObjectId;
  ownerId?: mongoose.Types.ObjectId;
  templateId: mongoose.Types.ObjectId;
  templateVersion: number;
  templateTitle: string;
  employeeId?: mongoose.Types.ObjectId;
  employeeUserId?: mongoose.Types.ObjectId;
  employeeName: string;
  employeeEmail: string;
  recipientType: RecipientType;
  recipientName: string;
  recipientPhone?: string;
  recipientEmail?: string;
  packetGroupId?: string;
  publicTokenHash?: string;
  publicTokenEncrypted?: string;
  publicTokenExpiresAt?: Date;
  openedAt?: Date;
  smsDelivery: SmsDeliveryRecord;
  emailDelivery?: EmailDeliveryRecord;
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
  requiresCountersign?: boolean;
  approvingManagerId?: mongoose.Types.ObjectId;
  approvingManagerName?: string;
  approvingManagerPhone?: string;
  managerApprovalTokenHash?: string;
  managerApprovalTokenEncrypted?: string;
  managerApprovalTokenExpiresAt?: Date;
  managerApprovalSms?: SmsDeliveryRecord;
  licenseEncrypted?: string;
  licenseImageStorageKey?: string;
  licenseImageContentType?: string;
  licenseEntryMethod?: 'scan' | 'manual';
  licenseCapturedAt?: Date;
  taxAnswers?: Record<string, unknown>;
  employeeFileFiledAt?: Date;
  onboardingChecklistId?: mongoose.Types.ObjectId;
  workLocationId?: string;
  workLocationName?: string;
  startDate?: string;
  i9Section2DueDate?: Date;
  i9Section2?: Record<string, unknown>;
  i9ExaminerSignatureStorageKey?: string;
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
    employeeId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: false, index: true },
    employeeUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: false, index: true },
    employeeName: { type: String, required: true },
    employeeEmail: { type: String, required: false, default: '' },
    recipientType: { type: String, enum: RECIPIENT_TYPES, default: 'employee', index: true },
    recipientName: { type: String, default: '' },
    recipientPhone: { type: String },
    recipientEmail: { type: String },
    packetGroupId: { type: String, index: true },
    publicTokenHash: { type: String },
    publicTokenEncrypted: { type: String },
    publicTokenExpiresAt: { type: Date },
    openedAt: { type: Date },
    smsDelivery: {
      status: { type: String, enum: SMS_DELIVERY_STATUSES, default: 'not_sent' },
      lastSentAt: { type: Date },
      sendCount: { type: Number, default: 0 },
      lastError: { type: String },
      providerMessageId: { type: String },
      toPhone: { type: String },
    },
    emailDelivery: {
      status: { type: String, enum: SMS_DELIVERY_STATUSES, default: 'not_sent' },
      lastSentAt: { type: Date },
      sendCount: { type: Number, default: 0 },
      lastError: { type: String },
      toEmail: { type: String },
    },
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
      signerPhone: String,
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
    requiresCountersign: { type: Boolean },
    approvingManagerId: { type: Schema.Types.ObjectId, ref: 'CrmUser', index: true },
    approvingManagerName: { type: String },
    approvingManagerPhone: { type: String },
    managerApprovalTokenHash: { type: String },
    managerApprovalTokenEncrypted: { type: String },
    managerApprovalTokenExpiresAt: { type: Date },
    managerApprovalSms: {
      status: { type: String, enum: SMS_DELIVERY_STATUSES, default: 'not_sent' },
      lastSentAt: { type: Date },
      sendCount: { type: Number, default: 0 },
      lastError: { type: String },
      providerMessageId: { type: String },
      toPhone: { type: String },
    },
    licenseEncrypted: { type: String },
    licenseImageStorageKey: { type: String },
    licenseImageContentType: { type: String },
    licenseEntryMethod: { type: String, enum: ['scan', 'manual'] },
    licenseCapturedAt: { type: Date },
    taxAnswers: { type: Schema.Types.Mixed },
    employeeFileFiledAt: { type: Date },
    onboardingChecklistId: { type: Schema.Types.ObjectId, ref: 'EmployeeOnboardingChecklist' },
    workLocationId: { type: String },
    workLocationName: { type: String },
    startDate: { type: String },
    i9Section2DueDate: { type: Date },
    i9Section2: { type: Schema.Types.Mixed },
    i9ExaminerSignatureStorageKey: { type: String },
  },
  { timestamps: true },
);

EmployeeDocumentAssignmentSchema.index({ organizationId: 1, employeeId: 1, status: 1 });
EmployeeDocumentAssignmentSchema.index({ organizationId: 1, templateId: 1, status: 1 });
EmployeeDocumentAssignmentSchema.index({ dealershipId: 1, employeeId: 1, status: 1 });
EmployeeDocumentAssignmentSchema.index({ organizationId: 1, authorizedReviewerIds: 1 });
EmployeeDocumentAssignmentSchema.index({ ownerId: 1, organizationId: 1 });
EmployeeDocumentAssignmentSchema.index({ publicTokenHash: 1 }, { unique: true, sparse: true });
EmployeeDocumentAssignmentSchema.index({ packetGroupId: 1, createdAt: 1 });
EmployeeDocumentAssignmentSchema.index({ dealershipId: 1, recipientPhone: 1 });
EmployeeDocumentAssignmentSchema.index({ dealershipId: 1, recipientName: 1 });
EmployeeDocumentAssignmentSchema.index({ managerApprovalTokenHash: 1 }, { unique: true, sparse: true });

const EmployeeDocumentAssignment = (mongoose.models.EmployeeDocumentAssignment
  || mongoose.model<IEmployeeDocumentAssignment>('EmployeeDocumentAssignment', EmployeeDocumentAssignmentSchema)) as mongoose.Model<IEmployeeDocumentAssignment>;

export default EmployeeDocumentAssignment;
