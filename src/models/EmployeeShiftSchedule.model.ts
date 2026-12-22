import mongoose, { Document, Schema, Model } from 'mongoose';

export type ShiftDayStatus = 'on_shift' | 'day_off';
export type WeekdayKey = '0' | '1' | '2' | '3' | '4' | '5' | '6';

export interface IShiftDayPattern {
  status: ShiftDayStatus;
  startTime?: string;
  endTime?: string;
  label?: string;
}

export type WeeklyPattern = Record<WeekdayKey, IShiftDayPattern>;

export interface IEmployeeShiftSchedule extends Document {
  dealershipId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  weeklyPattern: WeeklyPattern;
  timezone: string;
  updatedByUserId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const EmployeeShiftScheduleSchema = new Schema<IEmployeeShiftSchedule>(
  {
    dealershipId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true, index: true },
    weeklyPattern: { type: Schema.Types.Mixed, required: true, default: {} },
    timezone: { type: String, trim: true, default: 'America/Denver', maxlength: 64 },
    updatedByUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
  },
  { timestamps: true },
);

EmployeeShiftScheduleSchema.index({ dealershipId: 1, userId: 1 }, { unique: true });

const EmployeeShiftSchedule: Model<IEmployeeShiftSchedule> = mongoose.model<IEmployeeShiftSchedule>(
  'EmployeeShiftSchedule',
  EmployeeShiftScheduleSchema,
);

export default EmployeeShiftSchedule;
