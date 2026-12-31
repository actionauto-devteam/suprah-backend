import mongoose, { Document, Schema } from 'mongoose';

export const AI_STORE_CALL_LIVE_STATUSES = ['dialing', 'disclosing', 'talking'] as const;
export const AI_STORE_CALL_STATUSES = [
  'dialing',
  'disclosing',
  'talking',
  'completed',
  'failed',
  'canceled',
] as const;
export type AiStoreCallStatus = (typeof AI_STORE_CALL_STATUSES)[number];

export interface IAiStoreCallAnswer {
  question: string;
  answer: string;
}

export interface IAiStoreCall extends Document {
  organizationId: mongoose.Types.ObjectId;
  keyId: string;
  dealId?: mongoose.Types.ObjectId | null;
  dealNumber?: number | null;
  leadId?: mongoose.Types.ObjectId | null;
  callLogId?: mongoose.Types.ObjectId | null;
  phone: string;
  fromNumber: string;
  purpose: string;
  brief: string;
  questions: string[];
  allowedTopics: string[];
  maxMinutes: number;
  callbackWebhookUrl?: string | null;
  status: AiStoreCallStatus;
  providerCallControlId?: string | null;
  providerCallSessionId?: string | null;
  relayTokenHash: string;
  relayToken?: string | null;
  startedAt?: Date | null;
  answeredAt?: Date | null;
  endedAt?: Date | null;
  durationSec?: number | null;
  telephonyOutcome?: string | null;
  transcript: string;
  summary?: string | null;
  salesOutcome?: string | null;
  nextStep?: string | null;
  answers: IAiStoreCallAnswer[];
  disclosureCompletedAt?: Date | null;
  recordingId?: string | null;
  endReason?: string | null;
  hangupCause?: string | null;
  webhookDeliveredAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const AiStoreCallSchema = new Schema<IAiStoreCall>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    keyId: { type: String, required: true },
    dealId: { type: Schema.Types.ObjectId, default: null },
    dealNumber: { type: Number, default: null },
    leadId: { type: Schema.Types.ObjectId, default: null },
    callLogId: { type: Schema.Types.ObjectId, default: null },
    phone: { type: String, required: true },
    fromNumber: { type: String, required: true },
    purpose: { type: String, required: true, maxlength: 300 },
    brief: { type: String, required: true, maxlength: 4000 },
    questions: { type: [String], default: [] },
    allowedTopics: { type: [String], default: [] },
    maxMinutes: { type: Number, required: true, min: 1, max: 15 },
    callbackWebhookUrl: { type: String, default: null },
    status: { type: String, enum: AI_STORE_CALL_STATUSES, required: true, index: true },
    providerCallControlId: { type: String, default: null, index: true },
    providerCallSessionId: { type: String, default: null },
    relayTokenHash: { type: String, required: true },
    relayToken: { type: String, default: null, select: false },
    startedAt: { type: Date, default: null },
    answeredAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    durationSec: { type: Number, default: null },
    telephonyOutcome: { type: String, default: null },
    transcript: { type: String, default: '' },
    summary: { type: String, default: null },
    salesOutcome: { type: String, default: null },
    nextStep: { type: String, default: null },
    answers: {
      type: [{ question: String, answer: String, _id: false }],
      default: [],
    },
    disclosureCompletedAt: { type: Date, default: null },
    recordingId: { type: String, default: null },
    endReason: { type: String, default: null },
    hangupCause: { type: String, default: null },
    webhookDeliveredAt: { type: Date, default: null },
  },
  { timestamps: true },
);

AiStoreCallSchema.index(
  { organizationId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: [...AI_STORE_CALL_LIVE_STATUSES] } },
    name: 'ai_store_call_one_live_per_org',
  },
);

const AiStoreCall =
  (mongoose.models.AiStoreCall as mongoose.Model<IAiStoreCall>)
  || mongoose.model<IAiStoreCall>('AiStoreCall', AiStoreCallSchema);

export default AiStoreCall;

export interface IAiStoreCallAudit extends Document {
  organizationId: mongoose.Types.ObjectId;
  keyId?: string | null;
  callId?: mongoose.Types.ObjectId | null;
  dealNumber?: number | null;
  leadId?: string | null;
  phone?: string | null;
  action: string;
  reason?: string | null;
  detail?: Record<string, unknown> | null;
  createdAt: Date;
}

const AiStoreCallAuditSchema = new Schema<IAiStoreCallAudit>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    keyId: { type: String, default: null },
    callId: { type: Schema.Types.ObjectId, default: null },
    dealNumber: { type: Number, default: null },
    leadId: { type: String, default: null },
    phone: { type: String, default: null },
    action: { type: String, required: true },
    reason: { type: String, default: null },
    detail: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

AiStoreCallAuditSchema.index({ organizationId: 1, createdAt: -1 });

export const AiStoreCallAudit =
  (mongoose.models.AiStoreCallAudit as mongoose.Model<IAiStoreCallAudit>)
  || mongoose.model<IAiStoreCallAudit>('AiStoreCallAudit', AiStoreCallAuditSchema);
