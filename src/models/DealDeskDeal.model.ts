import mongoose, { Schema, Document, Types } from 'mongoose';
import { DEAL_STAGES, DEAL_SOURCES, DOCUMENT_KINDS, DealStage, DealSource, DealDocumentKind } from '../services/dealDesk/constants';
import { applyVehicleStockKey } from '../services/dealDesk/duplicateStock';

export interface IDealPersonRef {
  id?: Types.ObjectId;
  name?: string;
}

export interface IDealStageEntry {
  stage: DealStage;
  enteredAt: Date;
  exitedAt?: Date;
  durationMs?: number;
  actorId?: Types.ObjectId;
  actorName?: string;
}

export interface IDealDocument {
  _id: Types.ObjectId;
  kind: DealDocumentKind;
  name: string;
  key: string;
  mime: string;
  size: number;
  uploadedBy?: IDealPersonRef;
  uploadedAt: Date;
  extracted?: Record<string, unknown>;
}

export interface IDealFlag {
  level: 'block' | 'warn' | 'info';
  code: string;
  message: string;
}

export interface IDealLenderMatch {
  lenderId?: Types.ObjectId;
  name: string;
  type?: string;
  fit: 'strong' | 'good' | 'stretch' | 'fail';
  score: number;
  rate?: number;
  rateMax?: number;
  term?: number;
  payment?: number;
  dti?: number;
  pti?: number;
  reasons: string[];
  partnerKey?: string;
  tierLabel?: string;
  baseRate?: number;
  rateSteps?: { label: string; value: number }[];
  maxLtv?: number;
  /** This deal's LTV. Null when book value is missing. */
  ltv?: number | null;
  /** Documented DTI cap. Null when unknown. */
  maxDti?: number | null;
  backendHeadroom?: number | null;
  hasBackendRoom?: boolean;
  rankingExplain?: { factor: string; value?: string | number | null; effect: string }[];
  flat?: number;
  flatPct?: number;
  processingFee?: number;
  estimateOnly?: boolean;
  effectiveDate?: string;
  rateSheetStale?: boolean;
  rateSheetLabel?: string;
  warrantyCap?: number | null;
  warrantyCapPct?: number | null;
  gapCap?: number | null;
  backendCap?: number | null;
  backendNote?: string | null;
  tierMaxLtv?: number | null;
  notes?: string[];
  /** Structured proof-of-income score rule for this lender. Not parsed from note text. */
  poiRequirement?: {
    lenderKey: string;
    lenderName: string;
    partnerKey?: string;
    source: string;
    sheet?: string;
    rule: string;
    threshold: number;
    score: number;
    amountFinanced?: number | null;
    selfEmployed?: boolean;
    waivedByScore: boolean;
    likelyRequired: boolean;
    message: string;
  };
  eligibility?: { status: 'eligible' | 'ineligible' | 'unknown'; reasons: string[]; rankingAdjustment?: number; info?: string[] };
  membership?: {
    status: 'qualifies' | 'association' | 'unknown' | 'not_eligible';
    path: string;
    associationName?: string;
    associationFee?: number;
    viaCoBorrower?: boolean;
    soft?: boolean;
    ruleId?: string;
    coverage?: 'full' | 'partial' | 'unknown';
  };
  fmNotes?: { id?: Types.ObjectId; authorName?: string; text: string; createdAt?: Date; tags?: string[] }[];
  appliedRules?: {
    id?: Types.ObjectId;
    version?: number;
    status?: string;
    source?: { kind?: string; reference?: string; attachmentUrl?: string };
    lastVerifiedAt?: Date | string | null;
    stale?: boolean;
    effectiveFrom?: Date | string;
    effectiveTo?: Date | string | null;
  }[];
}

/** The lender the desk chose — a frozen copy of the match at the time it was picked. */
export interface IDealSelectedLender extends IDealLenderMatch {
  selectedAt: Date;
  selectedBy?: IDealPersonRef;
  note?: string;
}

export interface IDealOfferAttempt {
  fmId: Types.ObjectId;
  fmName?: string;
  offeredAt: Date;
  outcome: 'accepted' | 'declined' | 'expired' | 'withdrawn';
  at: Date;
  round: number;
}

export interface IDealDeskDeal extends Document {
  organizationId: Types.ObjectId;
  dealNumber: number;
  source: DealSource;
  stage: DealStage;
  stageEnteredAt: Date;
  stageHistory: IDealStageEntry[];
  slaNotifiedStage?: DealStage;
  /** Stage the deal was in when it was parked in Follow Up. */
  followUpFromStatus?: DealStage;
  followUpAt?: Date;
  followUpBy?: IDealPersonRef;

  salesperson?: IDealPersonRef;
  reviewer?: IDealPersonRef;
  financeManager?: IDealPersonRef;
  createdBy?: IDealPersonRef;

  /** Deal-sheet header (paper worksheet top block). */
  worksheet?: {
    dealDate?: Date;
    salesRepName?: string;
    leadSource?: string;
    /** Provider behind the lead (DealersCloud, a credit app, …). Not a stage. */
    sourceProvider?: string;
    appointmentSet?: boolean;
    walkaroundVideoSent?: boolean;
    deliveryToday?: boolean;
    /** Buyer lives out of state — tax, registration and lender footprint differ. */
    outOfState?: boolean;
  };

