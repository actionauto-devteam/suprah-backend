import mongoose, { Document, Schema } from 'mongoose';
import { queueAgentWebhookForMessage } from '../services/supraspaceAgentWebhook.service';


export interface ISupraSpaceAttachment {
  url: string;
  fileKey: string;
  originalName: string;
  mimeType: string;
  size: number;
  thumbnailUrl?: string;
  duration?: number;
  width?: number;
  height?: number;
}


export interface ISupraSpaceReaction {
  emoji: string;
  users: mongoose.Types.ObjectId[];
}


export interface ISupraSpaceGif {
  url: string;
  width?: number;
  height?: number;
  title?: string;
}


export interface ISupraSpacePollOption {
  id: string;
  text: string;
  votes: mongoose.Types.ObjectId[];
}

export interface ISupraSpacePoll {
  question: string;
  options: ISupraSpacePollOption[];
  allowMultiple: boolean;
  closed: boolean;
}


export interface ISupraSpaceEvent {
  title: string;
  description?: string;
  location?: string;
  startTime: Date;
  endTime?: Date | null;
  going: mongoose.Types.ObjectId[];
  maybe: mongoose.Types.ObjectId[];
  declined: mongoose.Types.ObjectId[];
}


export interface ISupraSpaceMessageMetadata {
  isCustomerMessage?: boolean;
  customerUserId?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  customerAvatar?: string | null;
  crmUserName?: string | null;
  crmUserRole?: string | null;
  // Source linkage for system-generated messages. DayPulse uses this pair to
  // guarantee that retries map one report to one Suprah Space message.
  source?: string | null;
  dayPulseReportId?: mongoose.Types.ObjectId | null;
  activityType?: 'message_pinned' | 'message_unpinned' | null;
  activityTargetMessageId?: mongoose.Types.ObjectId | null;
}


export type SupraSpaceMessageType =
  | 'text' | 'image' | 'file' | 'system' | 'voice' | 'gif' | 'poll' | 'event';


export interface ISupraSpaceMessage extends Document {
  conversationId: mongoose.Types.ObjectId;
  sender: mongoose.Types.ObjectId;
  content: string;
  type: SupraSpaceMessageType;
  attachments: ISupraSpaceAttachment[];
  gif?: ISupraSpaceGif | null;
  poll?: ISupraSpacePoll | null;
  event?: ISupraSpaceEvent | null;
  replyTo?: mongoose.Types.ObjectId;
  reactions: ISupraSpaceReaction[];
  readBy: mongoose.Types.ObjectId[];
  pinnedBy: mongoose.Types.ObjectId[];
  pinnedAt?: Date | null;
  metadata: ISupraSpaceMessageMetadata;
  scheduledAt?: Date | null;
  scheduledStatus?: 'pending' | 'sent' | 'cancelled' | null;
  sentAt?: Date | null;
  isEdited: boolean;
  isDeleted: boolean;
  deletedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}


const AttachmentSchema = new Schema<ISupraSpaceAttachment>(
  {
    url:          { type: String, required: true },
    fileKey:      { type: String, required: true },
    originalName: { type: String, required: true },
    mimeType:     { type: String, required: true },
    size:         { type: Number, required: true },
    thumbnailUrl: { type: String, default: null },
    duration:     { type: Number, default: null },
    width:        { type: Number, default: null },
    height:       { type: Number, default: null },
  },
  { _id: false }
);

const ReactionSchema = new Schema<ISupraSpaceReaction>(
  {
    emoji: { type: String, required: true },
    users: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
  },
  { _id: false }
);

const GifSchema = new Schema<ISupraSpaceGif>(
  {
    url:    { type: String, required: true },
    width:  { type: Number, default: null },
    height: { type: Number, default: null },
    title:  { type: String, default: null },
  },
  { _id: false }
);

const PollOptionSchema = new Schema<ISupraSpacePollOption>(
  {
    id:    { type: String, required: true },
    text:  { type: String, required: true },
    votes: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
  },
  { _id: false }
);

const PollSchema = new Schema<ISupraSpacePoll>(
  {
    question:      { type: String, required: true },
    options:       { type: [PollOptionSchema], default: [] },
    allowMultiple: { type: Boolean, default: false },
    closed:        { type: Boolean, default: false },
  },
  { _id: false }
);

