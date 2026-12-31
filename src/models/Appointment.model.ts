import mongoose, { Document, Schema } from 'mongoose';

export type EntryType = 'event' | 'task' | 'reminder' | 'appointment';

export const APPOINTMENT_SMS_NOTICE_STATUSES = ['not_sent', 'sending', 'accepted', 'delivered', 'failed', 'unknown'] as const;
export type AppointmentSmsNoticeStatus = (typeof APPOINTMENT_SMS_NOTICE_STATUSES)[number];

export interface IAppointmentSmsNotice {
  status: AppointmentSmsNoticeStatus;
  reason?: string | null;
  forStartTime: Date;
  messageId?: mongoose.Types.ObjectId | null;
  providerMessageId?: string | null;
  updatedAt: Date;
}

export const APPOINTMENT_EMAIL_NOTICE_TYPES = ['invitation', 'update', 'cancellation', 'reminder'] as const;
export type AppointmentEmailNoticeType = (typeof APPOINTMENT_EMAIL_NOTICE_TYPES)[number];

export interface IAppointmentEmailNotice {
  status: 'not_sent';
  emailType: AppointmentEmailNoticeType;
  reason: string;
  updatedAt: Date;
}

export interface IGuestResponse {
  email: string;
  status: 'pending' | 'accepted' | 'declined';
  respondedAt?: Date;
  googleCalendarEventId?: string;
  guestName?: string;
  guestPhone?: string;
}

export interface ICustomerBooking {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  isCustomerBooking: boolean;
  bookingHistory?: {
    previousBookings: mongoose.Types.ObjectId[];
    totalBookings: number;
    lastBookedAt?: Date;
  };
}

export interface IAppointment extends Document {
  title: string;
  description?: string;
  startTime: Date;
  endTime: Date;
  location?: string;
  type: string;
  customTypeDetails?: string;
  status: 'scheduled' | 'confirmed' | 'cancelled' | 'completed' | 'no-show';

  entryType: EntryType;
  organizationId: string;

  createdBy: mongoose.Types.ObjectId;
  createdByModel: 'User' | 'CrmUser';
  participants: mongoose.Types.ObjectId[];
  participantModel: 'User' | 'CrmUser';

  guestEmails: IGuestResponse[];
  customerBooking?: ICustomerBooking;
  /** Staff turned off every automatic text and email to the customer about this appointment (2026-12-19). */
  customerMessagesOff?: boolean;

  leadId?: mongoose.Types.ObjectId;
  conversationId?: mongoose.Types.ObjectId;
  vehicleId?: mongoose.Types.ObjectId;
  vehicleIds?: mongoose.Types.ObjectId[];
  quoteId?: mongoose.Types.ObjectId;
  shipmentId?: mongoose.Types.ObjectId;

  reminderSent: boolean;
  reminderTime?: Date;
  reminderSentAt?: Date;
  dayBeforeReminderSentAt?: Date;
  confirmationRequestedAt?: Date;
  confirmedReplyAt?: Date;
  reminderSms?: IAppointmentSmsNotice;
  rescheduleNotice?: IAppointmentSmsNotice;
  customerEmailNotice?: IAppointmentEmailNotice;
  noShowFollowUpSentAt?: Date;
  noShowFollowUpStatus?: 'processing' | 'sent' | 'failed' | 'skipped';
  noShowFollowUpAttemptCount?: number;
  noShowFollowUpLastAttemptAt?: Date;
  noShowFollowUpNextRetryAt?: Date;
  noShowFollowUpFailureReason?: string;
  reviewRequestSentAt?: Date;
  reviewRequestHeldAt?: Date;
  reviewRequestEmailHeldAt?: Date;
  reviewRequestStatus?: 'processing' | 'sent' | 'failed' | 'skipped';
  reviewRequestAttemptCount?: number;
  reviewRequestLastAttemptAt?: Date;
  reviewRequestNextRetryAt?: Date;
  reviewRequestFailureReason?: string;
  reviewRequestEmailSentAt?: Date;
  reviewRequestEmailStatus?: 'processing' | 'sent' | 'failed' | 'skipped';
  reviewRequestEmailAttemptCount?: number;
  reviewRequestEmailLastAttemptAt?: Date;
  reviewRequestEmailNextRetryAt?: Date;
  reviewRequestEmailFailureReason?: string;
  rescheduleAwaitingReplyAt?: Date;
  rescheduleStatedPreference?: string;
  statusHistory?: Array<{
    from: string;
    to: string;
    changedAt: Date;
    changedBy?: string;
    actorName?: string;
  }>;

