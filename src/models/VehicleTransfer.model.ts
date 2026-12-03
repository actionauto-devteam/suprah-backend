/**
 * Vehicle Transfers — the "order line" for getting a car brought to a store.
 *
 * A salesperson requests a vehicle (last 6 of the VIN or the stock #, plus
 * where the keys are). It goes into line for a location (Orem, Lehi…). A lot
 * tech presses "Up next <location>", which takes the top request, tells the
 * rep someone is on it and starts the transfer clock. Done stops the clock.
 *
 * Times kept on every request:
 *   requestedAt → startedAt   = wait   (how long it sat in line)
 *   startedAt   → completedAt = transfer (how long the tech took)
 */
import mongoose, { Schema, Types } from 'mongoose';

export const TRANSFER_STATUSES = ['waiting', 'in_progress', 'done', 'cancelled'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

const PersonSchema = new Schema({ id: { type: Schema.Types.ObjectId }, name: { type: String, trim: true } }, { _id: false });

const HistorySchema = new Schema(
  {
    at: { type: Date, default: Date.now },
    action: { type: String, required: true }, // requested | started | released | done | cancelled | moved | urgent | edited
    actorId: { type: Schema.Types.ObjectId },
    actorName: { type: String },
    note: { type: String },
  },
  { _id: false },
);

export interface IVehicleTransfer extends mongoose.Document {
  organizationId: Types.ObjectId;
  number: number;
  vehicleRef: string;
  refType: 'vin' | 'stock';
  vehicleLabel?: string;
  keySource: string;
  /** Where the car is sitting right now (Orem, Lehi, Orem Overflow, Lehi Overflow/Ranch…). */
  vehicleLot?: string;
  locationKey: string;
  locationName: string;
  notes?: string;
  urgent: boolean;
  /** Lower goes first. Defaults to the request time, so the line is first-come-first-served. */
  priority: number;
  status: TransferStatus;
  requestedBy: { id?: Types.ObjectId; name?: string };
  tech?: { id?: Types.ObjectId; name?: string } | null;
  dealId?: Types.ObjectId;
  requestedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  cancelledAt?: Date;
  cancelReason?: string;
  history: { at: Date; action: string; actorId?: Types.ObjectId; actorName?: string; note?: string }[];
}

const VehicleTransferSchema = new Schema<IVehicleTransfer>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    number: { type: Number, required: true },
    vehicleRef: { type: String, required: true, trim: true, uppercase: true, maxlength: 17 },
    refType: { type: String, enum: ['vin', 'stock'], default: 'stock' },
    vehicleLabel: { type: String, trim: true, maxlength: 120 },
    keySource: { type: String, required: true, trim: true, maxlength: 80 },
    vehicleLot: { type: String, trim: true, maxlength: 80 },
    locationKey: { type: String, required: true, trim: true, lowercase: true, maxlength: 40 },
    locationName: { type: String, required: true, trim: true, maxlength: 60 },
    notes: { type: String, trim: true, maxlength: 500 },
    urgent: { type: Boolean, default: false },
    priority: { type: Number, required: true },
    status: { type: String, enum: TRANSFER_STATUSES, default: 'waiting', index: true },
    requestedBy: { type: PersonSchema, required: true },
    tech: { type: PersonSchema, default: null },
    dealId: { type: Schema.Types.ObjectId },
    requestedAt: { type: Date, default: Date.now },
    startedAt: { type: Date },
    completedAt: { type: Date },
    cancelledAt: { type: Date },
    cancelReason: { type: String, trim: true, maxlength: 300 },
    history: { type: [HistorySchema], default: [] },
  },
  { timestamps: true },
);

// the line for a location, in the order "Up next" takes it
VehicleTransferSchema.index({ organizationId: 1, status: 1, locationKey: 1, urgent: -1, priority: 1, requestedAt: 1 });
VehicleTransferSchema.index({ organizationId: 1, 'tech.id': 1, status: 1 });
VehicleTransferSchema.index({ organizationId: 1, completedAt: -1 });
VehicleTransferSchema.index({ organizationId: 1, number: 1 }, { unique: true });

export const VehicleTransfer =
  (mongoose.models.VehicleTransfer as mongoose.Model<IVehicleTransfer>) || mongoose.model<IVehicleTransfer>('VehicleTransfer', VehicleTransferSchema);

/* ───────────────────────── settings ───────────────────────── */

