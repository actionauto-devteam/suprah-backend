import mongoose, { Schema, Document } from 'mongoose';
import { LEAD_STATUS_VALUES } from '../constants/leadStatus';
import { contactIdentity } from '../utils/contactIdentity';
import { CustomerArea, leadCustomerArea, sameCustomerArea } from '../utils/customerArea';
import { CUSTOMER_IDENTITY_INDEXES, IDENTITY_SCHEMA_OPTIONS } from '../constants/customerIdentityIndexes';
import { IActorRef, ActorRefSchema } from './communication.model';
import { AiHumanAttention, aiHumanAttentionFields } from './aiHumanAttention';
import { leadsModel } from '../config/leadsDb';

export interface ILead extends Document {
  organizationId: mongoose.Types.ObjectId;
  customerId?: mongoose.Types.ObjectId;
  normalizedEmail?: string | null;
  normalizedPhone?: string | null;
  identityEmailExcluded?: boolean;
  customerLink?: {
    status: 'pending' | 'linked' | 'unresolved' | 'ambiguous' | 'conflict' | 'retry';
    reason?: string;
    candidateIds?: mongoose.Types.ObjectId[];
    checkedAt?: Date;
    nextRetryAt?: Date | null;
  };
  createdBy: mongoose.Types.ObjectId;

  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  smsConsent?: {
    status?: 'granted' | 'declined' | 'revoked' | 'unknown';
    at?: Date | null;
    source?: string | null;
  };
  senderEmail?: string;
  senderName?: string;
  sourceProvider?: string;

  subject?: string;
  emailThreadSubject?: string;
  body?: string;

  /** Clean, human-readable content (ADF parsed or cleaned email body) */
  parsedContent?: string;

  threadId?: string;
  previousThreadIds?: string[];
  messageId?: string;
  ingestionFingerprint?: string;
  isRead?: boolean;
  isPending?: boolean;
  aiFirstReplyTriggeredAt?: Date;
  aiPausedAt?: Date | null;
  aiPausedBy?: IActorRef | null;
  aiGeneratingAt?: Date | null;
  aiAutoPausedUntil?: Date | null;
  aiResponseVersion?: number;
  aiLastDispatchVersion?: number;
  aiAttentionPendingIds?: string[];
  aiHumanAttention?: AiHumanAttention;
  labels?: string[];

  channel: 'email' | 'sms' | 'adf' | 'phone' | 'web' | 'webchat';

  assignedTo?: mongoose.Types.ObjectId;
  assignedAt?: Date;
  assignmentUnseenBy?: mongoose.Types.ObjectId | null;
  helperReps?: Array<{ userId: mongoose.Types.ObjectId; name?: string; addedAt: Date }>;
  splitRep?: {
    userId: mongoose.Types.ObjectId;
    name?: string;
    markedAt: Date;
    markedBy?: { userId?: mongoose.Types.ObjectId; name?: string };
  };
  splitHistory?: Array<{
    from?: mongoose.Types.ObjectId | null;
    fromName?: string;
    to?: mongoose.Types.ObjectId | null;
    toName?: string;
    changedAt: Date;
    changedBy?: mongoose.Types.ObjectId;
    changedByName?: string;
    reason?: 'reassigned' | 'unassigned';
  }>;
  onlineRep?: mongoose.Types.ObjectId | null;
  onlineRepHistory?: Array<{
    from?: mongoose.Types.ObjectId | null;
    to?: mongoose.Types.ObjectId | null;
    changedAt: Date;
    changedBy?: mongoose.Types.ObjectId;
    changedByName?: string;
    via: 'first_text' | 'manual' | 'automation' | 'extension' | 'combine' | 'undo' | 'became_sales_rep' | 'move_script';
  }>;
  soldCredit?: { sellerId?: mongoose.Types.ObjectId | null; partnerId?: mongoose.Types.ObjectId | null; savedAt: Date };
  firstContactBy?: 'customer' | 'team' | null;
  firstContactVia?: 'team_text' | 'team_call' | 'added_by_team' | null;
  campaignSentAt?: {
    priceDrop?: Date | null;
    reengagement?: Date | null;
    smsCampaign?: Date | null;
    emailCampaign?: Date | null;
  };
  assignmentHistory?: Array<{
    from?: mongoose.Types.ObjectId;
    to?: mongoose.Types.ObjectId;
    changedAt: Date;
    changedBy?: mongoose.Types.ObjectId;
  }>;