  customer: {
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    dob?: Date;
    address?: { street?: string; city?: string; state?: string; zip?: string };
    leadId?: Types.ObjectId;
  };
  /** Automated-text consent badge copied from the phone-keyed SmsConsent record. */
  smsConsent?: {
    status?: 'granted' | 'declined' | 'revoked' | 'unknown';
    at?: Date | null;
    source?: string | null;
  } | null;
  missingItemReminders?: {
    sentCount?: number;
    firstSentAt?: Date;
    lastSentAt?: Date;
    nextDueAt?: Date | null;
    stoppedAt?: Date | null;
    stopReason?: string;
  } | null;
    coBuyer?: {
    present?: boolean;
    firstName?: string;
    lastName?: string;
    phone?: string;
    email?: string;
    address?: { street?: string; city?: string; state?: string; zip?: string };
    grossMonthlyIncome?: number;
    otherMonthlyIncome?: number;
    employer?: string;
    jobTitle?: string;
    employmentMonths?: number;
    relationship?: string;
    creditScore?: number;
  };
  vehicle: {
    vin?: string;
    stockNumber?: string;
    /** Uppercase trimmed stock number. Internal lookup key, never sent to clients. */
    stockKey?: string;
    /** Selling-lot city from inventory, e.g. Lehi or Orem. */
    dealerCity?: string;
    year?: number;
    make?: string;
    model?: string;
    trim?: string;
    color?: string;
    vtrNumber?: string;
    mileage?: number;
    condition?: 'new' | 'used' | 'cpo';
    price?: number;
    bookValue?: number;
    bookSource?: string;
  };
  tradeIn: {
    present?: boolean;
    vin?: string;
    year?: number;
    make?: string;
    model?: string;
    trim?: string;
    color?: string;
    mileage?: number;
    /** First trade's appraised value. Written only while multi-trade is on. */
    acv?: number;
    allowance?: number;
    desiredValue?: number;
    payoff?: number;
    /** True when the trade has no lien. Counts as payoff recorded. */
    noPayoff?: boolean;
    payoffPerDiem?: number;
    payoffGoodThrough?: Date;
    lienholder?: string;
  };
  /**
   * Extra trade-ins. Absent on older deals — those still use `tradeIn`.
   * No default, so a missing array is not stored as [] and cannot hide a
   * legacy trade. Written only while DEAL_DESK_MULTI_TRADE is on.
   */
  trades?: {
    vin?: string;
    year?: number;
    make?: string;
    model?: string;
    trim?: string;
    color?: string;
    mileage?: number;
    acv?: number;
    allowance?: number;
    desiredValue?: number;
    payoff?: number;
    noPayoff?: boolean;
    payoffPerDiem?: number;
    payoffGoodThrough?: Date;
    lienholder?: string;
  }[];
  fourSquare: {
    salePrice?: number;
    docFee?: number;
    otherFees?: number;
    taxRate?: number;
    /** Where fourSquare.taxRate came from. Staff edits stay `manual`. */
    taxRateSource?: 'dealer-location' | 'settings-default' | 'manual';
    /** Utah city name when taxRateSource is dealer-location, e.g. Lehi. */
    taxLocality?: string | null;
    downPayment?: number;
    backendProducts?: number;
    desiredPayment?: number;
    desiredTerm?: number;
    purchaseType?: 'cash' | 'finance' | 'purchase_contract';
    /** In-house contract APR (percent). Used when purchase type is purchase_contract. */
    rate?: number;
    /** In-house contract term in months. */
    term?: number;
    /** In-house contract monthly payment. */
    monthlyPayment?: number;
    downPaymentWhen?: string;
    downPaymentMethod?: 'cash' | 'personal_check' | 'cashiers_check' | 'card';
    priceComments?: string;
    firstTimeBuyer?: boolean;
    /** Same fact as firstTimeBuyer. Either name is accepted. */
    isFirstTimeBuyer?: boolean;
    /** Indirect means the dealership submits the loan. Direct is the buyer applying with the lender. */
    isIndirect?: boolean;
    /** Buyer will sign at the dealership. Used when a lender allows out-of-state buyers only in person. */
    signingInPerson?: boolean;
    preApproval?: { has?: boolean; where?: string; amount?: number; rate?: number; term?: number; ltv?: number };
  };
  creditApp: {
    employer?: string;
    jobTitle?: string;
    employmentMonths?: number;
    grossMonthlyIncome?: number;
    otherMonthlyIncome?: number;
    housingStatus?: 'own' | 'rent' | 'family' | 'other';
    housingPayment?: number;
    residenceMonths?: number;
    monthlyDebt?: number;
    creditScore?: number;
    creditScoreSource?: 'self_reported' | 'bureau' | 'lender';
    /** Self-reported or desk-entered credit tier when a numeric score is not on file. */
    creditTier?: string;
    isFirstTimeBuyer?: boolean;
    /** Age of the credit file, in months. */
    creditHistoryMonths?: number;
    /** Buyer already belongs to the credit union, when the desk has confirmed it. */
    creditUnionMember?: boolean;
    ssnLast4?: string;
    ssnEncrypted?: string;
    consent?: { granted: boolean; at?: Date; ip?: string; text?: string };
  };
  /** Optional membership intake. Blank fields never mean no. */
  membership?: {
    borrower?: {
      workCounty?: string;
      unionOrSchool?: string;
      currentCreditUnions?: string[];
      familyCreditUnions?: string[];
      willingToJoinAssociation?: boolean;
    };
    coBorrower?: {
      workCounty?: string;
      unionOrSchool?: string;
      currentCreditUnions?: string[];
      familyCreditUnions?: string[];
      willingToJoinAssociation?: boolean;
    };
  };
  documents: Types.DocumentArray<IDealDocument & Document>;

