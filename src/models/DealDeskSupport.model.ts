/**
 * Deal Desk supporting collections: settings, lenders, FM presence,
 * deal thread messages, audit events, and the per-org deal number counter.
 */
import mongoose, { Schema, Document, Types } from 'mongoose';
import { DEFAULT_ACCEPT_WINDOW_SECONDS, DEFAULT_SLA_MINUTES } from '../services/dealDesk/constants';

/* ───────────────────────── Settings ───────────────────────── */

export interface IDealDeskSettings extends Document {
  organizationId: Types.ObjectId;
  reviewerIds: Types.ObjectId[];
  financeManagerIds: Types.ObjectId[];
  managerIds: Types.ObjectId[];
  acceptWindowSeconds: number;
  maxRoundsBeforeEscalation: number;
  maxActiveDealsPerFm: number;
  slaMinutes: Record<string, number>;
  defaultTaxRate: number;
  defaultDocFee: number;
  /** Selling-lot city used when a deal has no stock prefix or inventory city. Defaults to Lehi. */
  dealerTaxCity?: string;
  maxRateMarkup: number;
  aiEnabled: boolean;
  requireDocsToSubmit: boolean;
  /** manual: deals wait in "Ready for F&I" until an FM claims them. auto: 5-minute rotation. */
  assignmentMode: 'manual' | 'auto';
  /** Show the live payment / likely-lenders panel while a deal is being entered. */
  showLiveEstimate: boolean;
  /** Show the separate desk owner (deal.reviewer). Off by default: the UI shows the Finance Manager instead. */
  showDeskOwner?: boolean;
  /** Home state for out-of-state lender rules. Defaults to Utah. */
  dealershipState?: string;
  /** FM response clock hours. Defaults to Mon–Sat 10:00–19:30 America/Denver. */
  fmClockHours?: { timezone?: string; days?: number[]; start?: string; end?: string };
  /** First moment the FM clock applies. Deals assigned before this are existing deals. */
  fmClockGoLiveAt?: Date | null;
  /** Business minutes existing deals get from go-live before normal enforcement. Default 30. */
  fmClockExistingGraceMinutes?: number;
  /** User ids the FM clock ignores. Defaults to Jason Berry when unset. */
  fmClockIgnoredUserIds?: Types.ObjectId[];
  /** When false, the FM clock never reassigns or escalates. Default true. */
  fmClockAutoReassign?: boolean;
  /** Last successful FM clock sweep. Used to ignore downtime. */
  fmClockLastSweepAt?: Date | null;
  /** CRM roles that may approve lender rules. Defaults to admin when unset. */
  lenderRuleApproverRoles?: string[];
  /** Extra people who may approve lender rules, besides the roles above. */
  lenderRuleApproverIds?: Types.ObjectId[];
  /** Flag a rule that has not been verified in this many days. */
  lenderRuleStaleDays?: number;
  widget: {
    enabled: boolean;
    allowedOrigins: string[];
    depositAmount: number;
    headline?: string;
    accentColor?: string;
  };
  updatedBy?: Types.ObjectId;
}

const DealDeskSettingsSchema = new Schema<IDealDeskSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, unique: true },
    reviewerIds: [{ type: Schema.Types.ObjectId }],
    financeManagerIds: [{ type: Schema.Types.ObjectId }],
    managerIds: [{ type: Schema.Types.ObjectId }],
    acceptWindowSeconds: { type: Number, default: DEFAULT_ACCEPT_WINDOW_SECONDS, min: 60, max: 1800 },
    maxRoundsBeforeEscalation: { type: Number, default: 1, min: 1, max: 5 },
    maxActiveDealsPerFm: { type: Number, default: 3, min: 1, max: 20 },
    slaMinutes: { type: Schema.Types.Mixed, default: () => ({ ...DEFAULT_SLA_MINUTES }) },
    defaultTaxRate: { type: Number, default: 7.25 },
    defaultDocFee: { type: Number, default: 399 },
    dealerTaxCity: { type: String, default: 'Lehi', trim: true },
    maxRateMarkup: { type: Number, default: 2 },
    aiEnabled: { type: Boolean, default: true },
    requireDocsToSubmit: { type: Boolean, default: true },
    assignmentMode: { type: String, enum: ['manual', 'auto'], default: 'manual' },
    showLiveEstimate: { type: Boolean, default: true },
    showDeskOwner: { type: Boolean, default: false },
    dealershipState: { type: String, default: 'UT', uppercase: true, trim: true },
    fmClockHours: {
      type: new Schema(
        {
          timezone: { type: String, default: 'America/Denver' },
          days: { type: [Number], default: [1, 2, 3, 4, 5, 6] },
          start: { type: String, default: '10:00' },
          end: { type: String, default: '19:30' },
        },
        { _id: false },
      ),
      default: undefined,
    },
    fmClockGoLiveAt: { type: Date, default: null },
    fmClockExistingGraceMinutes: { type: Number, default: 15, min: 1, max: 240 },
    fmClockIgnoredUserIds: { type: [Schema.Types.ObjectId], default: undefined },
    fmClockAutoReassign: { type: Boolean, default: true },
    fmClockLastSweepAt: { type: Date, default: null },
    lenderRuleApproverRoles: { type: [String], default: undefined },
    lenderRuleApproverIds: { type: [Schema.Types.ObjectId], default: undefined },
    lenderRuleStaleDays: { type: Number, default: 90, min: 1, max: 3650 },
    widget: {
      enabled: { type: Boolean, default: false },
      allowedOrigins: [{ type: String }],
      depositAmount: { type: Number, default: 500 },
      headline: String,
      accentColor: String,
    },
    updatedBy: Schema.Types.ObjectId,
  },
  { timestamps: true, collection: 'dealdesk_settings' },
);