  source: string;

  /** DealersCloud prospect id for a credit application, used to avoid duplicate deals. */
  externalRefs?: {
    dealersCloud?: {
      id?: string;
      source?: string;
      provider?: string;
      leadType?: string;
    };
  };

  /** Other people named on a credit application. Contact details only — no SSN, DOB, or income. */
  coApplicants?: Array<{
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    relationship?: string;
  }>;

  /** Constrained at the DB layer to LEAD_STATUS_VALUES (constants/leadStatus.ts). */
  status: string;

  vehicle: {
    year: string;
    make: string;
    model: string;
    vin?: string;
    stock?: string;
    trim?: string;
    condition?: string;
    odometer?: string;
    price?: string;
  };

  vehicleId?: mongoose.Types.ObjectId;
  location?: string;
  dealershipLine?: string;

  appointment?: {
    date: Date;
    time: string;
    notes?: string;
    location?: string;
  };

  comments: string;
  address?: string;
  customerArea?: CustomerArea | null;
  tags?: string[];
  opportunityValue?: number | null;
  aiSummary?: string;
  aiSummaryGeneratedAt?: Date;
  sourceSubmittedAt?: Date;
  sourceInquiryId?: mongoose.Types.ObjectId;
  intakeIdentity?: 'unverified';
  combinedInto?: { leadId: mongoose.Types.ObjectId; at: Date; previousStatus: string; via?: 'combine' | 'link' };
  openedBy?: Array<{ userId: string; name?: string; at: Date }>;
  intakeSlots?: string[];
  lastInquiryAt?: Date;
  inquiryCount?: number;

  followUp?: {
    lastCustomerActivityAt?: Date;
    lastRepResponseAt?: Date;
    lastAttemptAt?: Date;
    lastAnsweredAt?: Date;
    awaitingReplySince?: Date;
    /** Last human reply that started the rep-active stretch the AI already sent its one-line notice for. */
    repActiveNoticeStretchAt?: Date;
    lastActivityAt?: Date;
    lastEngagementAt?: Date;
    lastReminderSentAt?: Date;
    reminderCount?: number;
    nurtureCount?: number;
    lastNurtureAt?: Date;
    nurtureStatus?: 'processing' | 'sent' | 'failed' | 'skipped' | 'pending_reconciliation';
    nurtureAttemptCount?: number;
    nurtureLastAttemptAt?: Date;
    nurtureNextRetryAt?: Date;
    nurtureFailureReason?: string;
    nurturePendingProviderMessageId?: string;
    lastAutomatedOutreachAt?: Date;
    aiFollowUpCount?: number;
    aiFollowUpStatus?: 'processing' | 'sent' | 'failed' | 'skipped' | 'pending_reconciliation';
    aiFollowUpAttemptCount?: number;
    aiFollowUpLastAttemptAt?: Date;
    aiFollowUpNextRetryAt?: Date;
    aiFollowUpFailureReason?: string;
    aiFollowUpPendingProviderMessageId?: string;
    lastReengagementAt?: Date;
    reengagementCount?: number;

    reminderHistory?: Array<{
      sentAt: Date;
      userId?: mongoose.Types.ObjectId;
      thresholdMinutes: number;
      notificationId?: mongoose.Types.ObjectId;
      note?: string;
    }>;
  };

  centralIngestion?: boolean;

  statusHistory?: Array<{
    from: string;
    to: string;
    changedAt: Date;
    changedBy?: mongoose.Types.ObjectId;
    reason?: string;
    automationId?: string;
    /** Set when Deal Desk marked the lead Sold. These entries do not start CRM automations. */
    dealDeskDealId?: string;
  }>;