  analysis?: {
    computedAt: Date;
    rulesVersion: string;
    taxAmount: number;
    netTrade: number;
    amountFinanced: number;
    bookValueUsed?: number;
    ltv?: number;
    dti?: number;
    pti?: number;
    estRate?: number;
    estTerm?: number;
    estPayment?: number;
    readiness: number;
    flags: IDealFlag[];
    lenderPoiNote?: IDealLenderMatch['poiRequirement'] | null;
    warnings?: { code: string; message: string }[];
    backendTarget?: number;
    amountFinancedBeforeBackend?: number;
    aiSummary?: string;
    aiProvider?: string;
    extraction?: Record<string, unknown>;
    missing?: { field: string; label: string; why: string }[];
    assumptions?: { field: string; label: string; value: string | number; why: string }[];
    lenderReasons?: { name: string; fit?: string; reasons: string[] }[];
  };
  lenderMatches: IDealLenderMatch[];
  /** Lenders that hard-failed eligibility. Absent when the rules flag is off. */
  doesntQualify?: IDealLenderMatch[];
  selectedLender?: IDealSelectedLender;

  offer?: {
    fmId?: Types.ObjectId;
    fmName?: string;
    offeredAt?: Date;
    expiresAt?: Date;
    round: number;
  };
  offerAttempts: IDealOfferAttempt[];
  escalatedAt?: Date;