export interface ITransferLocation {
  key: string;
  name: string;
  active: boolean;
}

export interface IVehicleTransferSettings extends mongoose.Document {
  organizationId: Types.ObjectId;
  locations: ITransferLocation[];
  techIds: Types.ObjectId[];
  managerIds: Types.ObjectId[];
  keySources: string[];
  /** Quick picks for "Where's the car now?" */
  vehicleLots: string[];
  /** Coaching targets, in minutes. Times over these show amber, then red at 2×. */
  targetWaitMinutes: number;
  targetTransferMinutes: number;
}

const LocationSchema = new Schema<ITransferLocation>(
  {
    key: { type: String, required: true, trim: true, lowercase: true, maxlength: 40 },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    active: { type: Boolean, default: true },
  },
  { _id: false },
);

export const DEFAULT_TRANSFER_LOCATIONS: ITransferLocation[] = [
  { key: 'orem', name: 'Orem', active: true },
  { key: 'lehi', name: 'Lehi', active: true },
];
export const DEFAULT_KEY_SOURCES = ['Key kiosk', 'Key board', 'Lot tech has keys', 'Sales desk', 'Service'];
export const DEFAULT_VEHICLE_LOTS = ['Orem', 'Lehi', 'Orem Overflow', 'Lehi Overflow/Ranch'];

const VehicleTransferSettingsSchema = new Schema<IVehicleTransferSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, unique: true },
    locations: { type: [LocationSchema], default: () => DEFAULT_TRANSFER_LOCATIONS.map((l) => ({ ...l })) },
    techIds: { type: [Schema.Types.ObjectId], default: [] },
    managerIds: { type: [Schema.Types.ObjectId], default: [] },
    keySources: { type: [String], default: () => [...DEFAULT_KEY_SOURCES] },
    vehicleLots: { type: [String], default: () => [...DEFAULT_VEHICLE_LOTS] },
    targetWaitMinutes: { type: Number, default: 10, min: 1, max: 240 },
    targetTransferMinutes: { type: Number, default: 15, min: 1, max: 240 },
  },
  { timestamps: true },
);

export const VehicleTransferSettings =
  (mongoose.models.VehicleTransferSettings as mongoose.Model<IVehicleTransferSettings>) ||
  mongoose.model<IVehicleTransferSettings>('VehicleTransferSettings', VehicleTransferSettingsSchema);

const CounterSchema = new Schema({ organizationId: { type: Schema.Types.ObjectId, unique: true }, seq: { type: Number, default: 0 } });
const VehicleTransferCounter =
  (mongoose.models.VehicleTransferCounter as mongoose.Model<{ organizationId: Types.ObjectId; seq: number }>) ||
  mongoose.model('VehicleTransferCounter', CounterSchema);

export async function nextTransferNumber(organizationId: Types.ObjectId | string): Promise<number> {
  const doc = await VehicleTransferCounter.findOneAndUpdate({ organizationId }, { $inc: { seq: 1 } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
  return (doc as any).seq;
}

/* ───────────────────────── notes board ───────────────────────── */

export const TRANSFER_NOTE_KINDS = ['note', 'message', 'disclosure'] as const;
export type TransferNoteKind = (typeof TRANSFER_NOTE_KINDS)[number];

export interface ITransferNote extends mongoose.Document {
  organizationId: Types.ObjectId;
  /** Set when the note is about one transfer; empty = the shared board. */
  transferId?: Types.ObjectId | null;
  kind: TransferNoteKind;
  body: string;
  pinned: boolean;
  locationKey?: string | null;
  author: { id?: Types.ObjectId; name?: string };
  editedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const TransferNoteSchema = new Schema<ITransferNote>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    transferId: { type: Schema.Types.ObjectId, default: null, index: true },
    kind: { type: String, enum: TRANSFER_NOTE_KINDS, default: 'note' },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    pinned: { type: Boolean, default: false },
    locationKey: { type: String, trim: true, lowercase: true, maxlength: 40, default: null },
    author: { type: PersonSchema, required: true },
    editedAt: { type: Date },
  },
  { timestamps: true },
);
TransferNoteSchema.index({ organizationId: 1, transferId: 1, pinned: -1, createdAt: -1 });

export const TransferNote =
  (mongoose.models.TransferNote as mongoose.Model<ITransferNote>) || mongoose.model<ITransferNote>('TransferNote', TransferNoteSchema);