  /** Internal notes added by CRM users */
  notes?: Array<{
    text: string;
    createdAt: Date;
    createdBy?: mongoose.Types.ObjectId;
    authorType?: 'user' | 'ai';
    authorName?: string;
    mentionedUserIds?: mongoose.Types.ObjectId[];
    mentionedGroupIds?: mongoose.Types.ObjectId[];
    milestone?: boolean;
    noteKind?: 'appointment';
    sourceTaskId?: mongoose.Types.ObjectId;
  }>;

  createdAt: Date;
  updatedAt: Date;
}

const LeadSchema: Schema<ILead> = new Schema<ILead>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer' },
    normalizedEmail: { type: String },
    normalizedPhone: { type: String },
    identityEmailExcluded: { type: Boolean, default: false },
    customerLink: {
      status: { type: String, enum: ['pending', 'linked', 'unresolved', 'ambiguous', 'conflict', 'retry'] },
      reason: String,
      candidateIds: [{ type: Schema.Types.ObjectId, ref: 'Customer' }],
      checkedAt: Date,
      nextRetryAt: Date,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    firstName: {
      type: String,
      default: 'Unknown',
    },

    lastName: {
      type: String,
      default: '',
    },

    email: {
      type: String,
    },

    phone: {
      type: String,
    },

    smsConsent: {
      status: { type: String, enum: ['granted', 'declined', 'revoked', 'unknown'] },
      at: Date,
      source: String,
    },

    senderEmail: {
      type: String,
    },

    senderName: {
      type: String,
    },

    sourceProvider: {
      type: String,
      trim: true,
    },

    subject: {
      type: String,
    },

    emailThreadSubject: {
      type: String,
      maxlength: 200,
    },

    body: {
      type: String,
    },

    parsedContent: {
      type: String,
    },

    threadId: {
      type: String,
    },

    previousThreadIds: {
      type: [String],
      default: undefined,
    },

    messageId: {
      type: String,
      sparse: true,
    },

    ingestionFingerprint: {
      type: String,
      immutable: true,
      select: false,
    },

    isRead: {
      type: Boolean,
      default: false,
    },

    isPending: {
      type: Boolean,
      default: false,
    },

    aiFirstReplyTriggeredAt: {
      type: Date,
      default: null,
    },

    aiPausedAt: { type: Date, default: null },
    aiPausedBy: { type: ActorRefSchema, default: null },
    aiGeneratingAt: { type: Date, default: null },
    ...aiHumanAttentionFields,
    aiAutoPausedUntil: { type: Date },

    labels: [
      {
        type: String,
      },
    ],

    channel: {
      type: String,
      enum: ['email', 'sms', 'adf', 'phone', 'web', 'webchat'],
      default: 'email',
      index: true,
    },

    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    assignedAt: {
      type: Date,
      default: null,
    },

    assignmentUnseenBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    helperReps: {
      type: [
        new mongoose.Schema(
          {
            userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
            name: { type: String, trim: true, maxlength: 120 },
            addedAt: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },

    splitRep: {
      type: new mongoose.Schema(
        {
          userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
          name: { type: String, trim: true, maxlength: 120 },
          markedAt: { type: Date, required: true },
          markedBy: {
            userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            name: { type: String, trim: true, maxlength: 120 },
          },
        },
        { _id: false },
      ),
      default: undefined,
    },

    splitHistory: {
      type: [
        new mongoose.Schema(
          {
            from: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            fromName: { type: String, trim: true, maxlength: 120 },
            to: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            toName: { type: String, trim: true, maxlength: 120 },
            changedAt: { type: Date, required: true },
            changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            changedByName: { type: String, trim: true, maxlength: 120 },
            reason: { type: String, enum: ['reassigned', 'unassigned'] },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },

    onlineRep: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },

    onlineRepHistory: {
      type: [
        new mongoose.Schema(
          {
            from: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            to: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            changedAt: { type: Date, required: true },
            changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            changedByName: { type: String, trim: true, maxlength: 120 },
            via: {
              type: String,
              enum: ['first_text', 'manual', 'automation', 'extension', 'combine', 'undo', 'became_sales_rep', 'move_script'],
              required: true,
            },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },

    soldCredit: {
      type: new mongoose.Schema(
        {
          sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
          partnerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
          savedAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: undefined,
    },

    firstContactBy: {
      type: String,
      enum: ['customer', 'team', null],
      default: null,
    },

    firstContactVia: {
      type: String,
      enum: ['team_text', 'team_call', 'added_by_team', null],
      default: null,
    },

    campaignSentAt: {
      priceDrop: { type: Date, default: null },
      reengagement: { type: Date, default: null },
      smsCampaign: { type: Date, default: null },
      emailCampaign: { type: Date, default: null },
    },

    assignmentHistory: [
      {
        from: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },

        to: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },

        changedAt: {
          type: Date,
          default: Date.now,
        },

        changedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },
      },
    ],

    source: {
      type: String,
      default: 'Email',
    },

    externalRefs: {
      dealersCloud: {
        id: { type: String, trim: true },
        source: { type: String, trim: true },
        provider: { type: String, trim: true },
        leadType: { type: String, trim: true },
      },
    },

    coApplicants: {
      type: [
        new mongoose.Schema(
          {
            firstName: { type: String, trim: true },
            lastName: { type: String, trim: true },
            email: { type: String, trim: true },
            phone: { type: String, trim: true },
            relationship: { type: String, trim: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },

    status: {
      type: String,
      enum: LEAD_STATUS_VALUES,
      default: 'New',
    },

    vehicle: {
      year: String,
      make: String,
      model: String,
      vin: String,
      stock: String,
      trim: String,
      condition: String,
      odometer: String,
      price: String,
    },

    vehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vehicle',
      default: null,
    },

    location: {
      type: String,
      trim: true,
    },

    dealershipLine: {
      type: String,
      trim: true,
    },

    appointment: {
      date: Date,
      time: String,
      notes: String,
      location: String,
    },

    comments: {
      type: String,
    },

    address: {
      type: String,
      default: '',
    },

    customerArea: {
      type: new Schema(
        {
          code: { type: String },
          basis: { type: String },
          detail: { type: String, default: '' },
        },
        { _id: false },
      ),
      default: undefined,
    },

    tags: [
      {
        type: String,
        trim: true,
      },
    ],

    opportunityValue: {
      type: Number,
      min: 0,
      default: null,
    },

    aiSummary: { type: String, trim: true },
    aiSummaryGeneratedAt: { type: Date },
    sourceSubmittedAt: { type: Date },
    sourceInquiryId: { type: Schema.Types.ObjectId, ref: 'LeadInquiry' },
    intakeIdentity: { type: String, enum: ['unverified'] },
    combinedInto: {
      type: new mongoose.Schema(
        {
          leadId: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
          at: { type: Date, required: true },
          previousStatus: { type: String, required: true },
          via: { type: String, enum: ['combine', 'link'] },
        },
        { _id: false },
      ),
      default: undefined,
    },
    openedBy: {
      type: [
        new mongoose.Schema(
          {
            userId: { type: String, required: true },
            name: { type: String, trim: true, maxlength: 120 },
            at: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    intakeSlots: { type: [String], default: undefined },
    lastInquiryAt: { type: Date },
    inquiryCount: { type: Number, min: 0 },

    followUp: {
      lastCustomerActivityAt: {
        type: Date,
        default: Date.now,
        index: true,
      },

      lastRepResponseAt: {
        type: Date,
        default: null,
      },

      lastAttemptAt: {
        type: Date,
      },

      lastAnsweredAt: {
        type: Date,
        default: null,
      },

      awaitingReplySince: {
        type: Date,
      },

      repActiveNoticeStretchAt: {
        type: Date,
      },

      lastActivityAt: {
        type: Date,
        default: null,
      },

      lastEngagementAt: {
        type: Date,
        default: null,
      },

      lastReminderSentAt: {
        type: Date,
        default: null,
        index: true,
      },

      reminderCount: {
        type: Number,
        default: 0,
      },

      nurtureCount: {
        type: Number,
        default: 0,
      },

      lastNurtureAt: {
        type: Date,
        default: null,
      },

      nurtureStatus: {
        type: String,
        enum: ['processing', 'sent', 'failed', 'skipped', 'pending_reconciliation'],
      },

      nurturePendingProviderMessageId: {
        type: String,
      },

      nurtureAttemptCount: {
        type: Number,
        default: 0,
      },

      nurtureLastAttemptAt: {
        type: Date,
        default: null,
      },

      nurtureNextRetryAt: {
        type: Date,
        default: null,
      },

      nurtureFailureReason: {
        type: String,
        maxlength: 500,
      },

      lastAutomatedOutreachAt: {
        type: Date,
        default: null,
      },

      aiFollowUpCount: {
        type: Number,
        default: 0,
      },

      aiFollowUpStatus: {
        type: String,
        enum: ['processing', 'sent', 'failed', 'skipped', 'pending_reconciliation'],
      },

      aiFollowUpAttemptCount: {
        type: Number,
        default: 0,
      },

      aiFollowUpLastAttemptAt: {
        type: Date,
        default: null,
      },

      aiFollowUpNextRetryAt: {
        type: Date,
        default: null,
      },

      aiFollowUpFailureReason: {
        type: String,
        maxlength: 500,
      },

      aiFollowUpPendingProviderMessageId: {
        type: String,
      },

      lastReengagementAt: {
        type: Date,
        default: null,
      },

      reengagementCount: {
        type: Number,
        default: 0,
      },

      reminderHistory: [
        {
          sentAt: {
            type: Date,
            default: Date.now,
          },

          userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
          },

          thresholdMinutes: {
            type: Number,
          },

          notificationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Notification',
          },

          note: {
            type: String,
          },
        },
      ],
    },

    centralIngestion: {
      type: Boolean,
      default: false,
    },

    statusHistory: [
      {
        from: {
          type: String,
        },

        to: {
          type: String,
        },

        changedAt: {
          type: Date,
          default: Date.now,
        },

        changedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },

        reason: {
          type: String,
        },

        automationId: {
          type: String,
        },

        dealDeskDealId: {
          type: String,
        },
      },
    ],

    notes: [
      {
        text: {
          type: String,
          required: true,
          trim: true,
          maxlength: 5000,
        },

        createdAt: {
          type: Date,
          default: Date.now,
        },

        createdBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },

        authorType: {
          type: String,
          enum: ['user', 'ai'],
        },

        authorName: {
          type: String,
        },

        mentionedUserIds: [
          {
            type: mongoose.Schema.Types.ObjectId,
          },
        ],

        mentionedGroupIds: [
          {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'CrmLeadGroup',
          },
        ],

        milestone: {
          type: Boolean,
        },

        noteKind: {
          type: String,
          enum: ['appointment'],
        },

        sourceTaskId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'AiAgentTask',
        },
      },
    ],
  },
  {
    timestamps: true,
    ...IDENTITY_SCHEMA_OPTIONS,
  },
);

// Index for efficient per-organization queries used for pagination
LeadSchema.index({
  organizationId: 1,
  createdAt: -1,
});

// Same partial unique index as deals: leads without a string id are not in it.
LeadSchema.index(
  { organizationId: 1, 'externalRefs.dealersCloud.id': 1 },
  {
    unique: true,
    partialFilterExpression: { 'externalRefs.dealersCloud.id': { $type: 'string' } },
    name: 'lead_org_dealerscloud_id_unique',
  },
);

LeadSchema.index(
  { organizationId: 1, ingestionFingerprint: 1 },
  {
    unique: true,
    partialFilterExpression: { ingestionFingerprint: { $type: 'string' } },
    name: 'lead_org_ingestion_fingerprint_unique',
  },
);

LeadSchema.index(
  { organizationId: 1, messageId: 1 },
  {
    unique: true,
    partialFilterExpression: { messageId: { $type: 'string' } },
    name: 'lead_org_messageid_unique',
  },
);

LeadSchema.index(
  { organizationId: 1, sourceInquiryId: 1 },
  {
    unique: true,
    partialFilterExpression: { sourceInquiryId: { $type: 'objectId' } },
    name: 'lead_org_source_inquiry_unique',
  },
);

LeadSchema.index(
  { organizationId: 1, intakeSlots: 1 },
  {
    unique: true,
    partialFilterExpression: { intakeSlots: { $type: 'string' } },
    name: 'lead_org_intake_slot_unique',
  },
);

// Index for efficient per-user queries
LeadSchema.index({
  createdBy: 1,
  createdAt: -1,
});

// Index for channel-based filtering
LeadSchema.index({
  createdBy: 1,
  channel: 1,
  createdAt: -1,
});

// Index for unanswered inquiry reminder scans
LeadSchema.index({
  organizationId: 1,
  status: 1,
  'followUp.lastCustomerActivityAt': 1,
});

LeadSchema.index({
  organizationId: 1,
  assignedTo: 1,
  createdAt: -1,
});

LeadSchema.index({
  organizationId: 1,
  location: 1,
});
LeadSchema.index(
  { organizationId: 1, 'helperReps.userId': 1 },
  { partialFilterExpression: { 'helperReps.userId': { $exists: true } }, name: 'lead_org_helper_reps' },
);
LeadSchema.index(
  { organizationId: 1, 'splitRep.userId': 1 },
  { partialFilterExpression: { 'splitRep.userId': { $exists: true } }, name: 'lead_org_split_rep' },
);
LeadSchema.index(
  { organizationId: 1, onlineRep: 1 },
  { partialFilterExpression: { onlineRep: { $exists: true } }, name: 'lead_org_online_rep' },
);
LeadSchema.index(
  { organizationId: 1, 'combinedInto.leadId': 1 },
  { partialFilterExpression: { 'combinedInto.leadId': { $exists: true } }, name: 'lead_org_combined_into' },
);
LeadSchema.index(
  { organizationId: 1, vehicleId: 1 },
  { partialFilterExpression: { vehicleId: { $type: 'objectId' } }, name: 'lead_org_vehicle_id' },
);
LeadSchema.index(
  { organizationId: 1, 'vehicle.vin': 1 },
  { name: 'lead_org_vehicle_vin' },
);
LeadSchema.index(
  { organizationId: 1, 'vehicle.stock': 1 },
  { name: 'lead_org_vehicle_stock' },
);

for (const { collection, key, name } of CUSTOMER_IDENTITY_INDEXES) {
  if (collection === 'leads') LeadSchema.index(key, { name });
}

LeadSchema.pre('validate', function () {
  if (this.isNew && this.openedBy === undefined) this.openedBy = [];
  this.$locals.syncCustomerIdentity = this.isNew || this.isModified('email') || this.isModified('phone') || this.isModified('identityEmailExcluded');
  if (this.$locals.syncCustomerIdentity) {
    const identity = contactIdentity({ email: this.identityEmailExcluded ? undefined : this.email, phone: this.phone });
    this.normalizedEmail = identity.normalizedEmail;
    this.normalizedPhone = identity.normalizedPhone;
    this.customerLink = { status: 'pending', nextRetryAt: new Date() };
  }
  if (this.isNew || this.isModified('phone') || this.isModified('address')) {
    this.customerArea = leadCustomerArea({ address: this.address, phone: this.phone }) || undefined;
  }
});

async function refreshLeadCustomerArea(document: any) {
  try {
    const LeadModel = mongoose.model('Lead');
    const current: any = await LeadModel.findOne({ _id: document._id }).select('phone address customerArea').lean();
    if (!current) return;
    const area = leadCustomerArea(current);
    if (!sameCustomerArea(area, current.customerArea)) {
      await LeadModel.updateOne(
        { _id: current._id, phone: current.phone ?? null, address: current.address ?? null },
        area ? { $set: { customerArea: area } } : { $unset: { customerArea: 1 } },
        { timestamps: false },
      );
    }
    Object.assign(document, { customerArea: area || null });
    if (typeof document.unmarkModified === 'function') document.unmarkModified('customerArea');
  } catch {
    return;
  }
}

async function synchronizeLeadDocument(document: any) {
  if (!document?._id || !document.organizationId) return;
  const { syncLeadCustomerSafely } = await import('../services/customerIdentity.service');
  await syncLeadCustomerSafely(String(document.organizationId), String(document._id));
  const current: any = await mongoose.model('Lead').findOne({ _id: document._id, organizationId: document.organizationId })
    .select('customerId customerLink normalizedEmail normalizedPhone').lean().catch(() => null);
  if (current) Object.assign(document, { customerId: current.customerId, customerLink: current.customerLink, normalizedEmail: current.normalizedEmail, normalizedPhone: current.normalizedPhone });
}

LeadSchema.post('save', async function (document) {
  if (document.$locals.syncCustomerIdentity) await synchronizeLeadDocument(document);
  const { linkOpenDealsToLeadSafe } = await import('../services/dealDesk/crmLeadLink');
  await linkOpenDealsToLeadSafe(document);
});

LeadSchema.pre('findOneAndUpdate', function () {
  const update = this.getUpdate() as any;
  const contactFields = ['email', 'phone', 'identityEmailExcluded'];
  const shouldSync = Boolean(this.getOptions().upsert) || contactFields.some(field =>
    Object.prototype.hasOwnProperty.call(update?.$set || update || {}, field)
    || Object.prototype.hasOwnProperty.call(update?.$unset || {}, field));
  (this as any).syncCustomerIdentity = shouldSync;
  (this as any).syncCustomerArea = Boolean(this.getOptions().upsert) || ['phone', 'address'].some(field =>
    Object.prototype.hasOwnProperty.call(update?.$set || update || {}, field)
    || Object.prototype.hasOwnProperty.call(update?.$unset || {}, field));
  if (this.getOptions().upsert && update && !Array.isArray(update)) {
    const setsOpened = Object.prototype.hasOwnProperty.call(update, 'openedBy')
      || ['$set', '$setOnInsert', '$push', '$addToSet', '$unset'].some((operator) =>
        Boolean(update[operator]) && Object.prototype.hasOwnProperty.call(update[operator], 'openedBy'));
    if (!setsOpened) {
      update.$setOnInsert = { ...(update.$setOnInsert || {}), openedBy: [] };
      this.setUpdate(update);
    }
  }
  if (shouldSync && update && !Array.isArray(update)) {
    update.$set = { ...(update.$set || {}), 'customerLink.status': 'pending', 'customerLink.nextRetryAt': new Date() };
    this.setUpdate(update);
  }
});

LeadSchema.post('findOneAndUpdate', async function (result) {
  const syncIdentity = Boolean((this as any).syncCustomerIdentity);
  const syncArea = Boolean((this as any).syncCustomerArea);
  if (!syncIdentity && !syncArea) return;
  let document = result?.value || result;
  if (!document?._id) document = await this.model.findOne(this.getFilter()).select('_id organizationId').lean();
  if (!document?._id) return;
  if (syncIdentity) await synchronizeLeadDocument(document);
  if (syncArea) await refreshLeadCustomerArea(document);
  const lead = document?.phone !== undefined || document?.email !== undefined
    ? document
    : await this.model.findOne({ _id: document._id }).select('organizationId phone email alternatePhone normalizedPhone normalizedEmail normalizedAlternatePhone status combinedInto').lean();
  const { linkOpenDealsToLeadSafe } = await import('../services/dealDesk/crmLeadLink');
  await linkOpenDealsToLeadSafe(lead);
});

export default leadsModel<ILead>('Lead', LeadSchema);