const EventSchema = new Schema<ISupraSpaceEvent>(
  {
    title:       { type: String, required: true },
    description: { type: String, default: '' },
    location:    { type: String, default: '' },
    startTime:   { type: Date, required: true },
    endTime:     { type: Date, default: null },
    going:       [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    maybe:       [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    declined:    [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
  },
  { _id: false }
);

const MessageMetadataSchema = new Schema<ISupraSpaceMessageMetadata>(
  {
    isCustomerMessage: { type: Boolean, default: false },
    customerUserId:    { type: String, default: null },
    customerName:      { type: String, default: null },
    customerEmail:     { type: String, default: null },
    customerAvatar:    { type: String, default: null },
    crmUserName:       { type: String, default: null },
    crmUserRole:       { type: String, default: null },
    source:            { type: String, default: null },
    dayPulseReportId:  { type: Schema.Types.ObjectId, ref: 'DayPulse', default: null },
    activityType: {
      type: String,
      enum: ['message_pinned', 'message_unpinned'],
      default: null,
    },
    activityTargetMessageId: { type: Schema.Types.ObjectId, ref: 'SupraSpaceMessage', default: null },
  },
  { _id: false }
);


const SupraSpaceMessageSchema = new Schema<ISupraSpaceMessage>(
  {
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'SupraSpaceConversation',
      required: true,
      index: true,
    },
    sender:      { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true },
    content:     { type: String, default: '', maxlength: 10000 },
    type: {
      type: String,
      enum: ['text', 'image', 'file', 'system', 'voice', 'gif', 'poll', 'event'],
      default: 'text',
    },
    attachments: [AttachmentSchema],
    gif:         { type: GifSchema, default: null },
    poll:        { type: PollSchema, default: null },
    event:       { type: EventSchema, default: null },
    replyTo:     { type: Schema.Types.ObjectId, ref: 'SupraSpaceMessage', default: null },
    reactions:   [ReactionSchema],
    readBy:      [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    pinnedBy:    [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    pinnedAt:    { type: Date, default: null },
    metadata:    { type: MessageMetadataSchema, default: () => ({}) },
    scheduledAt: { type: Date, default: null, index: true },
    scheduledStatus: {
      type: String,
      enum: ['pending', 'sent', 'cancelled'],
      default: null,
      index: true,
    },
    sentAt:      { type: Date, default: null },
    isEdited:    { type: Boolean, default: false },
    isDeleted:   { type: Boolean, default: false },
    deletedAt:   { type: Date, default: null },
  },
  { timestamps: true }
);


SupraSpaceMessageSchema.index({ conversationId: 1, createdAt: -1 });
SupraSpaceMessageSchema.index({ conversationId: 1, isDeleted: 1, scheduledStatus: 1, createdAt: -1 });
SupraSpaceMessageSchema.index({ scheduledStatus: 1, scheduledAt: 1 });
SupraSpaceMessageSchema.index({ content: 'text' });
SupraSpaceMessageSchema.index({ conversationId: 1, 'metadata.isCustomerMessage': 1 });
// One DayPulse report can create at most one Suprah Space message. The partial
// index leaves every existing/manual message untouched and only applies to
// messages explicitly generated from DayPulse.
SupraSpaceMessageSchema.index(
  { 'metadata.source': 1, 'metadata.dayPulseReportId': 1 },
  {
    unique: true,
    partialFilterExpression: {
      'metadata.source': 'daypulse',
      'metadata.dayPulseReportId': { $type: 'objectId' },
    },
  },
);

SupraSpaceMessageSchema.pre('save', function (next) {
  const locals = this.$locals as Record<string, unknown>;
  locals.agentWebhookWasNew = this.isNew;
  locals.agentWebhookRelease = !this.isNew
    && this.isModified('scheduledStatus')
    && this.scheduledStatus === 'sent';
  next();
});

SupraSpaceMessageSchema.post('save', function (doc) {
  try {
    const locals = this.$locals as Record<string, unknown>;
    if (!locals.agentWebhookWasNew && !locals.agentWebhookRelease) return;
    queueAgentWebhookForMessage(doc);
  } catch {
    // Saving the message must not fail because webhook queueing failed.
  }
});


const SupraSpaceMessage = mongoose.model<ISupraSpaceMessage>(
  'SupraSpaceMessage',
  SupraSpaceMessageSchema
);

export default SupraSpaceMessage;
