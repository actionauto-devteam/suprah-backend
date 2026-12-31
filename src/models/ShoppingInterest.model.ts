import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IShoppingInterest extends Document {
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  vehicleId: Types.ObjectId;
  ownedVehicleId: Types.ObjectId | null;
  comments: string;
  estimate: {
    paymentDifference: number | null;
    currentMonthlyPayment: number | null;
    estimatedNewPayment: number | null;
    termMonths: number | null;
    assumedAprPercent: number | null;
    payoffEstimated: boolean;
    paymentEstimated: boolean;
    valuationSource: string | null;
    valuationGrade: number | null;
    valuationAsOf: Date | null;
    mileageConfirmed: number | null;
  };
  leadSubmitted: boolean;
  leadError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ShoppingInterestSchema = new Schema<IShoppingInterest>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    vehicleId: { type: Schema.Types.ObjectId, ref: 'Vehicle', required: true },
    ownedVehicleId: { type: Schema.Types.ObjectId, ref: 'OwnedVehicle', default: null },
    comments: { type: String, default: '', maxlength: 2000 },
    estimate: {
      paymentDifference: { type: Number, default: null },
      currentMonthlyPayment: { type: Number, default: null },
      estimatedNewPayment: { type: Number, default: null },
      termMonths: { type: Number, default: null },
      assumedAprPercent: { type: Number, default: null },
      payoffEstimated: { type: Boolean, default: false },
      paymentEstimated: { type: Boolean, default: false },
      valuationSource: { type: String, default: null },
      valuationGrade: { type: Number, default: null },
      valuationAsOf: { type: Date, default: null },
      mileageConfirmed: { type: Number, default: null },
    },
    leadSubmitted: { type: Boolean, default: false },
    leadError: { type: String, default: null },
  },
  { timestamps: true, collection: 'shopping_interests' },
);

ShoppingInterestSchema.index({ organizationId: 1, createdAt: -1 });

export const ShoppingInterest =
  (mongoose.models.ShoppingInterest as mongoose.Model<IShoppingInterest>) ||
  mongoose.model<IShoppingInterest>('ShoppingInterest', ShoppingInterestSchema);