  salesperson?: {
    userId: mongoose.Types.ObjectId;
    crmUserId?: mongoose.Types.ObjectId | null;
    name: string;
  } | null;

  changeHistory?: Array<{
    at: Date;
    byUserId?: string | null;
    byName: string;
    action: 'created' | 'updated' | 'cancelled' | 'status' | 'deleted';
    changes: Array<{ field: string; label: string; from?: string; to?: string }>;
  }>;

  googleCalendarEventId?: string;
  /**
   * DealersCloud appointment/task link. Follows Lead.externalRefs.dealersCloud.
   * Google Calendar fields above stay independent.
   */
  externalRefs?: {
    dealersCloud?: {
      id?: string;
      leadId?: string;
      customerId?: string;
      attendeeId?: string;
    };
  };
  dealersCloudSync?: {
    lastSyncedAt?: Date;
    lastSyncedSuprahHash?: string;
    lastSyncedDcHash?: string;
    lastDirection?: 'dc_to_suprah' | 'suprah_to_dc' | 'conflict_suprah_wins' | 'linked' | 'noop';
    lastError?: string | null;
  };
  meetingLink?: string;
  /** The store picked in the Schedule form; its address comes from Online booking (2026-12-11). */
  storeCode?: string;
  /** The private Suprah Meet room made for this appointment (2026-12-11). */
  meetingRoomCode?: string;
  /** "Other address" was picked, so the customer's texts send the typed location (2026-12-11). */
  locationTyped?: boolean;
  /** Where a car is for this visit, when it's not where Inventory says (2026-12-15). Staff only. */
  carLocations?: Array<{ car: string; location: string }>;
  syncedWithGoogleCalendar: boolean;
  lastSyncedAt?: Date;

  notes?: string;
  outcomeNotes?: string;
  transparency?: 'opaque' | 'transparent';

  createdAt: Date;
  updatedAt: Date;
}

const GuestResponseSchema = new Schema({
  email: { type: String, required: true },
  status: {
    type: String,
    enum: ['pending', 'accepted', 'declined'],
    default: 'pending'
  },
  respondedAt: Date,
  googleCalendarEventId: String,
  guestName: String,
  guestPhone: String
}, { _id: false });

const AppointmentSmsNoticeSchema = new Schema(
  {
    status: { type: String, enum: APPOINTMENT_SMS_NOTICE_STATUSES, required: true },
    reason: { type: String, trim: true, maxlength: 300, default: null },
    forStartTime: { type: Date, required: true },
    messageId: { type: Schema.Types.ObjectId, ref: 'CommunicationMessage', default: null },
    providerMessageId: { type: String, trim: true, default: null },
    updatedAt: { type: Date, required: true },
  },
  { _id: false },
);

const AppointmentEmailNoticeSchema = new Schema(
  {
    status: { type: String, enum: ['not_sent'], required: true },
    emailType: { type: String, enum: APPOINTMENT_EMAIL_NOTICE_TYPES, required: true },
    reason: { type: String, trim: true, maxlength: 300, required: true },
    updatedAt: { type: Date, required: true },
  },
  { _id: false },
);

const CustomerBookingSchema = new Schema({
  firstName: { type: String, required: true, trim: true },
  lastName: { type: String, required: true, trim: true },
  email: { type: String, lowercase: true, trim: true, default: '' },
  phone: { type: String, trim: true, default: '' },
  isCustomerBooking: { type: Boolean, default: true },
  bookingHistory: {
    previousBookings: [{ type: Schema.Types.ObjectId, ref: 'Appointment' }],
    totalBookings: { type: Number, default: 0 },
    lastBookedAt: Date
  }
}, { _id: false });