export const DealDeskSettings =
  (mongoose.models.DealDeskSettings as mongoose.Model<IDealDeskSettings>) ||
  mongoose.model<IDealDeskSettings>('DealDeskSettings', DealDeskSettingsSchema);

/* ───────────────────────── Lenders ───────────────────────── */

export interface ILenderRateTier {
  minScore: number;
  rate: number;
}

export interface IDealDeskLender extends Document {
  organizationId: Types.ObjectId;
  name: string;
  type: 'bank' | 'credit_union' | 'captive' | 'subprime' | 'other';
  active: boolean;
  minScore?: number;
  maxLtv?: number;
  maxDti?: number;
  maxPti?: number;
  maxTerm?: number;
  minAmount?: number;
  maxAmount?: number;
  maxMileage?: number;
  maxVehicleAge?: number;
  rateTiers: ILenderRateTier[];
  /** Notes: legacy single string, or one line per item for partner sheets. */
  notes?: string | string[];
  /* ── Rate-sheet program (see services/dealDesk/lenderTypes.ts) ── */
  partnerKey?: string;
  source?: string;
  effectiveDate?: string;
  scoreModel?: string;
  estimateOnly?: boolean;
  firstTimeBuyerAllowed?: boolean;
  dtiCapMode?: 'hard' | 'soft' | 'guide' | 'none';
  minYear?: number;
  minTerm?: number;
  minIncome?: number;
  maxOtdLtv?: number;
  maxRate?: number;
  processingFee?: number;
  flatMax?: number;
  flatMinAmount?: number;
  tiers?: any[];
  rateAdds?: any[];
  ltvOverageAdds?: any[];
  termMileageCaps?: any[];
  flats?: any[];
  states?: string[];
  valuation?: string;
  contact?: { phone?: string; email?: string; rep?: string };
  lienholder?: string;
  /** Set when an admin edits this lender in Settings. A newer edit wins over a sheet sync. */
  manualEditedAt?: Date;
  /** Last time the partner-sheet sync wrote this record. */
  partnerSheetSyncedAt?: Date;
}

const DealDeskLenderSchema = new Schema<IDealDeskLender>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: ['bank', 'credit_union', 'captive', 'subprime', 'other'], default: 'bank' },
    active: { type: Boolean, default: true },
    minScore: Number,
    maxLtv: Number,
    maxDti: Number,
    maxPti: Number,
    maxTerm: Number,
    minAmount: Number,
    maxAmount: Number,
    maxMileage: Number,
    maxVehicleAge: Number,
    rateTiers: [{ minScore: Number, rate: Number, _id: false }],
    notes: Schema.Types.Mixed,
    partnerKey: { type: String, index: true },
    source: String,
    effectiveDate: String,
    scoreModel: String,
    estimateOnly: Boolean,
    firstTimeBuyerAllowed: Boolean,
    dtiCapMode: { type: String, enum: ['hard', 'soft', 'guide', 'none'] },
    minYear: Number,
    minTerm: Number,
    minIncome: Number,
    maxOtdLtv: Number,
    maxRate: Number,
    processingFee: Number,
    flatMax: Number,
    flatMinAmount: Number,
    // Rate grids are deeply nested and edited as a whole — stored as plain JSON.
    tiers: { type: [Schema.Types.Mixed], default: undefined },
    rateAdds: { type: [Schema.Types.Mixed], default: undefined },
    ltvOverageAdds: { type: [Schema.Types.Mixed], default: undefined },
    termMileageCaps: { type: [Schema.Types.Mixed], default: undefined },
    flats: { type: [Schema.Types.Mixed], default: undefined },
    states: { type: [String], default: undefined },
    valuation: String,
    contact: { phone: String, email: String, rep: String },
    lienholder: String,
    manualEditedAt: Date,
    partnerSheetSyncedAt: Date,
  },
  { timestamps: true, collection: 'dealdesk_lenders' },
);
DealDeskLenderSchema.index({ organizationId: 1, partnerKey: 1 }, { unique: true, partialFilterExpression: { partnerKey: { $type: 'string' } } });

