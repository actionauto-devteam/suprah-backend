import mongoose, { Document, Schema, Types } from 'mongoose';

export type MileageConfirmerRole = 'customer' | 'staff';
export type LoanInputSource = 'customer' | 'deal_record' | 'amortized_estimate';

export interface IMileageConfirmation {
  miles: number;
  confirmedByUserId: Types.ObjectId;
  confirmedByRole: MileageConfirmerRole;
  confirmedAt: Date;
  implausibleJump: boolean;
  staffCorrection: boolean;
}

export interface ICustomerShoppingProfile extends Document {
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  ownedVehicleId: Types.ObjectId | null;
  mileageConfirmation: IMileageConfirmation | null;
  currentMonthlyPayment: number | null;
  payoffAmount: number | null;
  paidOff: boolean;
  loanInputSource: LoanInputSource | null;
  paymentEstimated: boolean;
  payoffEstimated: boolean;
  loanInputsUpdatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const MileageConfirmationSchema = new Schema<IMileageConfirmation>(
  {
    miles: { type: Number, required: true, min: 0 },
    confirmedByUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    confirmedByRole: { type: String, enum: ['customer', 'staff'], required: true },
    confirmedAt: { type: Date, required: true },
    implausibleJump: { type: Boolean, default: false },
    staffCorrection: { type: Boolean, default: false },
  },
  { _id: false },
);

const CustomerShoppingProfileSchema = new Schema<ICustomerShoppingProfile>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ownedVehicleId: { type: Schema.Types.ObjectId, ref: 'OwnedVehicle', default: null },
    mileageConfirmation: { type: MileageConfirmationSchema, default: null },
    currentMonthlyPayment: { type: Number, default: null },
    payoffAmount: { type: Number, default: null },
    paidOff: { type: Boolean, default: false },
    loanInputSource: {
      type: String,
      enum: ['customer', 'deal_record', 'amortized_estimate', null],
      default: null,
    },
    paymentEstimated: { type: Boolean, default: false },
    payoffEstimated: { type: Boolean, default: false },
    loanInputsUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'customer_shopping_profiles' },
);

CustomerShoppingProfileSchema.index({ organizationId: 1, userId: 1 }, { unique: true });

export const CustomerShoppingProfile =
  (mongoose.models.CustomerShoppingProfile as mongoose.Model<ICustomerShoppingProfile>) ||
  mongoose.model<ICustomerShoppingProfile>('CustomerShoppingProfile', CustomerShoppingProfileSchema);
