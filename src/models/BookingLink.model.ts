import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IBookingLink extends Document {
  organizationId: string;
  tokenHash: string;
  leadId: Types.ObjectId;
  storeCode: string;
  salesperson: { userId: Types.ObjectId; crmUserId: Types.ObjectId | null; name: string };
  createdById: string;
  createdByName: string;
  bookingStartedAt: Date | null;
  appointmentId: Types.ObjectId | null;
  bookedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const BookingLinkSchema = new Schema<IBookingLink>(
  {
    organizationId: { type: String, required: true },
    tokenHash: { type: String, required: true, unique: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    storeCode: { type: String, required: true, trim: true, lowercase: true, maxlength: 40 },
    salesperson: {
      userId: { type: Schema.Types.ObjectId, required: true },
      crmUserId: { type: Schema.Types.ObjectId, default: null },
      name: { type: String, required: true, maxlength: 160 },
    },
    createdById: { type: String, required: true },
    createdByName: { type: String, required: true, maxlength: 160 },
    bookingStartedAt: { type: Date, default: null },
    appointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null },
    bookedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'crm_booking_links' },
);

BookingLinkSchema.index({ organizationId: 1, leadId: 1, createdAt: -1 });

export default (mongoose.models.BookingLink as mongoose.Model<IBookingLink>) ||
  mongoose.model<IBookingLink>('BookingLink', BookingLinkSchema);
