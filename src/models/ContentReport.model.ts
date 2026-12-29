import mongoose, { Document, Schema } from 'mongoose';

export const REPORT_SURFACES = [
  'supraspace',
  'dispatch_chat',
  'dispatch_channel',
  'shipment_chat',
  'support_chat',
  'webchat',
  'shop_assistant',
  'supra_leo',
] as const;
export type ReportSurface = (typeof REPORT_SURFACES)[number];

export const REPORT_REASONS = [
  'spam',
  'harassment',
  'hate',
  'sexual',
  'violence',
  'self_harm',
  'scam',
  'ai_inaccurate',
  'ai_harmful',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const REPORT_TARGET_KINDS = ['user_message', 'ai_reply'] as const;
export type ReportTargetKind = (typeof REPORT_TARGET_KINDS)[number];

export interface IContentReport extends Document {
  organizationId: string;
  surface: ReportSurface;
  conversationId?: string | null;
  messageId: string;
  targetKind: ReportTargetKind;
  reason: ReportReason;
  details?: string;
  status: ReportStatus;
  reporterKind: string;
  reporterId: string;
  reporterUserId?: string | null;
  reporterCrmUserId?: string | null;
  reporterRole: string;
  reportedUserId?: string | null;
  reportedCrmUserId?: string | null;
  reportedLabel?: string | null;
  messageSnapshot: {
    body?: string;
    senderId?: string | null;
    senderName?: string | null;
    createdAt?: Date | null;
    isAi?: boolean;
    clientSupplied?: boolean;
  };
  resolution?: string | null;
  resolvedByUserId?: string | null;
  resolvedByCrmUserId?: string | null;
  resolvedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const ContentReportSchema = new Schema<IContentReport>(
  {
    organizationId: { type: String, required: true, index: true },
    surface: { type: String, enum: REPORT_SURFACES, required: true },
    conversationId: { type: String, default: null },
    messageId: { type: String, required: true },
    targetKind: { type: String, enum: REPORT_TARGET_KINDS, required: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, maxlength: 2000 },
    status: { type: String, enum: REPORT_STATUSES, default: 'open', index: true },
    reporterKind: { type: String, required: true },
    reporterId: { type: String, required: true },
    reporterUserId: { type: String, default: null },
    reporterCrmUserId: { type: String, default: null },
    reporterRole: { type: String, required: true },
    reportedUserId: { type: String, default: null },
    reportedCrmUserId: { type: String, default: null },
    reportedLabel: { type: String, default: null },
    messageSnapshot: {
      body: { type: String },
      senderId: { type: String, default: null },
      senderName: { type: String, default: null },
      createdAt: { type: Date, default: null },
      isAi: { type: Boolean, default: false },
      clientSupplied: { type: Boolean, default: false },
    },
    resolution: { type: String, default: null },
    resolvedByUserId: { type: String, default: null },
    resolvedByCrmUserId: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

ContentReportSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
ContentReportSchema.index(
  { organizationId: 1, surface: 1, messageId: 1, reporterKind: 1, reporterId: 1 },
  { unique: true },
);

const ContentReport = mongoose.model<IContentReport>('ContentReport', ContentReportSchema);

export default ContentReport;
