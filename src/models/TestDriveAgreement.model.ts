import mongoose, { Document, Schema } from 'mongoose';

export type TestDriveAgreementStatus = 'pending_send' | 'sent' | 'signed';
export type TestDriveAddendumStatus = 'pending_send' | 'sent' | 'signed';
export type TestDriveLocationAddressSource = 'location' | 'inventory' | 'organization' | 'none';

export interface TestDriveVehicleSnapshot {
  vehicleId?: mongoose.Types.ObjectId | null;
  year: string;
  make: string;
  model: string;
  trim: string;
  vin: string;
  stock: string;
  listingUrl?: string;
  photoUrl?: string;
}

export interface TestDriveLocationSnapshot {
  locationId?: mongoose.Types.ObjectId | null;
  code: string;
  name: string;
  streetAddress: string;
  city: string;
  state: string;
  zip: string;
  fullAddress: string;
  addressSource: TestDriveLocationAddressSource;
}

export interface TestDriveSalesAgentSnapshot {
  userId?: string;
  name: string;
}

export interface TestDriveAuditEvent {
  type:
    | 'created'
    | 'sent'
    | 'resent'
    | 'vehicle_updated'
    | 'vehicles_updated'
    | 'location_updated'
    | 'signed'
    | 'send_failed'
    | 'post_sign_sent'
    | 'post_sign_failed'
    | 'addendum_created'
    | 'addendum_sent'
    | 'addendum_signed'
    | 'addendum_send_failed'
    | 'license_photos_uploaded'
    | 'license_images_viewed';
  at: Date;
  actorUserId?: string;
  actorName?: string;
  ipAddress?: string;
  userAgent?: string;
  detail?: string;
}

export interface TestDriveNoticeRecord {
  key: string;
  sentAt?: Date;
  error?: string;
}

export interface ITestDriveAddendum {
  _id: mongoose.Types.ObjectId;
  status: TestDriveAddendumStatus;
  vehicle: TestDriveVehicleSnapshot;
  publicTokenHash?: string;
  publicTokenEncrypted?: string;
  publicTokenExpiresAt?: Date;
  copyTokenHash?: string;
  copyTokenEncrypted?: string;
  copyTokenExpiresAt?: Date;
  sentAt?: Date;
  lastSentAt?: Date;
  sendCount: number;
  lastClientRequestId?: string;
  lastSmsError?: string;
  signedAt?: Date;
  signerIp?: string;
  signerUserAgent?: string;
  signatureDataUrl?: string;
  signatureSha256?: string;
  sameTermsAcknowledged?: boolean;
  sameInfoAcknowledged?: boolean;
  insuranceAcknowledged?: boolean;
  lastPostSignSmsError?: string;
  notices: TestDriveNoticeRecord[];
}

export interface ITestDriveAgreement extends Document {
  organizationId: mongoose.Types.ObjectId;
  leadId: mongoose.Types.ObjectId;
  status: TestDriveAgreementStatus;
  dealershipName: string;
  customerFirstName: string;
  vehicle: TestDriveVehicleSnapshot;
  vehicles: TestDriveVehicleSnapshot[];
  location?: TestDriveLocationSnapshot | null;
  salesAgent?: TestDriveSalesAgentSnapshot | null;
  disclosureText: string;
  disclosureVersion: string;
  publicTokenHash?: string;
  publicTokenEncrypted?: string;
  publicTokenExpiresAt?: Date;
  copyTokenHash?: string;
  copyTokenEncrypted?: string;
  copyTokenExpiresAt?: Date;
  sentAt?: Date;
  lastSentAt?: Date;
  sendCount: number;
  lastClientRequestId?: string;
  sentBy?: { userId?: string; name?: string };
  lastSmsError?: string;
  lastPostSignSmsError?: string;
  notices: TestDriveNoticeRecord[];
  signedAt?: Date;
  signerIp?: string;
  signerUserAgent?: string;
  signerEncrypted?: string;
  signatureDataUrl?: string;
  signatureSha256?: string;
  entryMethod?: 'scan' | 'manual' | 'photo';
  disclosureAcknowledged?: boolean;
  customerId?: mongoose.Types.ObjectId | null;
  licenseImages?: {
    frontKey?: string;
    backKey?: string;
    frontContentType?: string;
    backContentType?: string;
    uploadedAt?: Date;
    extractionSource?: 'aamva' | 'none';
  } | null;
  addendums: ITestDriveAddendum[];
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
    listingUrl: { type: String, default: '', trim: true },
    photoUrl: { type: String, default: '', trim: true },
  },
  { _id: false },
);

