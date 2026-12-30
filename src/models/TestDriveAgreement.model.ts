import mongoose, { Document, Schema } from 'mongoose';

export type TestDriveAgreementStatus = 'pending_send' | 'sent' | 'signed';

export interface TestDriveVehicleSnapshot {
  vehicleId?: mongoose.Types.ObjectId | null;
  year: string;
  make: string;
  model: string;
  trim: string;
  vin: string;
  stock: string;
}

export interface TestDriveAuditEvent {
  type: 'created' | 'sent' | 'resent' | 'vehicle_updated' | 'signed' | 'send_failed';
  at: Date;
  actorUserId?: string;
  actorName?: string;
  ipAddress?: string;
  userAgent?: string;
  detail?: string;
}

export interface ITestDriveAgreement extends Document {
  organizationId: mongoose.Types.ObjectId;
  leadId: mongoose.Types.ObjectId;
  status: TestDriveAgreementStatus;
  dealershipName: string;
  customerFirstName: string;
  vehicle: TestDriveVehicleSnapshot;
  disclosureText: string;
  disclosureVersion: string;
  publicTokenHash?: string;
  publicTokenEncrypted?: string;
  publicTokenExpiresAt?: Date;
  sentAt?: Date;
  lastSentAt?: Date;
  sendCount: number;
  lastClientRequestId?: string;
  sentBy?: { userId?: string; name?: string };
  lastSmsError?: string;
  signedAt?: Date;
  signerIp?: string;
  signerUserAgent?: string;
  signerEncrypted?: string;
  signatureDataUrl?: string;
  signatureSha256?: string;
  entryMethod?: 'scan' | 'manual';
  disclosureAcknowledged?: boolean;
  audit: TestDriveAuditEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const VehicleSnapshotSchema = new Schema<TestDriveVehicleSnapshot>(
  {
    vehicleId: { type: Schema.Types.ObjectId, default: null },
    year: { type: String, default: '', trim: true },
    make: { type: String, default: '', trim: true },
    model: { type: String, default: '', trim: true },
    trim: { type: String, default: '', trim: true },
    vin: { type: String, default: '', trim: true },
    stock: { type: String, default: '', trim: true },
  },
  { _id: false },
);

const AuditSchema = new Schema<TestDriveAuditEvent>(
  {
    type: {
      type: String,
      enum: ['created', 'sent', 'resent', 'vehicle_updated', 'signed', 'send_failed'],
      required: true,
    },
    at: { type: Date, required: true },
    actorUserId: String,
    actorName: String,
    ipAddress: String,
    userAgent: String,
    detail: String,
  },
  { _id: false },
);

const TestDriveAgreementSchema = new Schema<ITestDriveAgreement>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    leadId: { type: Schema.Types.ObjectId, required: true, index: true },
    status: { type: String, enum: ['pending_send', 'sent', 'signed'], required: true, default: 'pending_send' },
    dealershipName: { type: String, required: true, trim: true },
    customerFirstName: { type: String, default: '', trim: true },
    vehicle: { type: VehicleSnapshotSchema, required: true },
    disclosureText: { type: String, required: true, maxlength: 20_000 },
    disclosureVersion: { type: String, required: true, maxlength: 40 },
    publicTokenHash: { type: String },
    publicTokenEncrypted: { type: String, select: false },
    publicTokenExpiresAt: { type: Date },
    sentAt: { type: Date },
    lastSentAt: { type: Date },
    sendCount: { type: Number, default: 0 },
    lastClientRequestId: { type: String },
    sentBy: {
      userId: String,
      name: String,
    },
    lastSmsError: { type: String },
    signedAt: { type: Date },
    signerIp: { type: String },
    signerUserAgent: { type: String },
    signerEncrypted: { type: String, select: false },
    signatureDataUrl: { type: String, maxlength: 350_000, select: false },
    signatureSha256: { type: String },
    entryMethod: { type: String, enum: ['scan', 'manual'] },
    disclosureAcknowledged: { type: Boolean },
    audit: { type: [AuditSchema], default: [] },
  },
  { timestamps: true },
);

TestDriveAgreementSchema.index({ publicTokenHash: 1 }, { unique: true, sparse: true });
TestDriveAgreementSchema.index({ organizationId: 1, leadId: 1, createdAt: -1 });

const TestDriveAgreement = mongoose.model<ITestDriveAgreement>('TestDriveAgreement', TestDriveAgreementSchema);

export default TestDriveAgreement;
