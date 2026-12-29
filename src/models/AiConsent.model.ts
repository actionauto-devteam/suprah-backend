import mongoose, { Document, Schema } from 'mongoose';

export const AI_CONSENT_STATUSES = ['granted', 'revoked', 'unknown'] as const;
export type AiConsentStatus = (typeof AI_CONSENT_STATUSES)[number];

export const AI_CONSENT_ACTOR_KINDS = ['user', 'crm', 'webchat', 'shop'] as const;
export type AiConsentActorKind = (typeof AI_CONSENT_ACTOR_KINDS)[number];

export interface IAiConsent extends Document {
  organizationId: string;
  actorKind: AiConsentActorKind;
  actorId: string;
  userId?: string | null;
  crmUserId?: string | null;
  status: AiConsentStatus;
  granted: boolean;
  textVersion?: string;
  source: string;
  ip?: string;
  userAgent?: string;
  grantedAt?: Date | null;
  revokedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const AiConsentSchema = new Schema<IAiConsent>(
  {
    organizationId: { type: String, required: true, index: true },
    actorKind: { type: String, enum: AI_CONSENT_ACTOR_KINDS, required: true },
    actorId: { type: String, required: true },
    userId: { type: String, default: null },
    crmUserId: { type: String, default: null },
    status: { type: String, enum: AI_CONSENT_STATUSES, default: 'unknown' },
    granted: { type: Boolean, default: false },
    textVersion: { type: String },
    source: { type: String, required: true },
    ip: { type: String },
    userAgent: { type: String },
    grantedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

AiConsentSchema.index({ organizationId: 1, actorKind: 1, actorId: 1 }, { unique: true });
AiConsentSchema.index({ organizationId: 1, userId: 1 });
AiConsentSchema.index({ organizationId: 1, crmUserId: 1 });

const AiConsent = mongoose.model<IAiConsent>('AiConsent', AiConsentSchema);

export default AiConsent;
