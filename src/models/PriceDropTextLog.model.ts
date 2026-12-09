import mongoose, { Document, Schema } from 'mongoose';

export type PriceDropTextStatus = 'sending' | 'sent' | 'skipped' | 'failed';

export interface IPriceDropTextLog extends Document {
  organizationId: string;
  vehicleId: mongoose.Types.ObjectId;
  leadId: mongoose.Types.ObjectId;
  vehicleLabel: string;
  leadPhone: string;
  phoneKey: string;
  previousPrice: number;
  newPrice: number;
  priceChangedAt: Date;
  matchMethod: 'vin' | 'stock' | 'fuzzy';
  message?: string;
  status: PriceDropTextStatus;
  skippedReason?: string;
  failureReason?: string;
  sentAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PriceDropTextLogSchema: Schema<IPriceDropTextLog> = new Schema(
  {
    organizationId: { type: String, required: true },
    vehicleId: { type: Schema.Types.ObjectId, required: true, ref: 'Vehicle' },
    leadId: { type: Schema.Types.ObjectId, required: true, ref: 'Lead' },
    vehicleLabel: { type: String, required: true, trim: true },
    leadPhone: { type: String, required: true, trim: true },
    phoneKey: { type: String, required: true },
    previousPrice: { type: Number, required: true },
    newPrice: { type: Number, required: true },
    priceChangedAt: { type: Date, required: true },
    matchMethod: { type: String, enum: ['vin', 'stock', 'fuzzy'], required: true },
    message: { type: String, trim: true, maxlength: 1000 },
    status: { type: String, enum: ['sending', 'sent', 'skipped', 'failed'], required: true },
    skippedReason: { type: String, trim: true, maxlength: 500 },
    failureReason: { type: String, trim: true, maxlength: 500 },
    sentAt: { type: Date },
  },
  { timestamps: true },
);

PriceDropTextLogSchema.index({ vehicleId: 1, priceChangedAt: 1, phoneKey: 1 }, { unique: true });
PriceDropTextLogSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
PriceDropTextLogSchema.index({ organizationId: 1, phoneKey: 1, createdAt: -1 });

const PriceDropTextLog = mongoose.model<IPriceDropTextLog>('PriceDropTextLog', PriceDropTextLogSchema);

export default PriceDropTextLog;