  timestamps: {
    submittedAt?: Date;
    firstPickedUpAt?: Date;
    analyzedAt?: Date;
    approvedAt?: Date;
    firstOfferedAt?: Date;
    acceptedAt?: Date;
    signedAt?: Date;
    /** First time the deal was marked Signed. Later re-signs do not move this date. */
    firstSignedAt?: Date;
    fundedAt?: Date;
    cancelledAt?: Date;
  };
  needsInfoNote?: string;
  /** Staff override that put an incomplete deal on the desk. */
  submitOverride?: {
    reason: string;
    at: Date;
    by?: IDealPersonRef;
    missing?: { code: string; label: string }[];
  } | null;
  /** Optional structured needs-info items. Unresolved rows block auto-advance. */
  needsInfoItems?: { label?: string; status?: string; resolved?: boolean; done?: boolean }[];
  /** Open price / discount / pricing-approval request. Open status blocks auto-advance. */
  priceRequest?: { status?: string; amount?: number; note?: string; requestedAt?: Date } | null;
  pricingApproval?: { status?: string; amount?: number; note?: string } | null;
  discountRequest?: { status?: string; amount?: number; note?: string } | null;
  /** Numeric DealersCloud deal number recorded when the deal is marked signed. */
  dcDealNumber?: number | null;
  /**
   * Staff released this deal's hold on its stock after DealersCloud showed a
   * different car sold to the customer. The deal stage stays as it was.
   */
  heldCarReleased?: {
    at: Date;
    by?: { id?: Types.ObjectId | string; name?: string };
    stockNumber?: string | null;
    vin?: string | null;
    dcDealNumber?: string | null;
    dcStockNumber?: string | null;
  } | null;
  /** Finance Manager on the deal at the first signing. Later FM changes do not rewrite this. */
  signedFinanceManager?: IDealPersonRef | null;
  /** FM confirmation recorded when the deal is marked Signed. */
  signedConfirmation?: {
    confirmedBy?: IDealPersonRef;
    confirmedAt?: Date;
    financeManager?: IDealPersonRef;
    onBehalf?: boolean;
    /** Back-end profit the FM confirmed at signing. */
    backendProfit?: number | null;
  } | null;
  /** Visible auto-advance hold. Cleared when a later evaluation finds no reasons. */
  autoAdvanceHold?: { reasons: { code: string; label: string }[]; at: Date } | null;
  cancelReason?: string;
  /** Set while the deal is marked Dead (archived). Cleared on restore. */
  dead?: { at: Date; by?: { id?: Types.ObjectId; name?: string }; reason: string; fromStage: DealStage } | null;
  /** Set while the deal is closed as a duplicate of another deal. Cleared on reopen. Stage and FM stay as they were. */
  duplicateOf?: {
    at: Date;
    by?: { id?: Types.ObjectId; name?: string };
    reason?: string;
    keepDealId: Types.ObjectId;
    keepDealNumber: number;
    fromStage: DealStage;
    fromFinanceManager?: { id?: Types.ObjectId; name?: string };
    mergedThread?: boolean;
    mergedMessageIds?: string[];
  } | null;
  /** Notes on the kept deal: other deals closed as its duplicates. */
  closedDuplicates?: Array<{
    dealId: Types.ObjectId;
    dealNumber: number;
    at: Date;
    by?: { id?: Types.ObjectId; name?: string };
    reason?: string;
  }>;
  /** True once a deal is signed, funded, or dead and nobody has recorded an F&I outcome. */
  outcomePending?: boolean;
  /** Deposit taken during Working / Deposit. */
  deposit?: { amount?: number; method?: string; receivedAt?: Date | null; receivedBy?: { id?: Types.ObjectId; name?: string } | null; note?: string };
  depositRequested?: boolean;
  /** DealersCloud credit-app identity. The id is unique per organization when present. */
  externalRefs?: {
    dealersCloud?: {
      id?: string;
      source?: string;
      provider?: string;
      leadType?: string;
      /** Deal id a clerk saved after typing the handoff into DealersCloud. */
      dealId?: string;
      /** https link on dealerscloud.com or autodealerscloud.com. */
      dealUrl?: string;
    };
  };
  /**
   * Frozen "send to DealersCloud" packet. Phase A stores it for a person to
   * type in. Nothing here is written to DealersCloud by the server.
   */
  dcHandoff?: {
    status?: 'requested' | 'entered' | 'failed';
    requestedBy?: IDealPersonRef;
    requestedAt?: Date;
    snapshot?: Record<string, unknown>;
    fieldOrder?: string[];
    entrySheet?: string;
    dcDealId?: string;
    dcUrl?: string;
    note?: string;
    updatedBy?: IDealPersonRef;
    updatedAt?: Date;
    history?: Record<string, unknown>[];
  };
  /** Person hold plus the immutable log of automatic stage moves. */
  autoAdvance?: {
    paused?: boolean;
    pausedAt?: Date;
    pausedBy?: IDealPersonRef;
    resumedAt?: Date;
    status?: string;
    waitingOn?: string[];
    blockers?: { code?: string; label?: string }[];
    history?: {
      from: string;
      to: string;
      at: Date;
      by: 'auto';
      reasons: string[];
      readiness?: number | null;
      lenderId?: string | null;
    }[];
    signingText?: { status?: 'pending' | 'sent'; body?: string; draftedAt?: Date; sentAt?: Date };
    builderFingerprint?: string;
    builderResult?: string;
    /** Why the last builder run stopped, when builderResult is failed. */
    builderError?: string;
    lastEvaluatedAt?: Date;
    hold?: { reasons: { code: string; label: string }[]; at: Date } | null;
    manualMoveBack?: {
      at: Date;
      from: string;
      to: string;
      reason: string;
      by?: IDealPersonRef;
      materialFingerprint?: string;
      clearedAt?: Date;
    } | null;
  };
  alternatives?: {
    generatedAt?: Date;
    inputs?: Record<string, unknown>;
    reasons?: string[];
    fingerprint?: string;
    notifiedFingerprint?: string;
    options?: Record<string, unknown>[];
  };
  /**
   * Customer status link. The raw token is never stored — only its SHA-256.
   * `tokenHash` is excluded from ordinary reads.
   */
  customerStatusLink?: {
    tokenHash?: string;
    expiresAt?: Date;
    revokedAt?: Date | null;
    createdAt?: Date;
    createdBy?: IDealPersonRef;
    updatedAt?: Date;
    pendingAutoText?: boolean;
  } | null;
  /** Set when this deal's unit sold on another deal or left inventory. */
  vehicleSold?: {
    stockNumber?: string | null;
    vin?: string | null;
    soldOnDealId?: string | null;
    soldOnDealNumber?: number | null;
    source?: 'deal' | 'inventory' | 'dealerscloud';
    at: Date;
    resolvedAt?: Date | null;
    notifiedAt?: Date | null;
    notifyKey?: string | null;
    notifiedKeys?: string[];
    lastPushAt?: Date | null;
  } | null;
  /** Last vehicle-sold push for this deal. Safety cap: one push per 24h. */
  vehicleSoldLastPushAt?: Date | null;
  turnCar?: {
    originalVehicle?: Record<string, unknown> | null;
    chosenVehicleId?: string | null;
    optionsCount?: number;
    chosenAt?: Date | null;
    chosenBy?: IDealPersonRef | null;
    source?: 'staff' | 'customer_pick';
    sold?: boolean | null;
    offeredAt?: Date | null;
    notifiedAt?: Date | null;
    notifyKey?: string | null;
    lowestPayment?: number | null;
  } | null;
  turnCarsCache?: {
    fingerprint?: string;
    generatedAt?: Date;
    options?: Record<string, unknown>[];
    facets?: { bodyType?: string[] };
  } | null;
  turnCarsLink?: {
    tokenHash?: string;
    createdAt?: Date;
    expiresAt?: Date;
    revokedAt?: Date | null;
    createdBy?: IDealPersonRef;
    showRates?: boolean;
    showCreditDetails?: boolean;
    views?: number;
    firstViewedAt?: Date | null;
    lastViewedAt?: Date | null;
    shareMethod?: 'text' | 'copy' | 'in_person' | null;
    sharedAt?: Date | null;
    lastTextedAt?: Date | null;
    tokenEncrypted?: string | null;
    version?: number;
    updatedAt?: Date | null;
    lastViewedVehicleIds?: string[];
  } | null;
  customerPick?: { vehicleId?: string; at?: Date } | null;
  lastActivityAt: Date;
  /** Finance Manager response clock. Absent when the clock is off or the deal is closed. */
  fmClock?: Record<string, unknown> | null;
  fmClockTest?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const PersonRef = new Schema<IDealPersonRef>(
  { id: { type: Schema.Types.ObjectId }, name: String },
  { _id: false },
);

const StageEntrySchema = new Schema<IDealStageEntry>(
  {
    stage: { type: String, enum: DEAL_STAGES, required: true },
    enteredAt: { type: Date, required: true },
    exitedAt: Date,
    durationMs: Number,
    actorId: Schema.Types.ObjectId,
    actorName: String,
  },
  { _id: false },
);

const DocumentSchema = new Schema<IDealDocument>({
  kind: { type: String, enum: DOCUMENT_KINDS, required: true },
  name: { type: String, required: true },
  key: { type: String, required: true },
  mime: { type: String, required: true },
  size: { type: Number, required: true },
  uploadedBy: PersonRef,
  uploadedAt: { type: Date, default: Date.now },
  extracted: Schema.Types.Mixed,
});

const FlagSchema = new Schema<IDealFlag>(
  { level: { type: String, enum: ['block', 'warn', 'info'] }, code: String, message: String },
  { _id: false },
);

const LenderMatchSchema = new Schema<IDealLenderMatch>(
  {
    lenderId: Schema.Types.ObjectId,
    name: String,
    type: String,
    fit: { type: String, enum: ['strong', 'good', 'stretch', 'fail'] },
    score: Number,
    rate: Number,
    rateMax: Number,
    term: Number,
    payment: Number,
    dti: Number,
    pti: Number,
    reasons: [String],
    partnerKey: String,
    tierLabel: String,
    baseRate: Number,
    rateSteps: { type: [{ label: String, value: Number, _id: false }], default: undefined },
    maxLtv: Number,
    ltv: Number,
    maxDti: Number,
    backendHeadroom: Number,
    hasBackendRoom: Boolean,
    rankingExplain: { type: [{ factor: String, value: Schema.Types.Mixed, effect: String, _id: false }], default: undefined },
    flat: Number,
    flatPct: Number,
    processingFee: Number,
    estimateOnly: Boolean,
    effectiveDate: String,
    rateSheetStale: Boolean,
    rateSheetLabel: String,
    warrantyCap: Number,
    warrantyCapPct: Number,
    gapCap: Number,
    backendCap: Number,
    backendNote: String,
    tierMaxLtv: Number,
    notes: { type: [String], default: undefined },
    poiRequirement: {
      type: new Schema(
        {
          lenderKey: String,
          lenderName: String,
          partnerKey: String,
          source: String,
          sheet: String,
          rule: String,
          threshold: Number,
          score: Number,
          amountFinanced: Number,
          selfEmployed: Boolean,
          waivedByScore: Boolean,
          likelyRequired: Boolean,
          message: String,
        },
        { _id: false },
      ),
      default: undefined,
    },
    eligibility: {
      type: new Schema(
        {
          status: { type: String, enum: ['eligible', 'ineligible', 'unknown'] },
          reasons: [String],
          rankingAdjustment: Number,
          info: [String],
        },
        { _id: false },
      ),
      default: undefined,
    },
    membership: {
      type: new Schema(
        {
          status: { type: String, enum: ['qualifies', 'association', 'unknown', 'not_eligible'] },
          path: String,
          associationName: String,
          associationFee: Number,
          viaCoBorrower: Boolean,
          soft: Boolean,
          ruleId: String,
          coverage: { type: String, enum: ['full', 'partial', 'unknown'] },
        },
        { _id: false },
      ),
      default: undefined,
    },
    fmNotes: {
      type: [{ id: Schema.Types.ObjectId, authorName: String, text: String, createdAt: Date, tags: [String], _id: false }],
      default: undefined,
    },
    appliedRules: {
      type: [
        {
          id: Schema.Types.ObjectId,
          version: Number,
          status: String,
          source: { kind: String, reference: String, attachmentUrl: String },
          lastVerifiedAt: Date,
          stale: Boolean,
          effectiveFrom: Date,
          effectiveTo: Date,
          _id: false,
        },
      ],
      default: undefined,
    },
  },
  { _id: false },
);

const SelectedLenderSchema = new Schema<IDealSelectedLender>(
  {
    ...(LenderMatchSchema.obj as any),
    selectedAt: Date,
    selectedBy: PersonRef,
    note: String,
  },
  { _id: false },
);

const OfferAttemptSchema = new Schema<IDealOfferAttempt>(
  {
    fmId: { type: Schema.Types.ObjectId, required: true },
    fmName: String,
    offeredAt: Date,
    outcome: { type: String, enum: ['accepted', 'declined', 'expired', 'withdrawn'] },
    at: Date,
    round: Number,
  },
  { _id: false },
);

const DealDeskDealSchema = new Schema<IDealDeskDeal>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    dealNumber: { type: Number, required: true },
    source: { type: String, enum: DEAL_SOURCES, default: 'supra' },
    stage: { type: String, enum: DEAL_STAGES, default: 'draft', index: true },
    stageEnteredAt: { type: Date, default: Date.now },
    stageHistory: { type: [StageEntrySchema], default: [] },
    slaNotifiedStage: { type: String, enum: DEAL_STAGES },
    followUpFromStatus: { type: String, enum: DEAL_STAGES },
    followUpAt: Date,
    followUpBy: PersonRef,

