import mongoose, { Document, Schema } from 'mongoose';

export const SMS_CONSENT_STATUSES = ['granted', 'declined', 'revoked', 'unknown'] as const;
export type SmsConsentStatus = (typeof SMS_CONSENT_STATUSES)[number];

export interface ISmsConsent extends Document {
  organizationId: string;
  phone: string;
  consented: boolean;
  status: SmsConsentStatus;
  at: Date;
  source: string;
  textVersion?: string;
  text?: string;
  ip?: string;
  userAgent?: string;
  leadId?: string;
  dealId?: string;
  revokedAt?: Date | null;
  revokeKeyword?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SmsConsentSchema: Schema<ISmsConsent> = new Schema(
  {
    organizationId: { type: String, required: true },
    phone: { type: String, required: true },
    consented: { type: Boolean, default: false },
    status: { type: String, enum: SMS_CONSENT_STATUSES, default: 'unknown' },
    at: { type: Date, default: Date.now },
    source: { type: String, required: true },
    textVersion: { type: String },
    text: { type: String },
    ip: { type: String },
    userAgent: { type: String },
    leadId: { type: String },
    dealId: { type: String },
    revokedAt: { type: Date, default: null },
    revokeKeyword: { type: String },
  },
  { timestamps: true },
);

SmsConsentSchema.index({ organizationId: 1, phone: 1 }, { unique: true });

const SmsConsent = mongoose.model<ISmsConsent>('SmsConsent', SmsConsentSchema);

export default SmsConsent;
