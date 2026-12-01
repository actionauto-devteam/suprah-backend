import mongoose, { Schema, Document, Model } from "mongoose";
import { businessDateCompactKey } from "../utils/businessDate";
import {
  CONDITION_AREAS,
  CONDITION_DAMAGE_TYPES,
  CONDITION_STOPS,
  SIGNATURE_DATA_URL_MAX_LENGTH,
} from "../constants/conditionReport";
import {
  LOAD_CANCELLATION_NOTE_MAX,
  LOAD_CANCELLATION_REASONS,
  type LoadCancellationReason,
} from "../constants/loadCancellation";

export type LoadStatus =
  | "Draft"
  | "Posted"
  | "Assigned"
  | "Accepted"
  | "Picked Up"
  | "In-Transit"
  | "Delivered"
  | "Cancelled";

/** Who pays for a load's shipping and how (2026-11-25 decisions). */
export interface ILoadBilling {
  /** A customer (every load made from a quote) or the dealership itself. Unset when settled outside Suprah. */
  billTo?: "customer" | "dealership";
  /**
   * SuprahPay invoice, or cash the customer hands the driver on delivery (COD).
   * "cop" (cash at pickup) is only on loads saved while testing, before
   * 2026-11-26, and is treated as cash on delivery.
   */
  method?: "suprahpay" | "cod" | "cop";
  customerName?: string;
  customerEmail?: string;
  /** What the customer pays for shipping (the quote price, or what staff entered). */
  shippingPrice?: number;
  /**
   * A car sold to the person receiving it (2026-11-26): its price and sales
   * tax rate. The dealership sends that customer an automatic SuprahPay
   * invoice for it (vehicleInvoiceId).
   */
  vehiclePrice?: number;
  vehicleTaxRate?: number;
  vehicleInvoiceId?: mongoose.Types.ObjectId;
  /** Pricing was skipped: settled outside Suprah, the staff pay the driver directly. */
  outside?: boolean;
  /** The current automatic SuprahPay invoice for this load. */
  invoiceId?: mongoose.Types.ObjectId;
  /** Cash on delivery: the driver confirmed the cash (settles it), or said they weren't paid. */
  cashConfirmedAt?: Date;
  cashNotReceivedAt?: Date;
  /** Cash on delivery: the customer confirmed paying the driver. */
  cashCustomerConfirmedAt?: Date;
  decidedAt?: Date;
  decidedBy?: mongoose.Types.ObjectId;
}

