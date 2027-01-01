import mongoose, { Document, Schema } from 'mongoose';

export interface IEmployeePersonnelRecord extends Document {
  organizationId: mongoose.Types.ObjectId;
  dealershipId?: mongoose.Types.ObjectId;
  employeeId?: mongoose.Types.ObjectId;
  assignmentId: mongoose.Types.ObjectId;
  employeeName: string;
  licenseEncrypted?: string;
  licenseImageStorageKey?: string;
  licenseImageContentType?: string;
  licenseEntryMethod?: 'scan' | 'manual';
  signedPacketStorageKey?: string;
  signedPacketSha256?: string;
  filedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const EmployeePersonnelRecordSchema = new Schema<IEmployeePersonnelRecord>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'CrmUser', index: true },
    assignmentId: { type: Schema.Types.ObjectId, ref: 'EmployeeDocumentAssignment', required: true, unique: true },
    employeeName: { type: String, required: true },
    licenseEncrypted: { type: String },
    licenseImageStorageKey: { type: String },
    licenseImageContentType: { type: String },
    licenseEntryMethod: { type: String, enum: ['scan', 'manual'] },
    signedPacketStorageKey: { type: String },
    signedPacketSha256: { type: String },
    filedAt: { type: Date },
  },
  { timestamps: true },
);

EmployeePersonnelRecordSchema.index({ organizationId: 1, employeeId: 1 });

const EmployeePersonnelRecord = (mongoose.models.EmployeePersonnelRecord
  || mongoose.model<IEmployeePersonnelRecord>('EmployeePersonnelRecord', EmployeePersonnelRecordSchema)) as mongoose.Model<IEmployeePersonnelRecord>;

export default EmployeePersonnelRecord;