    salesperson: PersonRef,
    reviewer: PersonRef,
    financeManager: PersonRef,
    createdBy: PersonRef,

    worksheet: {
      dealDate: Date,
      salesRepName: String,
      leadSource: String,
      sourceProvider: String,
      appointmentSet: Boolean,
      walkaroundVideoSent: Boolean,
      deliveryToday: Boolean,
      outOfState: Boolean,
    },

    customer: {
      firstName: { type: String, trim: true },
      lastName: { type: String, trim: true },
      email: { type: String, trim: true, lowercase: true },
      phone: { type: String, trim: true },
      dob: Date,
      address: { street: String, city: String, state: String, zip: String },
      leadId: Schema.Types.ObjectId,
    },
    smsConsent: {
      status: { type: String, enum: ['granted', 'declined', 'revoked', 'unknown'] },
      at: Date,
      source: String,
    },
    missingItemReminders: {
      sentCount: { type: Number, default: 0 },
      firstSentAt: Date,
      lastSentAt: Date,
      nextDueAt: Date,
      stoppedAt: Date,
      stopReason: String,
    },
    coBuyer: {
      present: Boolean,
      firstName: String,
      lastName: String,
      phone: String,
      email: { type: String, trim: true, lowercase: true },
      address: { street: String, city: String, state: String, zip: String },
      grossMonthlyIncome: Number,
      otherMonthlyIncome: Number,
      employer: String,
      jobTitle: String,
      employmentMonths: Number,
      relationship: String,
      creditScore: Number,
    },
    vehicle: {
      vin: { type: String, trim: true, uppercase: true },
      stockNumber: { type: String, trim: true },
      stockKey: { type: String, select: false },
      dealerCity: { type: String, trim: true },
      year: Number,
      make: String,
      model: String,
      trim: String,
      color: String,
      vtrNumber: String,
      mileage: Number,
      condition: { type: String, enum: ['new', 'used', 'cpo'] },
      price: Number,
      bookValue: Number,
      bookSource: String,
    },
    tradeIn: {
      present: Boolean,
      vin: { type: String, trim: true, uppercase: true },
      year: Number,
      make: String,
      model: String,
      trim: String,
      color: String,
      mileage: Number,
      acv: Number,
      allowance: Number,
      desiredValue: Number,
      payoff: Number,
      noPayoff: Boolean,
      payoffPerDiem: Number,
      payoffGoodThrough: Date,
      lienholder: String,
    },
    trades: {
      type: [
        new Schema(
          {
            vin: { type: String, trim: true, uppercase: true },
            year: Number,
            make: String,
            model: String,
            trim: String,
            color: String,
            mileage: Number,
            acv: Number,
            allowance: Number,
            desiredValue: Number,
            payoff: Number,
            noPayoff: Boolean,
            payoffPerDiem: Number,
            payoffGoodThrough: Date,
            lienholder: String,
          },
          { _id: true },
        ),
      ],
      default: undefined,
    },
    fourSquare: {
      salePrice: Number,
      docFee: Number,
      otherFees: Number,
      taxRate: Number,
      taxRateSource: { type: String, enum: ['dealer-location', 'settings-default', 'manual'] },
      taxLocality: { type: String, trim: true },
      downPayment: Number,
      backendProducts: Number,
      desiredPayment: Number,
      desiredTerm: Number,
      purchaseType: { type: String, enum: ['cash', 'finance', 'purchase_contract'] },
      rate: Number,
      term: Number,
      monthlyPayment: Number,
      downPaymentWhen: String,
      downPaymentMethod: { type: String, enum: ['cash', 'personal_check', 'cashiers_check', 'card'] },
      priceComments: String,
      firstTimeBuyer: Boolean,
      isFirstTimeBuyer: Boolean,
      isIndirect: Boolean,
      signingInPerson: Boolean,
      preApproval: { has: Boolean, where: String, amount: Number, rate: Number, term: Number, ltv: Number },
    },
    creditApp: {
      employer: String,
      jobTitle: String,
      employmentMonths: Number,
      grossMonthlyIncome: Number,
      otherMonthlyIncome: Number,
      housingStatus: { type: String, enum: ['own', 'rent', 'family', 'other'] },
      housingPayment: Number,
      residenceMonths: Number,
      monthlyDebt: Number,
      creditScore: Number,
      creditScoreSource: { type: String, enum: ['self_reported', 'bureau', 'lender'] },
      creditTier: { type: String, trim: true },
      isFirstTimeBuyer: Boolean,
      creditHistoryMonths: Number,
      creditUnionMember: Boolean,
      ssnLast4: String,
      // AES-256-GCM ciphertext — never returned by default (see serialize.ts)
      ssnEncrypted: { type: String, select: false },
      consent: { granted: Boolean, at: Date, ip: String, text: String },
    },
    membership: {
      borrower: {
        workCounty: String,
        unionOrSchool: String,
        currentCreditUnions: [String],
        familyCreditUnions: [String],
        willingToJoinAssociation: Boolean,
      },
      coBorrower: {
        workCounty: String,
        unionOrSchool: String,
        currentCreditUnions: [String],
        familyCreditUnions: [String],
        willingToJoinAssociation: Boolean,
      },
    },
    documents: { type: [DocumentSchema], default: [] },

