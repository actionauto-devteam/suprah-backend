import mongoose, { Document, Schema } from 'mongoose';

export interface IMeetingParticipant {
  crmUserId?: mongoose.Types.ObjectId;   // absent for external guests
  fullName: string;
  avatar?: string;
  role: 'host' | 'participant';
  joinedAt: Date;
  leftAt?: Date;
  isGuest?: boolean;
  guestId?: string;                      // stable id from the guest pass (JWT)
  guestEmail?: string;                   // collected at guest join, used for distribution
  sessions?: { attendeeId: string; lastSeenAt: Date }[];
  handRaised?: boolean;
  handRaisedAt?: Date;
  /** Host took away this person's permission to send audio. */
  hostMuted?: boolean;
}

export interface IMeetingWaiting {
  crmUserId?: mongoose.Types.ObjectId;   // absent for external guests
  fullName: string;
  isGuest?: boolean;
  guestId?: string;
  guestEmail?: string;
  avatar?: string;
  /** 'left' = a Deal Desk customer stepped out of the line on their own. */
  status: 'waiting' | 'admitted' | 'denied' | 'left';
  requestedAt: Date;
  respondedAt?: Date;
  /** Deal Desk queue heartbeat — lets reps see who is still on the page. */
  lastSeenAt?: Date;
  source?: 'dealdesk';
}

export type MeetingRoomType = 'standard' | 'dealdesk';

export interface IMeetingDealDesk {
  description?: string;
  /** scrypt hash. `select: false` — load explicitly with +dealDesk.passwordHash. */
  passwordHash?: string;
  passwordUpdatedAt?: Date;
  /** Listed on the public Deal Desk page and accepting new customers. */
  isOpen: boolean;
  /** Hidden from management lists (closed by the rep). */
  archivedAt?: Date | null;
  /** Code of the ended room this one was reopened from. */
  reopenedFrom?: string;
}

export interface IMeetingSummary {
  overview: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: string[];
}

export interface IMeetingDealRef {
  dealId: mongoose.Types.ObjectId;
  dealNumber?: number;
  customerName?: string;
  customerEmail?: string;
  vehicleLabel?: string;
  stockNumber?: string;
  purchaseType?: 'cash' | 'finance' | 'purchase_contract';
  amountFinanced?: number | null;
  stage?: string;
  stageLabel?: string;
  salespersonName?: string;
  financeManagerName?: string;
}

export interface IMeetingExperience {
  layout?: string;
  theme?: string;
  updatedAt?: Date;
  /** CRM user id when the editor has an account. Guests are identified by updatedByParticipantId. */
  updatedById?: mongoose.Types.ObjectId;
  /** Participant id: CRM user id, or `guest:<guestId>`. */
  updatedByParticipantId?: string;
  updatedByName?: string;
}

export interface IMeetingAudioPolicy {
  noiseCancellation?: boolean;
  volumeLeveling?: boolean;
  echoReduction?: boolean;
  updatedAt?: Date;
  updatedByParticipantId?: string;
  updatedByName?: string;
}

