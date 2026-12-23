import mongoose, { Document, Schema } from 'mongoose';

export type DealersCloudApptSyncMode = 'probe-selectors' | 'dry-run' | 'apply-suprah' | 'apply';
export type DealersCloudApptSyncRunStatus = 'running' | 'completed' | 'failed' | 'skipped_overlap';

export interface IDealersCloudApptSyncRun extends Document {
  organizationId: string;
  mode: DealersCloudApptSyncMode;
  status: DealersCloudApptSyncRunStatus;
  writeEnabled: boolean;
  startedAt: Date;
  finishedAt?: Date;
  counts: {
    dcSnapshots: number;
    suprahAppointments: number;
    imported: number;
    updatedSuprah: number;
    queuedDcCreates: number;
    queuedDcUpdates: number;
    queuedDcCancels: number;
    appliedDcWrites: number;
    skipped: number;
    warnings: number;
    errors: number;
    noops: number;
  };
  warnings: string[];
  runErrors: string[];
  notes: string[];
}

const DealersCloudApptSyncRunSchema = new Schema<IDealersCloudApptSyncRun>(
  {
    organizationId: { type: String, required: true, index: true },
    mode: {
      type: String,
      enum: ['probe-selectors', 'dry-run', 'apply-suprah', 'apply'],
      required: true,
    },
    status: {
      type: String,
      enum: ['running', 'completed', 'failed', 'skipped_overlap'],
      required: true,
      index: true,
    },
    writeEnabled: { type: Boolean, default: false },
    startedAt: { type: Date, required: true, index: true },
    finishedAt: Date,
    counts: {
      dcSnapshots: { type: Number, default: 0 },
      suprahAppointments: { type: Number, default: 0 },
      imported: { type: Number, default: 0 },
      updatedSuprah: { type: Number, default: 0 },
      queuedDcCreates: { type: Number, default: 0 },
      queuedDcUpdates: { type: Number, default: 0 },
      queuedDcCancels: { type: Number, default: 0 },
      appliedDcWrites: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
      warnings: { type: Number, default: 0 },
      errors: { type: Number, default: 0 },
      noops: { type: Number, default: 0 },
    },
    warnings: { type: [String], default: [] },
    runErrors: { type: [String], default: [] },
    notes: { type: [String], default: [] },
  },
  { timestamps: true },
);

DealersCloudApptSyncRunSchema.index({ organizationId: 1, startedAt: -1 });

const DealersCloudApptSyncRun = mongoose.model<IDealersCloudApptSyncRun>(
  'DealersCloudApptSyncRun',
  DealersCloudApptSyncRunSchema,
);

export default DealersCloudApptSyncRun;