    analysis: {
      computedAt: Date,
      rulesVersion: String,
      taxAmount: Number,
      netTrade: Number,
      amountFinanced: Number,
      bookValueUsed: Number,
      ltv: Number,
      dti: Number,
      pti: Number,
      estRate: Number,
      estTerm: Number,
      estPayment: Number,
      readiness: Number,
      flags: { type: [FlagSchema], default: undefined },
      lenderPoiNote: { type: Schema.Types.Mixed, default: undefined },
      warnings: { type: [{ code: String, message: String, _id: false }], default: undefined },
      backendTarget: Number,
      amountFinancedBeforeBackend: Number,
      aiSummary: String,
      aiProvider: String,
      extraction: Schema.Types.Mixed,
      missing: { type: [{ field: String, label: String, why: String, _id: false }], default: undefined },
      assumptions: { type: [{ field: String, label: String, value: Schema.Types.Mixed, why: String, _id: false }], default: undefined },
      lenderReasons: { type: [{ name: String, fit: String, reasons: [String], _id: false }], default: undefined },
    },
    lenderMatches: { type: [LenderMatchSchema], default: [] },
    doesntQualify: { type: [LenderMatchSchema], default: undefined },
    selectedLender: { type: SelectedLenderSchema, default: undefined },

    offer: {
      fmId: Schema.Types.ObjectId,
      fmName: String,
      offeredAt: Date,
      expiresAt: { type: Date, index: true },
      round: { type: Number, default: 1 },
    },
    offerAttempts: { type: [OfferAttemptSchema], default: [] },
    escalatedAt: Date,

