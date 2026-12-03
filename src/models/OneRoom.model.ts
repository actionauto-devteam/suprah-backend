/**
 * One Room (2026-12-04): one page where Leads & Appointments, Lot Techs and
 * Deal Desk follow a customer's visit together.
 *
 *  - OneRoomThread:   one chat per customer, plus the dealership's team chat.
 *  - OneRoomMessage:  staff messages and automatic updates. Internal only:
 *                     nothing here is ever sent to a customer or saved as a CRM note.
 *  - OneRoomPrepTask: one per appointment and vehicle.
 */
import mongoose, { Schema, Types } from 'mongoose';

const PersonSchema = new Schema({ id: { type: Schema.Types.ObjectId }, name: { type: String, trim: true } }, { _id: false });

export interface IOneRoomThread {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  /** Who the chat is about: `lead:<id>`, `customer:<id>`, `appointment:<id>`, or `team`. */
  keys: string[];
  name: string;
  /** Chats joined into this one, after the CRM found they're the same customer. */
  oldIds: Types.ObjectId[];
  lastActivityAt: Date;
  /** When each person last read the chat, by User id. */
  reads?: Record<string, Date>;
  createdAt: Date;
}

const ThreadSchema = new Schema<IOneRoomThread>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    keys: { type: [String], required: true },
    name: { type: String, trim: true, maxlength: 160, required: true },
    oldIds: { type: [Schema.Types.ObjectId], default: [] },
    lastActivityAt: { type: Date, default: Date.now },
    reads: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false },
);
ThreadSchema.index({ organizationId: 1, keys: 1 }, { unique: true });
ThreadSchema.index({ organizationId: 1, lastActivityAt: -1 });

export const ONE_ROOM_SUBJECTS = ['appointment', 'vehicle', 'transfer', 'deal'] as const;
export type OneRoomSubject = (typeof ONE_ROOM_SUBJECTS)[number];

/** The visit, car, transfer or deal a message is about. */
export interface IOneRoomAbout {
  type: OneRoomSubject;
  id: string;
  label?: string;
  at?: Date;
}

export interface IOneRoomMessage {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  threadId: Types.ObjectId;
  /** Automatic updates have no author. */
  author?: { id?: Types.ObjectId; name?: string };
  body: string;
  mentions: { id: Types.ObjectId; name: string }[];
  about?: IOneRoomAbout;
  /** Automatic updates only: the same update is never posted twice. */
  eventKey?: string;
  createdAt: Date;
}

const MessageSchema = new Schema<IOneRoomMessage>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    threadId: { type: Schema.Types.ObjectId, required: true },
    author: { type: PersonSchema },
    body: { type: String, trim: true, required: true, maxlength: 4000 },
    mentions: { type: [PersonSchema], default: [] },
    about: {
      type: new Schema(
        {
          type: { type: String, enum: ONE_ROOM_SUBJECTS, required: true },
          id: { type: String, required: true },
          label: { type: String, trim: true, maxlength: 200 },
          at: { type: Date },
        },
        { _id: false },
      ),
    },
    eventKey: { type: String },
  },
  { timestamps: true },
);
MessageSchema.index({ threadId: 1, _id: -1 });
MessageSchema.index({ eventKey: 1 }, { unique: true, partialFilterExpression: { eventKey: { $type: 'string' } } });

export interface IOneRoomPrepTask {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  threadId: Types.ObjectId;
  appointmentId: Types.ObjectId;
  vehicleId: Types.ObjectId;
  vehicleName: string;
  /** How Vehicle Transfers may name this car: its stock # and the last 6 of its VIN. */
  vehicleRefs: string[];
  startTime: Date;
  status: 'needed' | 'ready' | 'cancelled';
  readyAt?: Date;
  readyBy?: { id?: Types.ObjectId; name?: string };
}

const PrepTaskSchema = new Schema<IOneRoomPrepTask>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    threadId: { type: Schema.Types.ObjectId, required: true },
    appointmentId: { type: Schema.Types.ObjectId, required: true },
    vehicleId: { type: Schema.Types.ObjectId, required: true },
    vehicleName: { type: String, trim: true, maxlength: 200, required: true },
    vehicleRefs: { type: [String], default: [] },
    startTime: { type: Date, required: true },
    status: { type: String, enum: ['needed', 'ready', 'cancelled'], default: 'needed' },
    readyAt: { type: Date },
    readyBy: { type: PersonSchema },
  },
  { timestamps: true },
);
// One prep task per appointment and vehicle, whatever happens at the same time.
PrepTaskSchema.index({ organizationId: 1, appointmentId: 1, vehicleId: 1 }, { unique: true });
PrepTaskSchema.index({ organizationId: 1, startTime: 1 });

export const OneRoomThread =
  (mongoose.models.OneRoomThread as mongoose.Model<IOneRoomThread>) || mongoose.model<IOneRoomThread>('OneRoomThread', ThreadSchema);
export const OneRoomMessage =
  (mongoose.models.OneRoomMessage as mongoose.Model<IOneRoomMessage>) || mongoose.model<IOneRoomMessage>('OneRoomMessage', MessageSchema);
export const OneRoomPrepTask =
  (mongoose.models.OneRoomPrepTask as mongoose.Model<IOneRoomPrepTask>) || mongoose.model<IOneRoomPrepTask>('OneRoomPrepTask', PrepTaskSchema);
