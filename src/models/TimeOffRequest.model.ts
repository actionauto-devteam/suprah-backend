import mongoose, { Document, Schema, Model } from 'mongoose';

export type TimeOffType = 'pto' | 'sick' | 'personal' | 'unpaid' | 'bereavement' | 'other';
export type TimeOffPartialDay = 'full' | 'morning' | 'afternoon';
export type TimeOffStatus = 'pending' | 'approved' | 'denied' | 'canceled';

export interface ITimeOffRequest extends Document {
  dealershipId: mongoose.Types.ObjectId;
  employeeUserId: mongoose.Types.ObjectId;
  employeeName: string;
  departmentId?: string;
  departmentName?: string;
  type: TimeOffType;
  startDate: string;
  endDate: string;
  partialDay: TimeOffPartialDay;
  reason?: string;
  status: TimeOffStatus;
  reviewedByUserId?: mongoose.Types.ObjectId;
  reviewedByName?: string;
  reviewedAt?: Date;
  reviewNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const TimeOffRequestSchema = new Schema<ITimeOffRequest>(
  {
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true, index: true },
    employeeName: { type: String, required: true, trim: true },
    departmentId: { type: String, trim: true },
    departmentName: { type: String, trim: true },
    type: {
      type: String,
      enum: ['pto', 'sick', 'personal', 'unpaid', 'bereavement', 'other'],
      required: true,
    },
    startDate: { type: String, required: true, trim: true },
    endDate: { type: String, required: true, trim: true },
    partialDay: {
      type: String,
      enum: ['full', 'morning', 'afternoon'],
      default: 'full',
    },
    reason: { type: String, trim: true, maxlength: 500 },
    status: {
      type: String,
      enum: ['pending', 'approved', 'denied', 'canceled'],
      default: 'pending',
      index: true,
    },
    reviewedByUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
    reviewedByName: { type: String, trim: true },
    reviewedAt: { type: Date },
    reviewNote: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

TimeOffRequestSchema.index({ dealershipId: 1, status: 1, startDate: 1, endDate: 1 });
TimeOffRequestSchema.index({ dealershipId: 1, employeeUserId: 1, startDate: 1, endDate: 1 });

const TimeOffRequest: Model<ITimeOffRequest> = mongoose.model<ITimeOffRequest>(
  'TimeOffRequest',
  TimeOffRequestSchema,
);

export default TimeOffRequest;
