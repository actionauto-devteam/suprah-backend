import mongoose, { Document, Schema, Model } from 'mongoose';
import { ShiftDayStatus } from './EmployeeShiftSchedule.model';

export interface IEmployeeShiftOverride extends Document {
  dealershipId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  date: string;
  status: ShiftDayStatus;
  startTime?: string;
  endTime?: string;
  note?: string;
  updatedByUserId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const EmployeeShiftOverrideSchema = new Schema<IEmployeeShiftOverride>(
  {
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true, index: true },
    date: { type: String, required: true, trim: true },
    status: { type: String, enum: ['on_shift', 'day_off'], required: true },
    startTime: { type: String, trim: true },
    endTime: { type: String, trim: true },
    note: { type: String, trim: true, maxlength: 300 },
    updatedByUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
  },
  { timestamps: true },
);

EmployeeShiftOverrideSchema.index({ dealershipId: 1, userId: 1, date: 1 }, { unique: true });
EmployeeShiftOverrideSchema.index({ dealershipId: 1, date: 1 });

const EmployeeShiftOverride: Model<IEmployeeShiftOverride> = mongoose.model<IEmployeeShiftOverride>(
  'EmployeeShiftOverride',
  EmployeeShiftOverrideSchema,
);

export default EmployeeShiftOverride;