    timestamps: {
      submittedAt: Date,
      firstPickedUpAt: Date,
      analyzedAt: Date,
      approvedAt: Date,
      firstOfferedAt: Date,
      acceptedAt: Date,
      signedAt: Date,
      firstSignedAt: Date,
      fundedAt: Date,
      cancelledAt: Date,
    },
    needsInfoNote: String,
    submitOverride: {
      reason: String,
      at: Date,
      by: PersonRef,
      missing: [{ code: String, label: String, _id: false }],
    },
    needsInfoItems: { type: [{ label: String, status: String, resolved: Boolean, done: Boolean, _id: false }], default: undefined },
    priceRequest: {
      status: String,
      amount: Number,
      note: String,
      requestedAt: Date,
    },
    pricingApproval: { status: String, amount: Number, note: String },
    discountRequest: { status: String, amount: Number, note: String },
    dcDealNumber: { type: Number, default: undefined },
    heldCarReleased: {
      type: new Schema(
        {
          at: Date,
          by: PersonRef,
          stockNumber: String,
          vin: String,
          dcDealNumber: String,
          dcStockNumber: String,
        },
        { _id: false },
      ),
      default: undefined,
    },
    /** FM confirmation recorded when the deal is marked Signed from the Mark signed dialog. */
    signedFinanceManager: PersonRef,
    signedConfirmation: {
      confirmedBy: PersonRef,
      confirmedAt: Date,
      financeManager: PersonRef,
      onBehalf: Boolean,
      backendProfit: Number,
    },
    autoAdvanceHold: {
      reasons: { type: [{ code: String, label: String, _id: false }], default: undefined },
      at: Date,
    },
    cancelReason: String,
    outcomePending: Boolean,
    dead: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          by: { id: { type: Schema.Types.ObjectId }, name: String },
          reason: { type: String, required: true, trim: true, maxlength: 1000 },
          fromStage: { type: String, enum: DEAL_STAGES, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    duplicateOf: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          by: { id: { type: Schema.Types.ObjectId }, name: String },
          reason: { type: String, trim: true, maxlength: 500 },
          keepDealId: { type: Schema.Types.ObjectId, required: true },
          keepDealNumber: { type: Number, required: true },
          fromStage: { type: String, enum: DEAL_STAGES, required: true },
          fromFinanceManager: { id: { type: Schema.Types.ObjectId }, name: String },
          mergedThread: Boolean,
          mergedMessageIds: { type: [String], default: undefined },
        },
        { _id: false },
      ),
      default: null,
    },
    closedDuplicates: {
      type: [
        new Schema(
          {
            dealId: { type: Schema.Types.ObjectId, required: true },
            dealNumber: { type: Number, required: true },
            at: { type: Date, required: true },
            by: { id: { type: Schema.Types.ObjectId }, name: String },
            reason: { type: String, trim: true, maxlength: 500 },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    deposit: {
      type: new Schema(
        {
          amount: { type: Number, min: 0 },
          method: { type: String, enum: ['cash', 'personal_check', 'cashiers_check', 'card', 'ach', 'other'] },
          receivedAt: { type: Date, default: null },
          receivedBy: { id: { type: Schema.Types.ObjectId }, name: String },
          note: { type: String, trim: true, maxlength: 500 },
        },
        { _id: false },
      ),
      default: undefined,
    },
    depositRequested: Boolean,
    externalRefs: {
      dealersCloud: {
        id: { type: String, trim: true },
        source: { type: String, trim: true },
        provider: { type: String, trim: true },
        leadType: { type: String, trim: true },
        dealId: { type: String, trim: true },
        dealUrl: { type: String, trim: true },
      },
    },
    dcHandoff: {
      type: new Schema(
        {
          status: { type: String, enum: ['requested', 'entered', 'failed'] },
          requestedBy: PersonRef,
          requestedAt: Date,
          snapshot: Schema.Types.Mixed,
          fieldOrder: { type: [String], default: undefined },
          entrySheet: { type: String, maxlength: 50000 },
          dcDealId: { type: String, trim: true, maxlength: 64 },
          dcUrl: { type: String, trim: true, maxlength: 2000 },
          note: { type: String, trim: true, maxlength: 1000 },
          updatedBy: PersonRef,
          updatedAt: Date,
          history: { type: [Schema.Types.Mixed], default: undefined },
        },
        { _id: false },
      ),
      default: undefined,
    },
    autoAdvance: {
      paused: Boolean,
      pausedAt: Date,
      pausedBy: PersonRef,
      resumedAt: Date,
      status: String,
      waitingOn: [String],
      blockers: { type: [{ code: String, label: String, _id: false }], default: undefined },
      history: {
        type: [
          new Schema(
            {
              from: { type: String, required: true },
              to: { type: String, required: true },
              at: { type: Date, required: true },
              by: { type: String, enum: ['auto'], required: true },
              reasons: { type: [String], default: [] },
              readiness: Number,
              lenderId: String,
            },
            { _id: false },
          ),
        ],
        default: undefined,
      },
      signingText: {
        status: { type: String, enum: ['pending', 'sent'] },
        body: String,
        draftedAt: Date,
        sentAt: Date,
      },
      builderFingerprint: String,
      builderResult: String,
      builderError: String,
      lastEvaluatedAt: Date,
      hold: {
        reasons: { type: [{ code: String, label: String, _id: false }], default: undefined },
        at: Date,
      },
      manualMoveBack: {
        at: Date,
        from: String,
        to: String,
        reason: String,
        by: PersonRef,
        materialFingerprint: String,
        clearedAt: Date,
      },
    },
    alternatives: {
      generatedAt: Date,
      inputs: Schema.Types.Mixed,
      reasons: [String],
      fingerprint: String,
      notifiedFingerprint: String,
      options: { type: [Schema.Types.Mixed], default: undefined },
    },
    customerStatusLink: {
      type: new Schema(
        {
          tokenHash: { type: String, select: false },
          expiresAt: Date,
          revokedAt: { type: Date, default: null },
          createdAt: Date,
          createdBy: PersonRef,
          updatedAt: Date,
          pendingAutoText: { type: Boolean, default: false },
        },
        { _id: false },
      ),
      default: undefined,
    },
    vehicleSold: {
      type: new Schema(
        {
          stockNumber: String,
          vin: String,
          soldOnDealId: String,
          soldOnDealNumber: Number,
          source: { type: String, enum: ['deal', 'inventory', 'dealerscloud'] },
          at: Date,
          resolvedAt: Date,
          notifiedAt: Date,
          notifyKey: String,
          notifiedKeys: { type: [String], default: undefined },
          lastPushAt: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },
    vehicleSoldLastPushAt: Date,
    turnCar: {
      type: new Schema(
        {
          originalVehicle: Schema.Types.Mixed,
          chosenVehicleId: String,
          optionsCount: Number,
          chosenAt: Date,
          chosenBy: PersonRef,
          source: { type: String, enum: ['staff', 'customer_pick'] },
          sold: Boolean,
          offeredAt: Date,
          notifiedAt: Date,
          notifyKey: String,
          lowestPayment: Number,
        },
        { _id: false },
      ),
      default: undefined,
    },
    turnCarsCache: {
      type: new Schema(
        {
          fingerprint: String,
          generatedAt: Date,
          options: { type: [Schema.Types.Mixed], default: undefined },
          facets: { bodyType: [String] },
        },
        { _id: false },
      ),
      default: undefined,
    },
    turnCarsLink: {
      type: new Schema(
        {
          tokenHash: { type: String, select: false },
          createdAt: Date,
          expiresAt: Date,
          revokedAt: Date,
          createdBy: PersonRef,
          showRates: Boolean,
          showCreditDetails: Boolean,
          views: { type: Number, default: 0 },
          firstViewedAt: Date,
          lastViewedAt: Date,
          shareMethod: { type: String, enum: ['text', 'copy', 'in_person'] },
          sharedAt: Date,
          lastTextedAt: Date,
          tokenEncrypted: { type: String, select: false },
          version: { type: Number, default: 1 },
          updatedAt: Date,
          lastViewedVehicleIds: { type: [String], default: undefined },
        },
        { _id: false },
      ),
      default: undefined,
    },
    customerPick: {
      type: new Schema({ vehicleId: String, at: Date }, { _id: false }),
      default: undefined,
    },
    lastActivityAt: { type: Date, default: Date.now },
    fmClock: { type: Schema.Types.Mixed, default: undefined },
    fmClockTest: { type: Boolean, default: undefined },
  },
  { timestamps: true, collection: 'dealdesk_deals' },
);

DealDeskDealSchema.pre('save', function syncStockKey() {
  applyVehicleStockKey(this as any);
});

DealDeskDealSchema.index({ organizationId: 1, dealNumber: 1 }, { unique: true });
// Partial unique index: only documents that already store a string id are included.
// Existing deals have no dealersCloud id, so building this index does not reject them.
DealDeskDealSchema.index(
  { organizationId: 1, 'externalRefs.dealersCloud.id': 1 },
  {
    unique: true,
    partialFilterExpression: { 'externalRefs.dealersCloud.id': { $type: 'string' } },
    name: 'deal_org_dealerscloud_id_unique',
  },
);
DealDeskDealSchema.index({ organizationId: 1, stage: 1, stageEnteredAt: 1 });
DealDeskDealSchema.index({ organizationId: 1, 'dead.at': -1 });
DealDeskDealSchema.index({ organizationId: 1, 'duplicateOf.at': -1 });
DealDeskDealSchema.index({ organizationId: 1, 'salesperson.id': 1, createdAt: -1 });
DealDeskDealSchema.index({ stage: 1, 'offer.expiresAt': 1 });
DealDeskDealSchema.index(
  { organizationId: 1, 'dcHandoff.status': 1, 'dcHandoff.requestedAt': 1 },
  {
    partialFilterExpression: { 'dcHandoff.status': { $type: 'string' } },
    name: 'deal_org_dc_handoff_status',
  },
);
DealDeskDealSchema.index({ organizationId: 1, createdAt: -1 });
DealDeskDealSchema.index({ organizationId: 1, 'customer.leadId': 1, updatedAt: -1 }, { name: 'org_customer_lead' });
DealDeskDealSchema.index({ organizationId: 1, 'customer.phone': 1, updatedAt: -1 }, { name: 'org_customer_phone' });
// Case-insensitive stock checks use the stored uppercase key. Partial so empty stocks are not indexed.
DealDeskDealSchema.index(
  { organizationId: 1, 'vehicle.stockKey': 1 },
  { name: 'org_vehicle_stockKey', partialFilterExpression: { 'vehicle.stockKey': { $gt: '' } } },
);
DealDeskDealSchema.index(
  { 'customerStatusLink.tokenHash': 1 },
  {
    unique: true,
    name: 'deal_customer_status_token_hash',
    partialFilterExpression: { 'customerStatusLink.tokenHash': { $type: 'string' } },
  },
);
DealDeskDealSchema.index(
  { 'customerStatusLink.pendingAutoText': 1 },
  {
    name: 'deal_customer_status_pending_text',
    partialFilterExpression: { 'customerStatusLink.pendingAutoText': true },
  },
);
DealDeskDealSchema.index(
  { 'turnCarsLink.tokenHash': 1 },
  { name: 'turn_cars_link_token', partialFilterExpression: { 'turnCarsLink.tokenHash': { $type: 'string' } } },
);
DealDeskDealSchema.index(
  { organizationId: 1, 'vehicleSold.at': -1 },
  { name: 'org_vehicle_sold', partialFilterExpression: { 'vehicleSold.at': { $type: 'date' } } },
);
DealDeskDealSchema.index(
  { organizationId: 1, stage: 1, 'vehicle.vin': 1 },
  { name: 'org_stage_vehicle_vin', partialFilterExpression: { 'vehicle.vin': { $type: 'string' } } },
);

export default (mongoose.models.DealDeskDeal as mongoose.Model<IDealDeskDeal>) ||
  mongoose.model<IDealDeskDeal>('DealDeskDeal', DealDeskDealSchema);