const LocationSnapshotSchema = new Schema<TestDriveLocationSnapshot>(
  {
    locationId: { type: Schema.Types.ObjectId, default: null },
    code: { type: String, default: '', trim: true },
    name: { type: String, default: '', trim: true },
    streetAddress: { type: String, default: '', trim: true },
    city: { type: String, default: '', trim: true },
    state: { type: String, default: '', trim: true },
    zip: { type: String, default: '', trim: true },
    fullAddress: { type: String, default: '', trim: true },
    addressSource: { type: String, enum: ['location', 'inventory', 'organization', 'none'], default: 'none' },
  },
  { _id: false },
);

const NoticeSchema = new Schema<TestDriveNoticeRecord>(
  {
    key: { type: String, required: true },
    sentAt: Date,
    error: String,
  },
  { _id: false },
);

const AddendumSchema = new Schema<ITestDriveAddendum>(
  {
    status: { type: String, enum: ['pending_send', 'sent', 'signed'], required: true, default: 'pending_send' },
    vehicle: { type: VehicleSnapshotSchema, required: true },
    publicTokenHash: { type: String },
    publicTokenEncrypted: { type: String, select: false },
    publicTokenExpiresAt: { type: Date },
    copyTokenHash: { type: String },
    copyTokenEncrypted: { type: String, select: false },
    copyTokenExpiresAt: { type: Date },
    sentAt: { type: Date },
    lastSentAt: { type: Date },
    sendCount: { type: Number, default: 0 },
    lastClientRequestId: { type: String },
    lastSmsError: { type: String },
    signedAt: { type: Date },
    signerIp: { type: String },
    signerUserAgent: { type: String },
    signatureDataUrl: { type: String, maxlength: 350_000, select: false },
    signatureSha256: { type: String },
    sameTermsAcknowledged: { type: Boolean },
    sameInfoAcknowledged: { type: Boolean },
    insuranceAcknowledged: { type: Boolean },
    lastPostSignSmsError: { type: String },
    notices: { type: [NoticeSchema], default: [] },
  },
  { _id: true },
);

const AuditSchema = new Schema<TestDriveAuditEvent>(
  {
    type: {
      type: String,
      enum: [
        'created',
        'sent',
        'resent',
        'vehicle_updated',
        'vehicles_updated',
        'location_updated',
        'signed',
        'send_failed',
        'post_sign_sent',
        'post_sign_failed',
        'addendum_created',
        'addendum_sent',
        'addendum_signed',
        'addendum_send_failed',
        'license_photos_uploaded',
        'license_images_viewed',
      ],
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
    vehicles: { type: [VehicleSnapshotSchema], default: [] },
    location: { type: LocationSnapshotSchema, default: null },
    salesAgent: {
      userId: String,
      name: { type: String, default: '', trim: true },
    },
    disclosureText: { type: String, required: true, maxlength: 20_000 },
    disclosureVersion: { type: String, required: true, maxlength: 40 },
    publicTokenHash: { type: String },
    publicTokenEncrypted: { type: String, select: false },
    publicTokenExpiresAt: { type: Date },
    copyTokenHash: { type: String },
    copyTokenEncrypted: { type: String, select: false },
    copyTokenExpiresAt: { type: Date },
    sentAt: { type: Date },
    lastSentAt: { type: Date },
    sendCount: { type: Number, default: 0 },
    lastClientRequestId: { type: String },
    sentBy: {
      userId: String,
      name: String,
    },
    lastSmsError: { type: String },
    lastPostSignSmsError: { type: String },
    notices: { type: [NoticeSchema], default: [] },
    signedAt: { type: Date },
    signerIp: { type: String },
    signerUserAgent: { type: String },
    signerEncrypted: { type: String, select: false },
    signatureDataUrl: { type: String, maxlength: 350_000, select: false },
    signatureSha256: { type: String },
    entryMethod: { type: String, enum: ['scan', 'manual', 'photo'] },
    disclosureAcknowledged: { type: Boolean },
    customerId: { type: Schema.Types.ObjectId, default: null },
    licenseImages: {
      frontKey: { type: String, select: false },
      backKey: { type: String, select: false },
      frontContentType: String,
      backContentType: String,
      uploadedAt: Date,
      extractionSource: { type: String, enum: ['aamva', 'none'] },
    },
    addendums: { type: [AddendumSchema], default: [] },
    audit: { type: [AuditSchema], default: [] },
  },
  { timestamps: true },
);

TestDriveAgreementSchema.index({ publicTokenHash: 1 }, { unique: true, sparse: true });
TestDriveAgreementSchema.index({ copyTokenHash: 1 }, { unique: true, sparse: true });
TestDriveAgreementSchema.index({ 'addendums.publicTokenHash': 1 }, { unique: true, sparse: true });
TestDriveAgreementSchema.index({ 'addendums.copyTokenHash': 1 }, { unique: true, sparse: true });
TestDriveAgreementSchema.index({ organizationId: 1, leadId: 1, createdAt: -1 });

const TestDriveAgreement = mongoose.model<ITestDriveAgreement>('TestDriveAgreement', TestDriveAgreementSchema);

export default TestDriveAgreement;