export const DealDeskLender =
  (mongoose.models.DealDeskLender as mongoose.Model<IDealDeskLender>) ||
  mongoose.model<IDealDeskLender>('DealDeskLender', DealDeskLenderSchema);

/**
 * Per-lender eligibility the org edits. Empty until an admin creates one —
 * nothing is seeded from partner rate sheets.
 */
export interface IDealDeskLenderRule extends Document {
  organizationId: Types.ObjectId;
  lenderId: Types.ObjectId;
  active: boolean;
  shortName?: string;
  membershipRequired?: boolean;
  membershipRequirement?: string;
  geographicEligibility?: string;
  states?: string[];
  residencyStates?: string[];
  employerEligibility?: string;
  employers?: string[];
  requirement?: string;
  membershipHow?: string;
  outOfState?: 'allowed' | 'not_allowed' | 'in_person_only';
  establishedCreditRequired?: boolean;
  rankingAdjustments?: { ftbWithEstablishedCredit?: number | null };
  version?: number;
  status?: 'active' | 'proposed' | 'expired' | 'rejected';
  owner?: Types.ObjectId | null;
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
  source?: { kind: 'fm_note' | 'rate_sheet' | 'lender_rep'; reference?: string; attachmentUrl?: string };
  lastVerifiedAt?: Date | null;
  lastVerifiedBy?: Types.ObjectId | null;
  supersedes?: Types.ObjectId | null;
  history?: {
    at: Date;
    actorId?: Types.ObjectId | null;
    actorName?: string | null;
    action: 'seeded' | 'proposed' | 'approved' | 'rejected' | 'expired' | 'verified' | 'needs_review' | 'review_cleared';
    reason: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  }[];
  firstTimeBuyer?: {
    allowed?: boolean | null;
    direct?: boolean | null;
    indirect?: boolean | null;
    establishedCreditRequired?: boolean | null;
    minEmploymentMonths?: number | null;
  };
  minEmploymentMonths?: number;
  minResidenceMonths?: number;
  minCreditHistoryMonths?: number;
  minScore?: number;
  maxTerm?: number;
  maxLtv?: number;
  maxDti?: number | null;
  maxMileage?: number;
  minModelYear?: number;
  updatedBy?: Types.ObjectId;
  /** Set when a miss or counter used this rule. Cleared by verify or review-clear. Does not change the rule body. */
  needsReview?: boolean;
  reviewReason?: string | null;
  reviewDealId?: Types.ObjectId | null;
}