const AppointmentSchema: Schema<IAppointment> = new Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    startTime: { type: Date, required: true, index: true },
    endTime: { type: Date, required: true },
    location: { type: String, trim: true },
    type: {
      type: String,
      default: 'in-person'
    },
    customTypeDetails: { type: String, trim: true },
    status: {
      type: String,
      enum: ['scheduled', 'confirmed', 'cancelled', 'completed', 'no-show'],
      default: 'scheduled',
      index: true
    },
    entryType: {
      type: String,
      enum: ['event', 'task', 'reminder', 'appointment'],
      default: 'appointment',
      required: true,
      index: true
    },
    organizationId: {
      type: String,
      required: true,
      index: true
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      refPath: 'createdByModel',
      required: true,
      index: true
    },
    createdByModel: {
      type: String,
      required: true,
      enum: ['User', 'CrmUser'],
      default: 'User'
    },
    participants: [{
      type: Schema.Types.ObjectId,
      refPath: 'participantModel'
    }],
    participantModel: {
      type: String,
      required: true,
      enum: ['User', 'CrmUser'],
      default: 'User'
    },
    guestEmails: [GuestResponseSchema],
    customerBooking: CustomerBookingSchema,
    customerMessagesOff: { type: Boolean },
    leadId: {
      type: Schema.Types.ObjectId,
      ref: 'Lead',
      index: true
    },
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'Conversation'
    },
    vehicleId: {
      type: Schema.Types.ObjectId,
      ref: 'Vehicle'
    },
    vehicleIds: [{
      type: Schema.Types.ObjectId,
      ref: 'Vehicle'
    }],
    quoteId: {
      type: Schema.Types.ObjectId,
      ref: 'Quote'
    },
    shipmentId: {
      type: Schema.Types.ObjectId,
      ref: 'Shipment'
    },
    reminderSent: { type: Boolean, default: false },
    reminderTime: { type: Date },
    reminderSentAt: { type: Date },
    dayBeforeReminderSentAt: { type: Date },
    confirmationRequestedAt: { type: Date },
    confirmedReplyAt: { type: Date },
    reminderSms: { type: AppointmentSmsNoticeSchema, default: undefined },
    rescheduleNotice: { type: AppointmentSmsNoticeSchema, default: undefined },
    customerEmailNotice: { type: AppointmentEmailNoticeSchema, default: undefined },
    noShowFollowUpSentAt: { type: Date },
    noShowFollowUpStatus: {
      type: String,
      enum: ['processing', 'sent', 'failed', 'skipped']
    },
    noShowFollowUpAttemptCount: { type: Number, default: 0 },
    noShowFollowUpLastAttemptAt: { type: Date },
    noShowFollowUpNextRetryAt: { type: Date },
    noShowFollowUpFailureReason: { type: String, trim: true, maxlength: 500 },
    reviewRequestSentAt: { type: Date },
    reviewRequestHeldAt: { type: Date },
    reviewRequestEmailHeldAt: { type: Date },
    reviewRequestStatus: {
      type: String,
      enum: ['processing', 'sent', 'failed', 'skipped']
    },
    reviewRequestAttemptCount: { type: Number, default: 0 },
    reviewRequestLastAttemptAt: { type: Date },
    reviewRequestNextRetryAt: { type: Date },
    reviewRequestFailureReason: { type: String, trim: true, maxlength: 500 },
    reviewRequestEmailSentAt: { type: Date },
    reviewRequestEmailStatus: {
      type: String,
      enum: ['processing', 'sent', 'failed', 'skipped']
    },
    reviewRequestEmailAttemptCount: { type: Number, default: 0 },
    reviewRequestEmailLastAttemptAt: { type: Date },
    reviewRequestEmailNextRetryAt: { type: Date },
    reviewRequestEmailFailureReason: { type: String, trim: true, maxlength: 500 },
    rescheduleAwaitingReplyAt: { type: Date },
    rescheduleStatedPreference: { type: String, trim: true, maxlength: 300 },
    statusHistory: [{
      from: { type: String, required: true },
      to: { type: String, required: true },
      changedAt: { type: Date, default: Date.now },
      changedBy: { type: String },
      actorName: { type: String, trim: true }
    }],
    salesperson: {
      type: new Schema({
        userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
        crmUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
        name: { type: String, trim: true, required: true },
      }, { _id: false }),
      default: null,
    },
    changeHistory: [{
      at: { type: Date, default: Date.now },
      byUserId: { type: String, default: null },
      byName: { type: String, trim: true, required: true },
      action: { type: String, enum: ['created', 'updated', 'cancelled', 'status', 'deleted'], required: true },
      changes: [{
        _id: false,
        field: { type: String, required: true },
        label: { type: String, required: true },
        from: { type: String },
        to: { type: String },
      }],
    }],
    googleCalendarEventId: String,
    externalRefs: {
      dealersCloud: {
        id: { type: String, trim: true },
        leadId: { type: String, trim: true },
        customerId: { type: String, trim: true },
        attendeeId: { type: String, trim: true },
      },
    },
    dealersCloudSync: {
      lastSyncedAt: Date,
      lastSyncedSuprahHash: { type: String, trim: true },
      lastSyncedDcHash: { type: String, trim: true },
      lastDirection: {
        type: String,
        enum: ['dc_to_suprah', 'suprah_to_dc', 'conflict_suprah_wins', 'linked', 'noop'],
      },
      lastError: { type: String, trim: true, maxlength: 500, default: null },
    },
    meetingLink: String,
    storeCode: { type: String, trim: true },
    meetingRoomCode: { type: String, trim: true },
    locationTyped: Boolean,
    carLocations: {
      type: [{
        _id: false,
        car: { type: String, trim: true, required: true },
        location: { type: String, trim: true, required: true },
      }],
      default: undefined,
    },
    syncedWithGoogleCalendar: { type: Boolean, default: false },
    lastSyncedAt: Date,
    notes: { type: String, trim: true },
    outcomeNotes: { type: String, trim: true },
    transparency: { type: String, enum: ['opaque', 'transparent'], default: 'opaque' }
  },
  {
    timestamps: true
  }
);

