import mongoose, { Document, Schema, Types } from 'mongoose';

export const VALUATION_REQUEST_STATUSES = ['queued', 'submitted', 'held', 'completed', 'cancelled'] as const;
export type ValuationRequestStatus = (typeof VALUATION_REQUEST_STATUSES)[number];

export interface IValuationRequest extends Document {
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  ownedVehicleId: Types.ObjectId;
  lookupId: string;
  vin: string | null;
  year: string;
  make: string;
  vehicleModel: string;
  trim: string;
  mileage: number;
  requestedGrade: number;
  reason: 'missing' | 'stale' | 'mileage_changed' | 'refresh';
  status: ValuationRequestStatus;
  createdAt: Date;
  updatedAt: Date;
}

const ValuationRequestSchema = new Schema<IValuationRequest>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownedVehicleId: { type: Schema.Types.ObjectId, ref: 'OwnedVehicle', required: true },
    lookupId: { type: String, required: true, unique: true },
    vin: { type: String, default: null },
    year: { type: String, required: true },
    make: { type: String, required: true },
    vehicleModel: { type: String, required: true },
    trim: { type: String, default: '' },
    mileage: { type: Number, required: true, min: 0 },
    requestedGrade: { type: Number, required: true, default: 4 },
    reason: { type: String, enum: ['missing', 'stale', 'mileage_changed', 'refresh'], required: true },
    status: { type: String, enum: VALUATION_REQUEST_STATUSES, required: true, default: 'queued' },
  },
  { timestamps: true, collection: 'valuation_requests' },
);

ValuationRequestSchema.index({ organizationId: 1, status: 1, createdAt: 1 });
ValuationRequestSchema.index(
  { organizationId: 1, ownedVehicleId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'queued' }, name: 'valuation_request_one_queued' },
);

export const ValuationRequest =
  (mongoose.models.ValuationRequest as mongoose.Model<IValuationRequest>) ||
  mongoose.model<IValuationRequest>('ValuationRequest', ValuationRequestSchema);
