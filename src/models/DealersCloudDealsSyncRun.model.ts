import mongoose, { Document, Schema } from 'mongoose';
import type { DealersCloudDealsSyncMode } from '../services/dealersCloudClosedDeals/types';

export type DealersCloudDealsSyncRunStatus = 'running' | 'completed' | 'failed' | 'skipped_overlap';

export interface IDealersCloudDealsSyncRun extends Document {
  organizationId: string;
  mode: DealersCloudDealsSyncMode;
  status: DealersCloudDealsSyncRunStatus;
  startedAt: Date;
  finishedAt?: Date;
  counts: Record<string, number>;
  warnings: string[];
  runErrors: string[];
  notes: string[];
}

const DealersCloudDealsSyncRunSchema = new Schema<IDealersCloudDealsSyncRun>(
  {
    organizationId: { type: String, required: true, index: true },
    mode: { type: String, enum: ['probe-selectors', 'dry-run', 'apply-suprah'], required: true },
    status: {
      type: String,
      enum: ['running', 'completed', 'failed', 'skipped_overlap'],
      required: true,
      index: true,
    },
    startedAt: { type: Date, required: true, index: true },
    finishedAt: Date,
    counts: { type: Schema.Types.Mixed, default: {} },
    warnings: { type: [String], default: [] },
    runErrors: { type: [String], default: [] },
    notes: { type: [String], default: [] },
  },
  { timestamps: true },
);

DealersCloudDealsSyncRunSchema.index({ organizationId: 1, startedAt: -1 });

const DealersCloudDealsSyncRun = mongoose.model<IDealersCloudDealsSyncRun>(
  'DealersCloudDealsSyncRun',
  DealersCloudDealsSyncRunSchema,
);

export default DealersCloudDealsSyncRun;
