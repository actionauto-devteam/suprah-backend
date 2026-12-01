import mongoose, { Document, Schema } from 'mongoose';

export const BOOKING_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
export const BOOKING_SLOT_MINUTES = [15, 30, 45, 60] as const;

export interface IBookingHours {
  day: number;
  open: string;
  close: string;
}

export interface IBookingStore {
  code: string;
  address: string;
  hours: IBookingHours[];
}

export interface ICrmBookingSettings extends Document {
  organizationId: string;
  stores: IBookingStore[];
  slotMinutes: number;
  daysAhead: number;
  minNoticeMinutes: number;
  updatedBy?: { userId: string; name: string };
  createdAt: Date;
  updatedAt: Date;
}

const BookingHoursSchema = new Schema<IBookingHours>(
  {
    day: { type: Number, required: true, min: 0, max: 6 },
    open: { type: String, required: true, match: BOOKING_TIME_PATTERN },
    close: { type: String, required: true, match: BOOKING_TIME_PATTERN },
  },
  { _id: false },
);

const BookingStoreSchema = new Schema<IBookingStore>(
  {
    code: { type: String, required: true, trim: true, lowercase: true, maxlength: 40 },
    address: { type: String, trim: true, maxlength: 200, default: '' },
    hours: { type: [BookingHoursSchema], default: [] },
  },
  { _id: false },
);

const CrmBookingSettingsSchema = new Schema<ICrmBookingSettings>(
  {
    organizationId: { type: String, required: true, unique: true },
    stores: { type: [BookingStoreSchema], default: [] },
    slotMinutes: { type: Number, enum: BOOKING_SLOT_MINUTES, default: 30 },
    daysAhead: { type: Number, min: 1, max: 60, default: 14 },
    minNoticeMinutes: { type: Number, min: 0, max: 2880, default: 120 },
    updatedBy: { userId: String, name: String },
  },
  { timestamps: true, collection: 'crm_booking_settings' },
);

export default (mongoose.models.CrmBookingSettings as mongoose.Model<ICrmBookingSettings>) ||
  mongoose.model<ICrmBookingSettings>('CrmBookingSettings', CrmBookingSettingsSchema);
