import mongoose, { Document, Schema, Types } from 'mongoose';

export const VALUATION_SOURCES = ['staff_manual', 'carketa', 'manheim'] as const;
export type ValuationSource = (typeof VALUATION_SOURCES)[number];

export const VALUATION_STATUSES = ['active', 'held', 'superseded', 'rejected', 'expired'] as const;
export type ValuationStatus = (typeof VALUATION_STATUSES)[number];

export interface ITradeValuation extends Document {
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  ownedVehicleId: Types.ObjectId;
  lookupId: string;
  source: ValuationSource;
  grade: number;
  value: number;
  asOf: Date;
  mileageBasis: number;
  status: ValuationStatus;
  holdReason: string | null;
  submittedByUserId: Types.ObjectId | null;
  submittedByKeyId: Types.ObjectId | null;
  reviewedByUserId: Types.ObjectId | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const TradeValuationSchema = new Schema<ITradeValuation>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ownedVehicleId: { type: Schema.Types.ObjectId, ref: 'OwnedVehicle', required: true, index: true },
    lookupId: { type: String, required: true, index: true },
    source: { type: String, enum: VALUATION_SOURCES, required: true },
    grade: { type: Number, required: true },
    value: { type: Number, required: true, min: 0 },
    asOf: { type: Date, required: true },
    mileageBasis: { type: Number, required: true, min: 0 },
    status: { type: String, enum: VALUATION_STATUSES, required: true, default: 'active' },
    holdReason: { type: String, default: null },
    submittedByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    submittedByKeyId: { type: Schema.Types.ObjectId, default: null },
    reviewedByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'trade_valuations' },
);

TradeValuationSchema.index({ organizationId: 1, ownedVehicleId: 1, status: 1, createdAt: -1 });

export const TradeValuation =
  (mongoose.models.TradeValuation as mongoose.Model<ITradeValuation>) ||
  mongoose.model<ITradeValuation>('TradeValuation', TradeValuationSchema);
