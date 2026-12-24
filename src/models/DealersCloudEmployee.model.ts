import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IDealersCloudEmployee extends Document {
  organizationId: Types.ObjectId;
  businessId: string;
  name: string;
  designation?: string | null;
  roles: string[];
  isSalesRep: boolean;
  isFinanceRep: boolean;
  syncedAt: Date;
}

const DealersCloudEmployeeSchema = new Schema<IDealersCloudEmployee>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    businessId: { type: String, required: true },
    name: { type: String, required: true },
    designation: { type: String, default: null },
    roles: { type: [String], default: [] },
    isSalesRep: { type: Boolean, default: false },
    isFinanceRep: { type: Boolean, default: false },
    syncedAt: { type: Date, required: true },
  },
  { timestamps: true },
);

DealersCloudEmployeeSchema.index(
  { organizationId: 1, businessId: 1 },
  { unique: true, name: 'dc_employee_org_business_unique' },
);

const DealersCloudEmployee = mongoose.model<IDealersCloudEmployee>(
  'DealersCloudEmployee',
  DealersCloudEmployeeSchema,
);

export default DealersCloudEmployee;