const DealDeskLenderRuleSchema = new Schema<IDealDeskLenderRule>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    lenderId: { type: Schema.Types.ObjectId, required: true },
    active: { type: Boolean, default: true },
    shortName: String,
    membershipRequired: Boolean,
    membershipRequirement: String,
    geographicEligibility: String,
    states: { type: [String], default: undefined },
    residencyStates: { type: [String], default: undefined },
    employerEligibility: String,
    employers: { type: [String], default: undefined },
    requirement: String,
    membershipHow: String,
    outOfState: { type: String, enum: ['allowed', 'not_allowed', 'in_person_only'] },
    establishedCreditRequired: Boolean,
    rankingAdjustments: {
      type: new Schema({ ftbWithEstablishedCredit: Number }, { _id: false }),
      default: undefined,
    },
    version: { type: Number, default: 1 },
    status: { type: String, enum: ['active', 'proposed', 'expired', 'rejected'], default: 'active' },
    owner: { type: Schema.Types.ObjectId, default: null },
    effectiveFrom: Date,
    effectiveTo: Date,
    source: {
      type: new Schema({ kind: { type: String, enum: ['fm_note', 'rate_sheet', 'lender_rep'] }, reference: String, attachmentUrl: String }, { _id: false }),
      default: undefined,
    },
    lastVerifiedAt: Date,
    lastVerifiedBy: { type: Schema.Types.ObjectId, default: null },
    supersedes: Schema.Types.ObjectId,
    history: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            actorId: Schema.Types.ObjectId,
            actorName: String,
            action: { type: String, enum: ['seeded', 'proposed', 'approved', 'rejected', 'expired', 'verified', 'needs_review', 'review_cleared'], required: true },
            reason: { type: String, required: true },
            before: Schema.Types.Mixed,
            after: Schema.Types.Mixed,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    firstTimeBuyer: {
      type: new Schema(
        {
          allowed: Boolean,
          direct: Boolean,
          indirect: Boolean,
          establishedCreditRequired: Boolean,
          minEmploymentMonths: Number,
        },
        { _id: false },
      ),
      default: undefined,
    },
    minEmploymentMonths: Number,
    minResidenceMonths: Number,
    minCreditHistoryMonths: Number,
    minScore: Number,
    maxTerm: Number,
    maxLtv: Number,
    maxDti: Number,
    maxMileage: Number,
    minModelYear: Number,
    updatedBy: Schema.Types.ObjectId,
    needsReview: { type: Boolean, default: false },
    reviewReason: { type: String, default: null },
    reviewDealId: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, collection: 'dealdesk_lender_rules' },
);
DealDeskLenderRuleSchema.index({ organizationId: 1, lenderId: 1, version: 1 }, { unique: true });
DealDeskLenderRuleSchema.index({ organizationId: 1, lenderId: 1, status: 1 });

export const DealDeskLenderRule =
  (mongoose.models.DealDeskLenderRule as mongoose.Model<IDealDeskLenderRule>) ||
  mongoose.model<IDealDeskLenderRule>('DealDeskLenderRule', DealDeskLenderRuleSchema);

/**
 * Notes finance managers leave on a lender. A later step can turn these,
 * plus an uploaded rate sheet, into a pending DealDeskLenderRuleSuggestion
 * that an admin approves. This collection does not parse rate sheets.
 */
export interface IDealDeskLenderNote extends Document {
  organizationId: Types.ObjectId;
  lenderId: Types.ObjectId;
  authorId?: Types.ObjectId;
  authorName: string;
  text: string;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
}

const DealDeskLenderNoteSchema = new Schema<IDealDeskLenderNote>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    lenderId: { type: Schema.Types.ObjectId, required: true, index: true },
    authorId: Schema.Types.ObjectId,
    authorName: { type: String, default: '' },
    text: { type: String, required: true, maxlength: 2000 },
    tags: { type: [String], default: [] },
  },
  { timestamps: true, collection: 'dealdesk_lender_notes' },
);
DealDeskLenderNoteSchema.index({ organizationId: 1, lenderId: 1, createdAt: -1 });

export const DealDeskLenderNote =
  (mongoose.models.DealDeskLenderNote as mongoose.Model<IDealDeskLenderNote>) ||
  mongoose.model<IDealDeskLenderNote>('DealDeskLenderNote', DealDeskLenderNoteSchema);

/**
 * Hook for a later approval step. Nothing in this build creates these from a
 * rate sheet. Callers pass notes and an optional sheet reference; an admin
 * would later copy `proposedPatch` onto the lender rule.
 */
export interface IDealDeskLenderRuleSuggestion extends Document {
  organizationId: Types.ObjectId;
  lenderId: Types.ObjectId;
  status: 'pending' | 'approved' | 'rejected';
  source: 'fm_note' | 'rate_sheet';
  noteIds: Types.ObjectId[];
  rateSheet?: { storageKey?: string; fileName?: string } | null;
  proposedPatch: Record<string, unknown>;
  reviewedBy?: Types.ObjectId;
  reviewNote?: string;
}

const DealDeskLenderRuleSuggestionSchema = new Schema<IDealDeskLenderRuleSuggestion>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true, index: true },
    lenderId: { type: Schema.Types.ObjectId, required: true, index: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    source: { type: String, enum: ['fm_note', 'rate_sheet'], required: true },
    noteIds: { type: [Schema.Types.ObjectId], default: [] },
    rateSheet: {
      type: new Schema({ storageKey: String, fileName: String }, { _id: false }),
      default: undefined,
    },
    proposedPatch: { type: Schema.Types.Mixed, default: {} },
    reviewedBy: Schema.Types.ObjectId,
    reviewNote: String,
  },
  { timestamps: true, collection: 'dealdesk_lender_rule_suggestions' },
);

