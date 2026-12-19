/**
 * Approval-accuracy collections. Predictions are insert-only.
 * Outcome documents append a version; older versions are not rewritten.
 * Nothing here talks to DealersCloud.
 */
import mongoose, { Schema, Types } from 'mongoose';
import { assertPredictionOp } from '../services/dealDesk/approvalAccuracy';

const LenderRef = new Schema({ id: { type: String, default: null }, name: { type: String, default: null } }, { _id: false });
const PersonRef = new Schema({ id: { type: String, required: true }, name: { type: String, default: '' } }, { _id: false });
const AppliedRuleRef = new Schema({ id: { type: String, required: true }, version: { type: Number, default: null } }, { _id: false });

export interface IDealDeskApprovalPrediction {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  dealId: Types.ObjectId;
  dealNumber: number;
  predictedAt: Date;
  predictedBy: { id: string; name: string } | 'auto';
  approverType: 'desk' | 'auto' | 'manual';
  lender: { id: string | null; name: string | null };
  rate: number | null;
  term: number | null;
  payment: number | null;
  down: number | null;
  amountFinanced: number | null;
  ltv: number | null;
  bookValue: number | null;
  bookSource: string | null;
  readiness: number | null;
  appliedRules: { id: string; version: number | null }[];
}

const PredictionSchema = new Schema<IDealDeskApprovalPrediction>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    dealId: { type: Schema.Types.ObjectId, required: true, index: true },
    dealNumber: { type: Number, required: true },
    predictedAt: { type: Date, required: true },
    predictedBy: { type: Schema.Types.Mixed, required: true },
    approverType: { type: String, enum: ['desk', 'auto', 'manual'], required: true },
    lender: { type: LenderRef, required: true },
    rate: Number,
    term: Number,
    payment: Number,
    down: Number,
    amountFinanced: Number,
    ltv: Number,
    bookValue: Number,
    bookSource: String,
    readiness: Number,
    appliedRules: { type: [AppliedRuleRef], default: [] },
  },
  { collection: 'dealdesk_approval_predictions', timestamps: false },
);

PredictionSchema.index({ organizationId: 1, dealId: 1, predictedAt: 1 });

PredictionSchema.pre('save', function () {
  if (!this.isNew) assertPredictionOp('update');
});
for (const hook of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'] as const) {
  PredictionSchema.pre(hook, function () {
    assertPredictionOp('update');
  });
}
for (const hook of ['deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
  PredictionSchema.pre(hook, function () {
    assertPredictionOp('delete');
  });
}

export interface IOutcomeVersion {
  result: 'approved_as_is' | 'countered' | 'declined' | 'customer_walked';
  lender: { id: string | null; name: string | null } | null;
  rate: number | null;
  term: number | null;
  payment: number | null;
  amountFinanced: number | null;
  backendProducts: { name: string; price: number }[];
  reason: string | null;
  reasonCode: string | null;
  source: 'fm' | 'dc';
  recordedAt: Date;
  recordedBy: { id: string; name: string };
  predictionId: Types.ObjectId | null;
  financeManager: { id: string; name: string } | null;
}

export interface IDealDeskApprovalOutcome {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  dealId: Types.ObjectId;
  dealNumber: number;
  versions: IOutcomeVersion[];
}

const OutcomeVersionSchema = new Schema<IOutcomeVersion>(
  {
    result: { type: String, enum: ['approved_as_is', 'countered', 'declined', 'customer_walked'], required: true },
    lender: { type: LenderRef, default: null },
    rate: Number,
    term: Number,
    payment: Number,
    amountFinanced: Number,
    backendProducts: { type: [{ name: { type: String, required: true }, price: { type: Number, required: true } }], default: [] },
    reason: String,
    reasonCode: {
      type: String,
      enum: ['rate_higher', 'ltv_too_high', 'pti_dti', 'income_verification', 'credit_score', 'time_on_job', 'stips', 'out_of_state', 'customer_declined_terms', 'other'],
    },
    source: { type: String, enum: ['fm', 'dc'], required: true },
    recordedAt: { type: Date, required: true },
    recordedBy: { type: PersonRef, required: true },
    predictionId: { type: Schema.Types.ObjectId, default: null },
    financeManager: { type: PersonRef, default: null },
  },
  { _id: false },
);

const OutcomeSchema = new Schema<IDealDeskApprovalOutcome>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    dealId: { type: Schema.Types.ObjectId, required: true },
    dealNumber: { type: Number, required: true },
    versions: { type: [OutcomeVersionSchema], default: [] },
  },
  { collection: 'dealdesk_approval_outcomes', timestamps: true },
);
OutcomeSchema.index({ organizationId: 1, dealId: 1 }, { unique: true });

export const DealDeskApprovalPrediction =
  (mongoose.models.DealDeskApprovalPrediction as mongoose.Model<IDealDeskApprovalPrediction>) ||
  mongoose.model<IDealDeskApprovalPrediction>('DealDeskApprovalPrediction', PredictionSchema);

export const DealDeskApprovalOutcome =
  (mongoose.models.DealDeskApprovalOutcome as mongoose.Model<IDealDeskApprovalOutcome>) ||
  mongoose.model<IDealDeskApprovalOutcome>('DealDeskApprovalOutcome', OutcomeSchema);