AppointmentSchema.index({ createdBy: 1, startTime: -1 });
AppointmentSchema.index({ participants: 1, startTime: -1 });
// The appointment lists and the same-time check also look for the salesperson,
// who can be saved under either of their accounts (2026-12-16).
AppointmentSchema.index({ 'salesperson.userId': 1, startTime: -1 });
AppointmentSchema.index({ 'salesperson.crmUserId': 1, startTime: -1 });
AppointmentSchema.index({ status: 1, startTime: 1 });
AppointmentSchema.index({ entryType: 1, startTime: 1 });
AppointmentSchema.index({ 'guestEmails.email': 1 });
AppointmentSchema.index({ 'customerBooking.email': 1 });
AppointmentSchema.index({ 'customerBooking.phone': 1 });
AppointmentSchema.index(
  { 'reminderSms.providerMessageId': 1 },
  { partialFilterExpression: { 'reminderSms.providerMessageId': { $type: 'string' } }, name: 'appointment_reminder_sms_provider_message' },
);
AppointmentSchema.index(
  { 'rescheduleNotice.providerMessageId': 1 },
  { partialFilterExpression: { 'rescheduleNotice.providerMessageId': { $type: 'string' } }, name: 'appointment_reschedule_sms_provider_message' },
);
AppointmentSchema.index({ 'customerBooking.firstName': 1, 'customerBooking.lastName': 1 });
AppointmentSchema.index({ 'customerBooking.isCustomerBooking': 1, startTime: -1 });
AppointmentSchema.index({ organizationId: 1, startTime: 1 });
AppointmentSchema.index({ organizationId: 1, createdAt: -1 });
AppointmentSchema.index(
  { organizationId: 1, 'externalRefs.dealersCloud.id': 1 },
  {
    unique: true,
    partialFilterExpression: { 'externalRefs.dealersCloud.id': { $type: 'string' } },
    name: 'appointment_org_dealerscloud_id_unique',
  },
);
AppointmentSchema.index(
  { organizationId: 1, 'externalRefs.dealersCloud.leadId': 1, startTime: 1 },
  { name: 'appointment_org_dealerscloud_lead_start' },
);

const Appointment = mongoose.model<IAppointment>('Appointment', AppointmentSchema);

export default Appointment;