export interface IMeeting extends Document {
  organizationId: mongoose.Types.ObjectId;
  code: string;
  title: string;
  hostCrmUserId: mongoose.Types.ObjectId;
  calendarSourceId?: string;
  calendarOccurrenceKey?: string;
  status: 'scheduled' | 'live' | 'ended';
  visibility: 'public' | 'private';  // private → join-by-code users wait for the host
  /** Deal Desk rooms are always stored as private so every existing gate
   *  (waiting room, listings, alerts) treats them as host-admitted. */
  roomType: MeetingRoomType;
  dealDesk?: IMeetingDealDesk;
  /** Snapshot of the Deal Desk deal this customer meeting was created from. */
  dealRef?: IMeetingDealRef;
  /** Unguessable customer link. `select: false` — load with +shareToken. */
  shareToken?: string;
  shareActive?: boolean;
  dealLinkNonce?: number;
  experience?: IMeetingExperience;
  audio?: IMeetingAudioPolicy;
  signals?: {
    reactions?: { id: string; emoji: string; name: string; participantId: string; at: Date }[];
  };
  scheduledAt?: Date;              // UTC instant of the MDT wall time chosen
  seriesId?: string;               // groups the sessions of a recurring meeting
  invitees: mongoose.Types.ObjectId[];
  inviteAll: boolean;
  inviteDepartments: string[];     // department keys tagged at creation (members
                                   // are resolved into `invitees` at create time)
  reminderSentAt?: Date;
  invitationNotificationPending: boolean;
  liveNotificationPending: boolean;
  reminderClaimToken?: string | null;
  reminderClaimUntil?: Date | null;
  captionsEnabled: boolean;
  captionLanguage: string;
  captionStartClaimUntil?: Date | null;
  chimeMeetingId?: string;
  mediaRegion?: string;
  participants: IMeetingParticipant[];
  waiting: IMeetingWaiting[];      // waiting-room requests (join-by-code users)
  removedParticipantIds: string[];
  /** Accumulated time with both the host and another person present. */
  timerElapsedMs: number;
  timerActiveSince?: Date;
  recording: {
    status: 'idle' | 'recording' | 'processing' | 'ready' | 'failed';
    capturePipelineId?: string;
    capturePipelineArn?: string;
    concatPipelineId?: string;
    startedAt?: Date;
    stoppedAt?: Date;
    s3Prefix?: string;
    videoKey?: string;
    error?: string;
  };
  ai: {
    status: 'idle' | 'transcribing' | 'summarizing' | 'ready' | 'failed';
    transcriptionJobName?: string;
    transcriptKey?: string;
    summary?: IMeetingSummary;
    generatedAt?: Date;
    error?: string;
  };
  distribution?: {
    claimToken?: string | null;
    claimUntil?: Date | null;
    sentAt?: Date;
    sentBy?: mongoose.Types.ObjectId;
    recipients: {
      email: string; name?: string;
      kind: 'internal' | 'guest';
      status: 'sent' | 'failed'; error?: string;
    }[];
  };
  startedAt?: Date;
  endedAt?: Date;
  endedReason?: string;
  openedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const MeetingSchema = new Schema<IMeeting>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    code: { type: String, required: true, trim: true, uppercase: true, index: true },
    title: { type: String, required: true, trim: true, default: 'Instant meeting' },
    hostCrmUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true },
    calendarSourceId: { type: String, index: true },
    calendarOccurrenceKey: { type: String },
    status: { type: String, enum: ['scheduled', 'live', 'ended'], default: 'live', index: true },
    visibility: { type: String, enum: ['public', 'private'], default: 'public' },
    roomType: { type: String, enum: ['standard', 'dealdesk'], default: 'standard' },
    dealDesk: {
      description: { type: String, trim: true, maxlength: 280 },
      passwordHash: { type: String, select: false },
      passwordUpdatedAt: { type: Date },
      isOpen: { type: Boolean, default: false },
      archivedAt: { type: Date, default: null },
      reopenedFrom: { type: String },
    },
    dealRef: {
      dealId: { type: Schema.Types.ObjectId, ref: 'DealDeskDeal' },
      dealNumber: { type: Number },
      customerName: { type: String },
      customerEmail: { type: String },
      vehicleLabel: { type: String },
      stockNumber: { type: String },
      purchaseType: { type: String, enum: ['cash', 'finance', 'purchase_contract'] },
      amountFinanced: { type: Number, default: null },
      stage: { type: String },
      stageLabel: { type: String },
      salespersonName: { type: String },
      financeManagerName: { type: String },
    },
    shareToken: { type: String, select: false },
    shareActive: { type: Boolean, default: false },
    dealLinkNonce: { type: Number, default: 0 },
    experience: {
      layout: {
        type: String,
        enum: ['conference', 'together', 'classroom', 'presentation', 'gallery', 'speaker', 'sidebar'],
        default: 'conference',
      },
      theme: {
        type: String,
        enum: ['default', 'midnight', 'daylight', 'slate', 'forest', 'showroom'],
        default: 'default',
      },
      updatedAt: { type: Date },
      updatedById: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
      updatedByParticipantId: { type: String },
      updatedByName: { type: String },
    },
    audio: {
      noiseCancellation: { type: Boolean, default: true },
      volumeLeveling: { type: Boolean, default: true },
      echoReduction: { type: Boolean, default: true },
      updatedAt: { type: Date },
      updatedByParticipantId: { type: String },
      updatedByName: { type: String },
    },
    signals: {
      reactions: [{
        _id: false,
        id: { type: String, required: true },
        emoji: { type: String, required: true },
        name: { type: String, default: '' },
        participantId: { type: String, default: '' },
        at: { type: Date, required: true },
      }],
    },
    scheduledAt: { type: Date, default: null, index: true },
    seriesId: { type: String, default: null, index: true },
    invitees: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    inviteAll: { type: Boolean, default: false },
    inviteDepartments: [{ type: String, trim: true }],
    reminderSentAt: { type: Date, default: null },
    // Explicit opt-in on creation avoids notifying historical meetings on deploy.
    invitationNotificationPending: { type: Boolean, default: false },
    liveNotificationPending: { type: Boolean, default: false },
    reminderClaimToken: { type: String, default: null },
    reminderClaimUntil: { type: Date, default: null },
    captionsEnabled: { type: Boolean, default: false },
    captionLanguage: { type: String, default: 'en-US' },
    captionStartClaimUntil: { type: Date, default: null },
    chimeMeetingId: { type: String },
    mediaRegion: { type: String },
    participants: [
      {
        crmUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: false },
        fullName: { type: String, required: true },
        avatar: { type: String, default: null },
        role: { type: String, enum: ['host', 'participant'], default: 'participant' },
        joinedAt: { type: Date, default: Date.now },
        leftAt: { type: Date },
        isGuest: { type: Boolean, default: false },
        guestId: { type: String },
        guestEmail: { type: String },
        handRaised: { type: Boolean, default: false },
        handRaisedAt: { type: Date },
        hostMuted: { type: Boolean, default: false },
        sessions: [{
          attendeeId: { type: String, required: true },
          lastSeenAt: { type: Date, required: true, default: Date.now },
        }],
      },
    ],
    waiting: [
      {
        crmUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', required: false },
        fullName: { type: String, required: true },
        isGuest: { type: Boolean, default: false },
        guestId: { type: String },
        guestEmail: { type: String },
        avatar: { type: String, default: null },
        status: { type: String, enum: ['waiting', 'admitted', 'denied', 'left'], default: 'waiting' },
        requestedAt: { type: Date, default: Date.now },
        respondedAt: { type: Date },
        lastSeenAt: { type: Date },
        source: { type: String, enum: ['dealdesk'] },
      },
    ],
    removedParticipantIds: [{ type: String }],
    timerElapsedMs: { type: Number, default: 0 },
    timerActiveSince: { type: Date, default: null },
    recording: {
      status: { type: String, enum: ['idle', 'recording', 'processing', 'ready', 'failed'], default: 'idle' },
      capturePipelineId: { type: String },
      capturePipelineArn: { type: String },
      concatPipelineId: { type: String },
      startedAt: { type: Date },
      stoppedAt: { type: Date },
      s3Prefix: { type: String },
      videoKey: { type: String },
      error: { type: String },
    },
    ai: {
      status: { type: String, enum: ['idle', 'transcribing', 'summarizing', 'ready', 'failed'], default: 'idle' },
      transcriptionJobName: { type: String },
      transcriptKey: { type: String },
      summary: {
        overview: { type: String },
        keyPoints: [{ type: String }],
        decisions: [{ type: String }],
        actionItems: [{ type: String }],
      },
      generatedAt: { type: Date },
      error: { type: String },
    },
    distribution: {
      claimToken: { type: String, default: null },
      claimUntil: { type: Date, default: null },
      sentAt: { type: Date },
      sentBy: { type: Schema.Types.ObjectId, ref: 'CrmUser' },
      recipients: [
        {
          email: { type: String, required: true },
          name: { type: String },
          kind: { type: String, enum: ['internal', 'guest'], default: 'internal' },
          status: { type: String, enum: ['sent', 'failed'], default: 'sent' },
          error: { type: String },
        },
      ],
    },
    startedAt: { type: Date },
    endedAt: { type: Date },
    endedReason: { type: String },
    openedAt: { type: Date },
  },
  { timestamps: true }
);

MeetingSchema.index({ status: 1, scheduledAt: 1 });
MeetingSchema.index({ organizationId: 1, code: 1 }, { unique: true });
MeetingSchema.index({ organizationId: 1, status: 1, scheduledAt: 1 });
// Public Deal Desk page + rep management view.
MeetingSchema.index({ organizationId: 1, roomType: 1, status: 1, 'dealDesk.isOpen': 1 });
MeetingSchema.index({ organizationId: 1, roomType: 1, hostCrmUserId: 1, createdAt: -1 });
MeetingSchema.index({ shareToken: 1 }, { unique: true, sparse: true });
MeetingSchema.index({ organizationId: 1, 'dealRef.dealId': 1, createdAt: -1 });

const Meeting = mongoose.model<IMeeting>('SuprahMeeting', MeetingSchema);
export default Meeting;
