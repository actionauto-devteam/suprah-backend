import mongoose, { Document, Schema } from 'mongoose';


export interface ISupraSpaceTheme {
  accent?: string | null;
  bubble?: string | null;
  wallpaper?: string | null;
  emoji?: string | null;
}


export interface ISupraSpaceConversationMetadata {
  type?: 'customer_concern' | 'customer_call' | null;
  source?: 'aftermarket' | null;
  customerUserId?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  organizationId?: string | null;
  kind?: string | null;
  resolved?: boolean;
  resolvedAt?: Date | null;
  caseNumber?: number | null;
}


export interface ISupraSpaceNotificationPreference {
  type: 'all' | 'main' | 'foryou' | 'none';
  muted: boolean;
  muteUntil?: Date | null;
}

export interface ISupraSpaceMemberSettings {
  nickname?: string | null;
  quickReactions?: string[];
}

export interface ISupraSpaceLastReaction {
  messageId?: mongoose.Types.ObjectId | null;
  userId?: mongoose.Types.ObjectId | null;
  userName?: string | null;
  emoji?: string | null;
  targetUserId?: mongoose.Types.ObjectId | null;
  createdAt?: Date | null;
}

export interface ISupraSpaceConversation extends Document {
  type: 'direct' | 'group';
  name?: string;
  emoji?: string | null;
  avatar?: string;
  avatarKey?: string;
  members: mongoose.Types.ObjectId[];
  admins: mongoose.Types.ObjectId[];
  pinnedBy: mongoose.Types.ObjectId[];
  archivedBy: mongoose.Types.ObjectId[];
  leftBy: mongoose.Types.ObjectId[];
  manualUnreadBy: mongoose.Types.ObjectId[];
  deletedFor: mongoose.Types.ObjectId[];
  clearedAt: Record<string, Date>;
  leftAt: Record<string, Date>;
  spaceId?: mongoose.Types.ObjectId | null;
  theme: ISupraSpaceTheme;
  metadata: ISupraSpaceConversationMetadata;
  notificationPrefs: Record<string, ISupraSpaceNotificationPreference>;
  memberSettings: Record<string, ISupraSpaceMemberSettings>;
  lastMessage?: mongoose.Types.ObjectId;
  lastMessageAt?: Date;
  lastReaction?: ISupraSpaceLastReaction | null;
  createdBy: mongoose.Types.ObjectId;
  grokEnabled: boolean;
  grokEnabledBy?: mongoose.Types.ObjectId | null;
  grokEnabledAt?: Date | null;
  isActive: boolean;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}


const ThemeSchema = new Schema<ISupraSpaceTheme>(
  {
    accent:    { type: String, default: null },
    bubble:    { type: String, default: null },
    wallpaper: { type: String, default: null },
    emoji:     { type: String, default: null },
  },
  { _id: false }
);

const MetadataSchema = new Schema<ISupraSpaceConversationMetadata>(
  {
    type:           { type: String, default: null },
    source:         { type: String, default: null },
    customerUserId: { type: String, default: null },
    customerName:   { type: String, default: null },
    customerEmail:  { type: String, default: null },
    organizationId: { type: String, default: null },
    kind:           { type: String, default: null },
    resolved:       { type: Boolean, default: false },
    resolvedAt:     { type: Date, default: null },
    caseNumber:     { type: Number, default: null },
  },
  { _id: false }
);

const LastReactionSchema = new Schema<ISupraSpaceLastReaction>(
  {
    messageId:    { type: Schema.Types.ObjectId, ref: 'SupraSpaceMessage', default: null },
    userId:       { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
    userName:     { type: String, default: null },
    emoji:        { type: String, default: null },
    targetUserId: { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
    createdAt:    { type: Date, default: null },
  },
  { _id: false }
);


const SupraSpaceConversationSchema = new Schema<ISupraSpaceConversation>(
  {
    type: {
      type: String,
      enum: ['direct', 'group'],
      required: true,
      default: 'direct',
    },
    name:       { type: String, trim: true, default: null },
    emoji:      { type: String, trim: true, default: null },
    avatar:     { type: String, default: null },
    avatarKey:  { type: String, default: null },
    members:    [{ type: Schema.Types.ObjectId, ref: 'CrmUser', required: true }],
    admins:     [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    pinnedBy:   [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    archivedBy: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    leftBy:     [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    manualUnreadBy: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    deletedFor: [{ type: Schema.Types.ObjectId, ref: 'CrmUser' }],
    clearedAt:  { type: Schema.Types.Mixed, default: () => ({}) },
    leftAt:     { type: Schema.Types.Mixed, default: () => ({}) },
    spaceId:    { type: Schema.Types.ObjectId, ref: 'SupraSpaceSpace', default: null },
    theme:      { type: ThemeSchema, default: () => ({}) },
    metadata:   { type: MetadataSchema, default: () => ({}) },
    notificationPrefs: { type: Schema.Types.Mixed, default: () => ({}) },
    memberSettings: { type: Schema.Types.Mixed, default: () => ({}) },
    lastMessage:   { type: Schema.Types.ObjectId, ref: 'SupraSpaceMessage', default: null },
    lastMessageAt: { type: Date, default: null },
    lastReaction:  { type: LastReactionSchema, default: null },
    createdBy:  { type: Schema.Types.ObjectId, ref: 'CrmUser', required: true },
    grokEnabled: { type: Boolean, default: false },
    grokEnabledBy: { type: Schema.Types.ObjectId, ref: 'CrmUser', default: null },
    grokEnabledAt: { type: Date, default: null },
    isActive:   { type: Boolean, default: true },
    deletedAt:  { type: Date, default: null },
  },
  { timestamps: true }
);


SupraSpaceConversationSchema.index({ members: 1 });
SupraSpaceConversationSchema.index({ members: 1, isActive: 1, lastMessageAt: -1 });
SupraSpaceConversationSchema.index({ lastMessageAt: -1 });

SupraSpaceConversationSchema.index({ 'metadata.type': 1, 'metadata.customerUserId': 1, lastMessageAt: -1 });
SupraSpaceConversationSchema.index({ 'metadata.resolved': 1, lastMessageAt: -1 });


const SupraSpaceConversation = mongoose.model<ISupraSpaceConversation>(
  'SupraSpaceConversation',
  SupraSpaceConversationSchema
);

export default SupraSpaceConversation;