export const DealDeskLenderRuleSuggestion =
  (mongoose.models.DealDeskLenderRuleSuggestion as mongoose.Model<IDealDeskLenderRuleSuggestion>) ||
  mongoose.model<IDealDeskLenderRuleSuggestion>('DealDeskLenderRuleSuggestion', DealDeskLenderRuleSuggestionSchema);

/* ───────────────────────── FM presence ───────────────────────── */

export interface IDealDeskFmPresence extends Document {
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  name: string;
  available: boolean;
  lastAssignedAt?: Date;
  activeDealCount: number;
  updatedAt: Date;
}

const DealDeskFmPresenceSchema = new Schema<IDealDeskFmPresence>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, default: '' },
    available: { type: Boolean, default: false },
    lastAssignedAt: Date,
    activeDealCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true, collection: 'dealdesk_fm_presence' },
);
DealDeskFmPresenceSchema.index({ organizationId: 1, userId: 1 }, { unique: true });

export const DealDeskFmPresence =
  (mongoose.models.DealDeskFmPresence as mongoose.Model<IDealDeskFmPresence>) ||
  mongoose.model<IDealDeskFmPresence>('DealDeskFmPresence', DealDeskFmPresenceSchema);

/* ───────────────────────── Thread messages ───────────────────────── */

export interface IDealDeskMessage extends Document {
  organizationId: Types.ObjectId;
  dealId: Types.ObjectId;
  kind: 'user' | 'system' | 'ai';
  authorId?: Types.ObjectId;
  authorName?: string;
  body: string;
  createdAt: Date;
  mergedFromDealNumber?: number;
  mergedFromDealId?: Types.ObjectId;
  mergedFromMessageId?: Types.ObjectId;
}

const DealDeskMessageSchema = new Schema<IDealDeskMessage>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    dealId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, enum: ['user', 'system', 'ai'], default: 'user' },
    authorId: Schema.Types.ObjectId,
    authorName: String,
    body: { type: String, required: true, maxlength: 4000 },
    mergedFromDealNumber: Number,
    mergedFromDealId: Schema.Types.ObjectId,
    mergedFromMessageId: Schema.Types.ObjectId,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'dealdesk_messages' },
);
DealDeskMessageSchema.index({ dealId: 1, createdAt: 1 });

export const DealDeskMessage =
  (mongoose.models.DealDeskMessage as mongoose.Model<IDealDeskMessage>) ||
  mongoose.model<IDealDeskMessage>('DealDeskMessage', DealDeskMessageSchema);

/* ───────────────────────── Audit events ───────────────────────── */

export interface IDealDeskEvent extends Document {
  organizationId: Types.ObjectId;
  dealId: Types.ObjectId;
  action: string;
  actorId?: Types.ObjectId;
  actorName?: string;
  from?: string;
  to?: string;
  meta?: Record<string, unknown>;
  createdAt: Date;
}

const DealDeskEventSchema = new Schema<IDealDeskEvent>(
  {
    organizationId: { type: Schema.Types.ObjectId, required: true },
    dealId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, required: true },
    actorId: Schema.Types.ObjectId,
    actorName: String,
    from: String,
    to: String,
    meta: Schema.Types.Mixed,
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'dealdesk_events' },
);
DealDeskEventSchema.index({ dealId: 1, createdAt: 1 });
DealDeskEventSchema.index({ organizationId: 1, createdAt: -1 });

export const DealDeskEvent =
  (mongoose.models.DealDeskEvent as mongoose.Model<IDealDeskEvent>) ||
  mongoose.model<IDealDeskEvent>('DealDeskEvent', DealDeskEventSchema);

/* ───────────────────────── Deal number counter ───────────────────────── */

const DealDeskCounterSchema = new Schema(
  { organizationId: { type: Schema.Types.ObjectId, required: true, unique: true }, seq: { type: Number, default: 1000 } },
  { collection: 'dealdesk_counters' },
);

export const DealDeskCounter =
  (mongoose.models.DealDeskCounter as mongoose.Model<{ organizationId: Types.ObjectId; seq: number }>) ||
  mongoose.model('DealDeskCounter', DealDeskCounterSchema);

export async function nextDealNumber(organizationId: Types.ObjectId | string): Promise<number> {
  const doc = await DealDeskCounter.findOneAndUpdate(
    { organizationId },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
  return (doc as any).seq;
}