export interface ILoad extends Document {
  _id: mongoose.Types.ObjectId;
  organizationId: string;
  orgId?: mongoose.Types.ObjectId;
  createdBy?: mongoose.Types.ObjectId;
  /** Set when the load was converted from a quote — referral.service
   *  resolves referral credit through this link. */
  quoteId?: mongoose.Types.ObjectId;
  /** Asked in Create Managed Load: the car is sold to the person receiving
   *  it, so it's marked Sold at delivery (see inventoryStatusAtDelivery). */
  soldOnDelivery?: boolean;
  loadNumber: string;
  postType: "load-board" | "assign-carrier";
  status: LoadStatus;
  pickupLocation: Record<string, any>;
  deliveryLocation: Record<string, any>;
  vehicles: Array<Record<string, any>>;
  trailerType: string;
  dates?: Record<string, any>;
  pricing: Record<string, any>;
  additionalInfo?: Record<string, any>;
  contract?: Record<string, any>;
  driverContract?: Record<string, any>;
  assignedDriverId?: mongoose.Types.ObjectId;
  /** Dispatcher currently responsible for this driver assignment. */
  dispatchOwnerId?: mongoose.Types.ObjectId;
  /**
   * SHA-256 of the driver-facing material load terms at the moment Dispatch
   * assigned/reassigned the driver. Used to prevent stale acceptance.
   */
  assignmentMaterialFingerprint?: string;
  assignmentReconfirmedAt?: Date;
  assignmentReconfirmedBy?: mongoose.Types.ObjectId;
  /** Compatibility overrides explicitly confirmed by Dispatch at assignment. */
  assignmentCompatibilityOverrides?: {
    overrideAvailability: boolean;
    overrideCapacity: boolean;
  };
  /**
   * Internal durable lifecycle side effects. Stored with the Load so the state
   * transition and its follow-up work are committed in one document write.
   * This field is query-hidden and must never be returned through APIs.
   */
  lifecycleOutbox?: Array<{
    eventId: string;
    kind: string;
    payload: Record<string, any>;
    createdAt: Date;
    nextAttemptAt: Date;
    attempts: number;
    processedAt?: Date;
    deadLetteredAt?: Date;
    lockToken?: string;
    lockedUntil?: Date;
    lastError?: string;
  }>;
  /** True while lifecycleOutbox holds undelivered events (worker claim index). */
  lifecycleOutboxPending?: boolean;
  /** The dispatcher's Google Calendar events for this load (query-hidden, internal). */
  calendarSync?: {
    crmUserId?: mongoose.Types.ObjectId;
    events: Array<{ kind: "pickup" | "delivery"; eventId: string }>;
    fingerprint?: string;
    syncedAt?: Date;
  };
  calendarSyncLockedUntil?: Date | null;
  /** Set while a driver payout for this load is being sent. */
  payoutClaimedAt?: Date | null;
  /**
   * Who pays for this load's shipping, and how (SuprahPay, 2026-11-25). Set
   * when the load is made, or for older loads the first time the driver is
   * paid. See services/loadBilling.service.
   */
  billing?: ILoadBilling;
  assignmentHistory?: Array<Record<string, any>>;
  gpsGapEvents?: Array<{ step: string; recordedAt: Date; lastGpsAt?: Date | null }>;
  driverAmendments: Array<{
    _id: mongoose.Types.ObjectId;
    driverId: mongoose.Types.ObjectId;
    createdBy: mongoose.Types.ObjectId;
    createdAt: Date;
    loadStatusAtChange: LoadStatus;
    materialVersionBefore: string;
    materialVersionAfter: string;
    changes: Array<{
      field: string;
      label: string;
      before: string;
      after: string;
    }>;
    status: "pending" | "acknowledged" | "informational";
    acknowledgedAt?: Date;
    acknowledgedBy?: mongoose.Types.ObjectId;
    seenAt?: Date;
  }>;
  driverRequests: Array<{
    driverId: mongoose.Types.ObjectId;
    requestedAt: Date;
    note?: string;
    signature?: {
      signedAt?: Date;
      signerName?: string;
      signatureDataUrl?: string;
    };
  }>;
  notes: Array<{ text: string; author: mongoose.Types.ObjectId; date: Date }>;
  proofOfDelivery?: Record<string, any>;
  proofOfPickup?: Record<string, any>;
  assignedAt?: Date;
  acceptedAt?: Date;
  pickedUpAt?: Date;
  inTransitAt?: Date;
  deliveredAt?: Date;
  /** "I've arrived" taps, with the driver who tapped (see the schema). */
  arrivals?: {
    pickup?: { at?: Date; driverId?: mongoose.Types.ObjectId };
    delivery?: { at?: Date; driverId?: mongoose.Types.ObjectId };
  };
  /** Driver's vehicle condition reports (see conditionReportSchema). */
  conditionReports?: Array<{
    _id: mongoose.Types.ObjectId;
    stop: "pickup" | "delivery";
    vehicleIndex: number;
    driverId: mongoose.Types.ObjectId;
    driverName?: string;
    /** area: the damaged part the photo shows, when the driver picked one (optional). */
    photos: Array<{ _id: mongoose.Types.ObjectId; key: string; uploadedAt?: Date; area?: string }>;
    damageAreas: string[];
    damageTypes: string[];
    note?: string;
    updatedAt?: Date;
  }>;
  /** The customer's signature at delivery, taken on the driver's phone. */
  deliverySignature?: {
    signerName: string;
    signatureDataUrl: string;
    signedAt: Date;
    driverId: mongoose.Types.ObjectId;
    driverName?: string;
  };
  deliveryOverride?: Record<string, any>;
  /** Set when staff cancelled the load before pickup (see the schema). */
  cancellation?: {
    reason: LoadCancellationReason;
    note?: string;
    by: mongoose.Types.ObjectId;
    byName?: string;
    at: Date;
    previousStatus?: string;
    driverId?: mongoose.Types.ObjectId;
    driverName?: string;
  };
  /** When drivers were told this load is on the board (once per load). */
  boardAlertSentAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const locationSchema = new Schema(
  {
    name: { type: String, trim: true, default: "" },
    address: { type: String, trim: true, required: true },
    city: { type: String, trim: true, required: true },
    state: { type: String, trim: true, required: true },
    zip: { type: String, trim: true, required: true },
    // ── NEW: LocationFields additions ──
    // Mirrored in validations/load.validation.ts (zod locationBlockSchema);
    // both layers must know these fields or they're silently dropped.
    country: { type: String, trim: true, uppercase: true, maxlength: 3, default: "" },
    phone: { type: String, trim: true, default: "" },
    phoneExt: { type: String, trim: true, maxlength: 6, default: "" },
    email: { type: String, trim: true, default: "" },
    contactName: { type: String, trim: true, default: "" },
    locationType: {
      type: String,
      enum: ["dealership", "auction", "residence", "business", "port", "other"],
      default: undefined,
    },
    notes: { type: String, trim: true, maxlength: 1000, default: "" },
    // Exact spot picked on the map in Create Load (Mirrored in
    // validations/load.validation.ts). Driver navigation and the existing
    // distance-to-pickup code (driverRouteMatching, driverDirectory) use it
    // when present; loads without it keep using the address and ZIP.
    coordinates: {
      type: new Schema(
        {
          lat: { type: Number, required: true, min: -90, max: 90 },
          lng: { type: Number, required: true, min: -180, max: 180 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Google's place ID when the spot came from the map search unchanged.
    placeId: { type: String, trim: true, maxlength: 300, default: undefined },
    // "address" when the server found the spot from the typed street address
    // (2026-12-01, services/loadStopPoint), not a pin the dispatcher placed.
    // Set only by the server; the load form never sends it.
    coordinatesSource: { type: String, enum: ["address"], default: undefined },
  },
  { _id: false },
);

const loadVehicleSchema = new Schema(
  {
    vehicleId: { type: Schema.Types.ObjectId, ref: "Vehicle", default: undefined },
    vin: { type: String, trim: true, uppercase: true, maxlength: 17 },
    year: { type: Number, min: 1900, max: 2100 },
    make: { type: String, trim: true, default: "" },
    model: { type: String, trim: true, default: "" },
    color: { type: String, trim: true, default: "" },
    condition: {
      type: String,
      enum: ["Operable", "Inoperable"],
      default: "Operable",
    },
    // ── Inspect step: per-vehicle condition photo (or a photo of a QR/tag) ──
    inspectionPhotoUrl: { type: String, default: "" },
  },
  { _id: false },
);

// ── "Make it Available Load" request queue ──
// Drivers request a Posted, unassigned load from their account; the
// dispatcher approves or rejects from the Transportation page.
const driverRequestSchema = new Schema(
  {
    driverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    requestedAt: { type: Date, default: Date.now },
    note: { type: String, trim: true, maxlength: 500, default: "" },
    // The requester's own contract signature. It moves to the load-level
    // driverContract only if this request is approved. The image is excluded
    // from normal queries so load lists don't carry every requester's image.
    signature: {
      signedAt: { type: Date },
      signerName: { type: String, trim: true, maxlength: 160 },
      signatureDataUrl: { type: String, maxlength: 200_000, select: false },
    },
  },
  { _id: false },
);

const loadLifecycleOutboxEventSchema = new Schema(
  {
    eventId: { type: String, required: true, trim: true },
    kind: {
      type: String,
      required: true,
      enum: [
        "load_sync",
        "user_notification",
        "org_admin_notification",
        "activity",
        "dispatch_chat_system",
        "release_request_resolution",
        "inventory_status",
      ],
    },
    payload: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true, default: Date.now },
    nextAttemptAt: { type: Date, required: true, default: Date.now },
    attempts: { type: Number, required: true, default: 0, min: 0 },
    processedAt: { type: Date },
    // Set when an event can never succeed (invalid type, missing recipient) or
    // exhausted its retries. Dead-lettered events are never claimed again.
    deadLetteredAt: { type: Date },
    lockToken: { type: String, trim: true },
    lockedUntil: { type: Date },
    lastError: { type: String, maxlength: 1200 },
  },
  { _id: true },
);

const loadDriverAmendmentSchema = new Schema(
  {
    driverId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    createdAt: { type: Date, default: Date.now, required: true },
    loadStatusAtChange: {
      type: String,
      enum: ["Assigned", "Accepted", "Picked Up", "In-Transit"],
      required: true,
    },
    materialVersionBefore: { type: String, required: true, maxlength: 64 },
    materialVersionAfter: { type: String, required: true, maxlength: 64 },
    changes: {
      type: [
        new Schema(
          {
            field: { type: String, required: true, maxlength: 80 },
            label: { type: String, required: true, maxlength: 120 },
            before: { type: String, required: true, maxlength: 12000 },
            after: { type: String, required: true, maxlength: 12000 },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    // pending: the driver must acknowledge before continuing.
    // informational: recorded for the driver's change history only (the load
    // was still Assigned; Dispatch reconfirms instead). Never blocks anything.
    status: {
      type: String,
      enum: ["pending", "acknowledged", "informational"],
      default: "pending",
      required: true,
    },
    acknowledgedAt: { type: Date },
    acknowledgedBy: { type: Schema.Types.ObjectId, ref: "User" },
    // When the driver opened the change history after this change.
    seenAt: { type: Date },
  },
  { _id: true },
);

/**
 * One entry per driver who left this load through Reassign, Remove or Cancel.
 * Keeps that driver's evidence (pickup/delivery photos, contract signature)
 * and lifecycle times instead of deleting them, so the dispatchers involved
 * can review who had the load and when.
 */
const loadAssignmentHistorySchema = new Schema(
  {
    driverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    dispatchOwnerId: { type: Schema.Types.ObjectId, ref: "User" },
    statusAtEnd: { type: String, required: true, maxlength: 40 },
    endReason: { type: String, enum: ["reassigned", "removed", "cancelled"], required: true },
    endedAt: { type: Date, required: true },
    endedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    replacementDriverId: { type: Schema.Types.ObjectId, ref: "User" },
    assignedAt: { type: Date },
    acceptedAt: { type: Date },
    pickedUpAt: { type: Date },
    inTransitAt: { type: Date },
    proofOfPickup: {
      imageUrl: { type: String },
      submittedAt: { type: Date },
      note: { type: String, maxlength: 2000 },
    },
    proofOfDelivery: {
      imageUrl: { type: String },
      submittedAt: { type: Date },
      note: { type: String, maxlength: 2000 },
    },
    driverContract: {
      signedAt: { type: Date },
      signerName: { type: String, maxlength: 160 },
      signatureDataUrl: { type: String, maxlength: 200_000 },
    },
  },
  { _id: true },
);

// One vehicle's condition at one stop, as recorded by the assigned driver:
// photos (private storage keys, signed when shown), the damaged areas tapped
// on the outline, the kinds of damage, and a note. Kept with the driver, so
// a reassigned load's new driver starts their own report.
const conditionReportSchema = new Schema(
  {
    stop: { type: String, enum: CONDITION_STOPS, required: true },
    vehicleIndex: { type: Number, min: 0, max: 19, required: true },
    driverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    driverName: { type: String, trim: true, maxlength: 200 },
    photos: {
      type: [
        new Schema(
          {
            key: { type: String, required: true },
            uploadedAt: { type: Date, default: Date.now },
            // The damaged part this photo shows, when the driver chose one.
            area: { type: String, enum: CONDITION_AREAS },
          },
          { _id: true },
        ),
      ],
      default: [],
    },
    damageAreas: { type: [{ type: String, enum: CONDITION_AREAS }], default: [] },
    damageTypes: { type: [{ type: String, enum: CONDITION_DAMAGE_TYPES }], default: [] },
    note: { type: String, trim: true, maxlength: 1000, default: "" },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const loadSchema = new Schema<ILoad>(
  {
    organizationId: { type: String, required: true, index: true },
    orgId: { type: Schema.Types.ObjectId, ref: "Organization" },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    quoteId: { type: Schema.Types.ObjectId, ref: "Quote", index: true, sparse: true },
    soldOnDelivery: { type: Boolean, default: undefined },
    // Unique per organization (see compound index below). The daily counter is
    // per organization, so a global unique index made the second org to post
    // on a given day collide with the first org's LD-YYYYMMDD-### numbers.
    loadNumber: { type: String },
    postType: {
      type: String,
      enum: ["load-board", "assign-carrier"],
      required: true,
    },
    status: {
      type: String,
      enum: [
        "Draft",
        "Posted",
        "Assigned",
        "Accepted",
        "Picked Up",
        "In-Transit",
        "Delivered",
        "Cancelled",
      ],
      default: "Posted",
      index: true,
    },
    pickupLocation: { type: locationSchema, required: true },
    deliveryLocation: { type: locationSchema, required: true },
    // Platform limit of 20 is enforced in validation + controller; the
    // schema-level ceiling is a final backstop.
    vehicles: {
      type: [loadVehicleSchema],
      validate: {
        validator: (v: unknown[]) => Array.isArray(v) && v.length >= 1 && v.length <= 20,
        message: "A load must include between 1 and 20 vehicles",
      },
    },
    trailerType: { type: String, required: true },
    dates: {
      firstAvailable: { type: Date },
      pickupDeadline: { type: Date },
      deliveryDeadline: { type: Date },
      notes: { type: String, trim: true, maxlength: 1000, default: "" },
    },
    pricing: {
      miles: { type: Number, min: 0 },
      estimatedRate: { type: Number, min: 0 },
      // ── NEW: dispatcher's $/mi rate from Create Load ──
      // Optional; absent on loads created before this field existed and on
      // loads where carrier pay was typed directly without a rate estimate.
      pricePerMile: { type: Number, min: 0 },
      carrierPayAmount: { type: Number, min: 0 },
      copCodAmount: { type: Number, min: 0, default: 0 },
      balanceAmount: { type: Number },
      // Missing/true keeps legacy behavior. false means Dispatch intentionally
      // skipped pricing for this load; financial values are treated as absent.
      isPricingEnabled: { type: Boolean, default: true },
      // Missing/true keeps legacy behavior; false redacts compensation from
      // driver-facing endpoints while staff continue to see the stored amount.
      isVisibleToDriver: { type: Boolean, default: true },
    },
    additionalInfo: {
      visibility: { type: String, enum: ["public", "private"], default: "public" },
      notes: { type: String, trim: true, maxlength: 4000, default: "" },
      instructions: { type: String, trim: true, maxlength: 4000, default: "" },
      referenceNumber: { type: String, trim: true, maxlength: 120, default: "" },
    },
    contract: {
      agreedToTerms: { type: Boolean, default: false },
      signedAt: { type: Date },
      // ── SignaturePad e-signature ──
      signatureDataUrl: { type: String, maxlength: 200_000, default: null },
      signerName: { type: String, trim: true, maxlength: 160, default: "" },
    },
    // ── Driver's own signature — separate from the dispatcher's `contract`
    // above. Signed at accept-time (Assigned loads) or request-time
    // (Posted/board loads) in driverTracking.controller.ts. ──
    driverContract: {
      agreedToTerms: { type: Boolean, default: false },
      signedAt: { type: Date },
      signatureDataUrl: { type: String, maxlength: 200_000, default: null },
      signerName: { type: String, trim: true, maxlength: 160, default: "" },
    },
    assignedDriverId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    // Dispatcher responsible for the current driver assignment. GPS safety
    // alerts use this explicit ownership instead of broadcasting to all staff.
    dispatchOwnerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Integrity metadata for Driver acceptance. These values are internal and
    // are stripped from driver-facing DTOs by driverTracking.controller.ts.
    assignmentMaterialFingerprint: {
      type: String,
      trim: true,
      maxlength: 64,
      default: null,
    },
    assignmentReconfirmedAt: { type: Date },
    assignmentReconfirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
    assignmentCompatibilityOverrides: {
      overrideAvailability: { type: Boolean, default: false },
      overrideCapacity: { type: Boolean, default: false },
    },
    // Internal durable side-effect queue. select:false prevents event payloads,
    // recipient IDs and retry metadata from leaking through ordinary Load APIs.
    lifecycleOutbox: {
      type: [loadLifecycleOutboxEventSchema],
      default: [],
      select: false,
    },
    // Maintained by loadLifecycleOutbox.service so the worker can find loads
    // with undelivered events through a small partial index instead of
    // scanning every Load.
    lifecycleOutboxPending: { type: Boolean, select: false },
    // The dispatcher's Google Calendar events for this load's pickup window and
    // delivery deadline (calendarShipments.service). Internal, never in APIs.
    calendarSync: {
      type: new Schema(
        {
          crmUserId: { type: Schema.Types.ObjectId, ref: "CrmUser" },
          events: {
            type: [
              new Schema(
                { kind: { type: String, enum: ["pickup", "delivery"], required: true }, eventId: { type: String, required: true } },
                { _id: false },
              ),
            ],
            default: [],
          },
          fingerprint: { type: String, default: "" },
          syncedAt: { type: Date },
        },
        { _id: false },
      ),
      default: undefined,
      select: false,
    },
    // Held while one server writes this load's Google events, so two never do.
    calendarSyncLockedUntil: { type: Date, select: false },
    // Set while a driver payout for this load is being sent (driverPayout.controller).
    payoutClaimedAt: { type: Date, select: false },
    // Who pays for shipping (2026-11-25). The customer's name and email and
    // the shipping price are left out unless a query names them, so drivers'
    // load screens never get them (the price would show Suprah's share).
    billing: {
      billTo: { type: String, enum: ["customer", "dealership"] },
      // "cop" stays readable for loads saved while testing; new loads are "suprahpay" or "cod".
      method: { type: String, enum: ["suprahpay", "cod", "cop"] },
      customerName: { type: String, trim: true, maxlength: 200, select: false },
      customerEmail: { type: String, trim: true, lowercase: true, maxlength: 254, select: false },
      shippingPrice: { type: Number, min: 0, select: false },
      // A car sold to the receiver (2026-11-26): what they pay the dealership for it.
      vehiclePrice: { type: Number, min: 0, select: false },
      vehicleTaxRate: { type: Number, min: 0, max: 100, select: false },
      vehicleInvoiceId: { type: Schema.Types.ObjectId, ref: "Payment" },
      outside: { type: Boolean },
      invoiceId: { type: Schema.Types.ObjectId, ref: "Payment" },
      cashConfirmedAt: { type: Date },
      cashNotReceivedAt: { type: Date },
      cashCustomerConfirmedAt: { type: Date },
      decidedAt: { type: Date },
      decidedBy: { type: Schema.Types.ObjectId, ref: "User" },
    },
    // Material edits made after the driver has accepted are recorded in the
    // same Load document as the edit itself. This keeps the edit + amendment
    // requirement atomic without requiring Mongo multi-document transactions.
    driverAmendments: { type: [loadDriverAmendmentSchema], default: [] },
    // Excluded from normal reads (images and signatures); served only by the
    // Driver Tracker assignment-history endpoint.
    assignmentHistory: { type: [loadAssignmentHistorySchema], default: [], select: false },
    // Driver steps (pickup, start route, delivery) taken while GPS was required
    // but no location had been shared in the last 10 minutes.
    gpsGapEvents: {
      type: [
        new Schema(
          {
            step: { type: String, enum: ["picked_up", "in_transit", "delivered"], required: true },
            recordedAt: { type: Date, required: true },
            lastGpsAt: { type: Date, default: null },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    driverRequests: { type: [driverRequestSchema], default: [] },
    notes: [
      {
        text: { type: String, trim: true, maxlength: 4000 },
        author: { type: Schema.Types.ObjectId, ref: "User" },
        date: { type: Date, default: Date.now },
      },
    ],
    proofOfDelivery: {
      imageUrl: { type: String },
      submittedAt: { type: Date },
      note: { type: String, trim: true, maxlength: 2000 },
      submittedTo: { type: Schema.Types.ObjectId, ref: "User" },
      // Driver who uploaded this proof. Delivery can only be completed with
      // the current assigned driver's own proof (legacy proof has none).
      submittedBy: { type: Schema.Types.ObjectId, ref: "User" },
      confirmedAt: { type: Date },
      confirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
    },
    proofOfPickup: {
      imageUrl: { type: String },
      submittedAt: { type: Date },
      note: { type: String, trim: true, maxlength: 2000 },
      submittedBy: { type: Schema.Types.ObjectId, ref: "User" },
    },
    // ── Lifecycle timestamps written by driver-tracking transitions ──
    assignedAt: { type: Date },
    acceptedAt: { type: Date },
    pickedUpAt: { type: Date },
    inTransitAt: { type: Date },
    deliveredAt: { type: Date },
    // When the assigned driver said they arrived at each stop, so Dispatch can
    // see how long they waited before pickup or delivery. Kept with the
    // driver who tapped: after a reassignment, an earlier driver's arrival
    // no longer counts and the new driver starts fresh.
    arrivals: {
      pickup: {
        at: { type: Date },
        driverId: { type: Schema.Types.ObjectId, ref: "User" },
      },
      delivery: {
        at: { type: Date },
        driverId: { type: Schema.Types.ObjectId, ref: "User" },
      },
    },
    conditionReports: { type: [conditionReportSchema], default: undefined },
    // Set when drivers who can request this load were told it's on the board
    // (newLoadAlert.service), so each load is announced only once.
    boardAlertSentAt: { type: Date, select: false },
    deliverySignature: {
      type: new Schema(
        {
          signerName: { type: String, trim: true, maxlength: 200, required: true },
          signatureDataUrl: { type: String, maxlength: SIGNATURE_DATA_URL_MAX_LENGTH, required: true },
          signedAt: { type: Date, required: true },
          driverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
          driverName: { type: String, trim: true, maxlength: 200 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Set when Dispatch marked the load Delivered instead of the driver
    // (markLoadDeliveredByDispatch): who, when, why and from which status.
    deliveryOverride: {
      type: new Schema(
        {
          by: { type: Schema.Types.ObjectId, ref: "User", required: true },
          byName: { type: String, trim: true, maxlength: 200 },
          at: { type: Date, required: true },
          reason: { type: String, trim: true, maxlength: 500, required: true },
          previousStatus: { type: String, trim: true, maxlength: 40 },
          proofAdded: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Set when staff cancelled the load before pickup (cancelLoad in
    // driverTracking.controller): why, who, when, from which status, and the
    // driver who had it. A cancelled load stays as a read-only record.
    cancellation: {
      type: new Schema(
        {
          reason: { type: String, enum: LOAD_CANCELLATION_REASONS, required: true },
          note: { type: String, trim: true, maxlength: LOAD_CANCELLATION_NOTE_MAX },
          by: { type: Schema.Types.ObjectId, ref: "User", required: true },
          byName: { type: String, trim: true, maxlength: 200 },
          at: { type: Date, required: true },
          previousStatus: { type: String, trim: true, maxlength: 40 },
          driverId: { type: Schema.Types.ObjectId, ref: "User" },
          driverName: { type: String, trim: true, maxlength: 200 },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  { timestamps: true },
);

// ── Indexes ──
loadSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
// A customer's COP/COD loads to confirm on My Shipments (2026-11-25).
loadSchema.index({ "billing.customerEmail": 1, "billing.method": 1 }, { sparse: true });
loadSchema.index({ organizationId: 1, assignedDriverId: 1, status: 1 });
// A driver's loads across every organization (shared driver pool), for
// example the trip they're on or their latest delivery.
loadSchema.index({ assignedDriverId: 1, status: 1, deliveredAt: -1 });
loadSchema.index(
  { organizationId: 1, loadNumber: 1 },
  {
    unique: true,
    name: "organizationId_1_loadNumber_1",
    partialFilterExpression: { loadNumber: { $type: "string" } },
  },
);
loadSchema.index(
  { lifecycleOutboxPending: 1 },
  {
    name: "lifecycleOutboxPending_1",
    partialFilterExpression: { lifecycleOutboxPending: true },
  },
);
loadSchema.index({
  loadNumber: "text",
  "pickupLocation.city": "text",
  "deliveryLocation.city": "text",
  "vehicles.vin": "text",
  "vehicles.make": "text",
  "vehicles.model": "text",
});

// ── Daily load-number counter: LD-YYYYMMDD-### per org per day ──
const loadCounterSchema = new Schema(
  { _id: String, seq: { type: Number, default: 0 } },
  { versionKey: false },
);
const LoadCounter =
  (mongoose.models.LoadCounter as Model<any>) ||
  mongoose.model("LoadCounter", loadCounterSchema);

loadSchema.pre("validate", async function (this: ILoad, next: (err?: Error) => void) {
  try {
    if (this.isNew && !this.loadNumber) {
      // Transportation business calendar, not the API server's timezone.
      const yyyymmdd = businessDateCompactKey(new Date());
      const counter = await LoadCounter.findOneAndUpdate(
        { _id: `load-${this.organizationId}-${yyyymmdd}` },
        { $inc: { seq: 1 } },
        { new: true, upsert: true },
      );
      this.loadNumber = `LD-${yyyymmdd}-${String(counter.seq).padStart(3, "0")}`;
    }
    next();
  } catch (err) {
    next(err as Error);
  }
});

// ── Balance auto-computation ──
// NOTE: pre("save") does NOT run on findOneAndUpdate — controllers that
// update pricing via $set (see updateLoad) recompute balanceAmount
// explicitly. This hook covers document-style saves.
loadSchema.pre("save", function (this: ILoad, next: (err?: Error) => void) {
  const p: any = this.pricing ?? {};
  if (typeof p.carrierPayAmount === "number") {
    if (this.postType === "load-board") {
      const cod = p.copCodAmount ?? 0;
      p.balanceAmount = p.carrierPayAmount - cod;
    }
    // Assign Carrier intentionally has no derived balance. Existing historical
    // values are left untouched, while new direct-assignment loads do not
    // synthesize a second compensation value.
    this.pricing = p;
  }
  next();
});

const Load: Model<ILoad> = mongoose.model<ILoad>("Load", loadSchema);
export default Load;