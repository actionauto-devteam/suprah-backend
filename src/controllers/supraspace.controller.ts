import { createSupraSpaceMessageOnce, validateClientMessageId } from '../services/supraspaceDelivery.service';
import { presentChannelGrok, setSupraSpaceChannelGrok } from '../services/supraspaceGrok.service';
import { userCanToggleGrok } from '../services/supraspaceAgentSettings.service';
import { validateSupraSpaceMembers, validateSupraSpaceReply, resolveSupraSpaceAttachments } from '../services/supraspaceValidation.service';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { randomBytes } from 'crypto';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceSpace from '../models/SupraSpaceSpace.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import DayPulse from '../models/Daypulse.model';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { getIO } from '../socket/supraspace.socket';
import { resolvePresenceForCrmRoster } from '../utils/presenceBridge';
import { emitPresenceUpdate, emitToCrmUser, emitToUser } from '../utils/socketEmitter';
import profileService from '../services/profile.service';
import { storageService, BucketType } from '../services/storage.service';
import { getCachedSignedUrl } from '../utils/signedUrlCache';
import { CrmPushService } from '../services/crmPush.service';
import Notification from '../models/Notification.model';
import logger from '../utils/logger';
import { IUser } from '../models/User.model';
import { generateCrmToken } from '../middleware/crmAuth.middleware';
import notificationService from '../services/notification.service';
import { stripMessageFormatting, truncateWithEllipsis } from '../utils/messagePreview';
import { createPushAvatarFallback } from '../utils/pushPayload';
import { resolveNextEmployeeId } from '../utils/employeeId.util';
import sharp from 'sharp';
import { assertDirectMessageAllowed, filterBlockedMessages, viewerIdsForCrm } from '../services/userBlock.service';
import {
  grantGroupMentionAccess,
  loadMentionGroupsForMember,
  mentionGroupContentQueries,
  resolveGroupMentionedMemberIds,
} from '../services/supraspaceMentionGroups.service';


const idIn = (arr: any[], id: any) => (arr || []).map(String).includes(id.toString());
const canManageConversation = (conversation: any, user: any) =>
  user.role === 'admin'
  || idIn(conversation.admins as any, user._id)
  || conversation.createdBy.toString() === user._id.toString();
const getConversationLeftAt = (conversation: any, userId: any) => {
  if (!idIn(conversation.leftBy as any, userId)) return null;
  const value = conversation.leftAt?.[userId.toString()];
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const canReadConversationHistory = (conversation: any, userId: any) =>
  idIn(conversation.members as any, userId) || Boolean(getConversationLeftAt(conversation, userId));
const assertConversationWritable = (conversation: any, userId: any) => {
  if (idIn(conversation.archivedBy as any, userId)) {
    throw new ApiError(403, 'This conversation is archived. Unarchive it to send messages.');
  }
};
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DAYPULSE_REPORT_CHANNEL_NAME = 'DayPulse Reports';
const DAYPULSE_REPORT_CHANNEL_NAME_REGEX = /^DayPulse Reports$/i;
const SHIFT_ALERTS_CHANNEL_NAME_REGEX = /^Shift Alerts$/i;
type SupraSpaceNotifType = 'all' | 'main' | 'foryou' | 'none';
type SupraSpaceNotifPref = { type: SupraSpaceNotifType; muted: boolean; muteUntil?: string | null };
const DEFAULT_NOTIFICATION_PREF: SupraSpaceNotifPref = { type: 'all', muted: false, muteUntil: null };
const SUPRA_SPACE_REPORT_TIME_ZONE = 'America/Denver';
const SUPRA_SPACE_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.avi', '.mkv', '.wmv', '.flv', '.3gp', '.mpeg', '.mpg', '.ogv']);
const SUPRA_SPACE_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.bmp', '.tif', '.tiff', '.avif']);
const SUPRA_SPACE_GIPHY_MAX_QUERY_LENGTH = 120;
const SUPRA_SPACE_GIPHY_MAX_RESULTS = 48;
const SUPRA_SPACE_EXTENSION_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.ogv': 'video/ogg',
};

const supraSpaceReportPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: SUPRA_SPACE_REPORT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function parseSupraSpaceReportDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isInteger(year) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) return null;
  return { year, month, day };
}

function supraSpaceReportMidnightUtcMs(year: number, month: number, day: number): number {
  const desiredWallClockAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let guess = desiredWallClockAsUtc;

  for (let i = 0; i < 4; i += 1) {
    const parts = supraSpaceReportPartsFormatter.formatToParts(new Date(guess));
    const values: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== 'literal') values[part.type] = part.value;
    }

    const representedWallClockAsUtc = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second),
      0,
    );

    const correction = desiredWallClockAsUtc - representedWallClockAsUtc;
    if (correction === 0) break;
    guess += correction;
  }

  return guess;
}

function getSupraSpaceReportRange(dateStr: string) {
  const parsed = parseSupraSpaceReportDate(dateStr);
  if (!parsed) return null;
  const startMs = supraSpaceReportMidnightUtcMs(parsed.year, parsed.month, parsed.day);
  const nextDay = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + 1));
  const endMs = supraSpaceReportMidnightUtcMs(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate());
  return { start: new Date(startMs), end: new Date(endMs) };
}

function getSupraSpaceUploadFiles(files: any, field = 'files'): Express.Multer.File[] {
  if (Array.isArray(files)) return field === 'files' ? files : [];
  return Array.isArray(files?.[field]) ? files[field] : [];
}

function getSupraSpaceBodyArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (value === undefined || value === null || value === '') return [];
  return [String(value)];
}

function getSupraSpaceFileExtension(name?: string | null): string {
  if (!name || !name.includes('.')) return '';
  return name.slice(name.lastIndexOf('.')).toLowerCase();
}

function normalizeSupraSpaceMimeType(file: Express.Multer.File): string {
  const extension = getSupraSpaceFileExtension(file.originalname);
  const inferred = SUPRA_SPACE_EXTENSION_MIME[extension];
  const current = file.mimetype || '';
  if (inferred && (!current || current === 'application/octet-stream' || current === 'audio/mp4')) return inferred;
  return current || inferred || 'application/octet-stream';
}

function isSupraSpaceImageUpload(file: Express.Multer.File, mimeType = normalizeSupraSpaceMimeType(file)): boolean {
  return mimeType.startsWith('image/') || SUPRA_SPACE_IMAGE_EXTENSIONS.has(getSupraSpaceFileExtension(file.originalname));
}

function isSupraSpaceVideoUpload(file: Express.Multer.File, mimeType = normalizeSupraSpaceMimeType(file)): boolean {
  return mimeType.startsWith('video/') || SUPRA_SPACE_VIDEO_EXTENSIONS.has(getSupraSpaceFileExtension(file.originalname));
}

function mapSupraSpaceThumbnails(files: any, body: any): Map<number, Express.Multer.File> {
  const thumbnails = getSupraSpaceUploadFiles(files, 'thumbnails');
  const indexes = getSupraSpaceBodyArray(body?.thumbnailIndexes).map(value => Number.parseInt(value, 10));
  const byIndex = new Map<number, Express.Multer.File>();
  thumbnails.forEach((file, index) => {
    const target = Number.isInteger(indexes[index]) ? indexes[index] : index;
    if (target >= 0) byIndex.set(target, file);
  });
  return byIndex;
}

async function uploadSupraSpaceAttachmentThumbnail(file?: Express.Multer.File): Promise<string | undefined> {
  if (!file) return undefined;
  return storageService.upload(file, 'chat-attachments/thumbnails', BucketType.PRIVATE, { allowLocalFallback: false });
}

async function getSupraSpaceImageDimensions(file: Express.Multer.File, isImage: boolean): Promise<{ width: number; height: number } | undefined> {
  if (!isImage || !file.buffer?.length) return undefined;
  try {
    const { width, height, orientation } = await sharp(file.buffer).metadata();
    if (!width || !height || width < 1 || height < 1) return undefined;
    // Browsers honor EXIF rotation for phone photos, while Sharp metadata is
    // reported in the stored pixel orientation. Persist display dimensions so
    // the optimistic and delivered bubbles reserve the same geometry.
    return [5, 6, 7, 8].includes(orientation || 1)
      ? { width: height, height: width }
      : { width, height };
  } catch (err) {
    // Media still uploads normally when a format cannot expose metadata. The
    // client has a one-time natural-size fallback for those legacy cases.
    logger.debug({ err, fileName: file.originalname }, '[SupraSpace] Image dimensions unavailable');
    return undefined;
  }
}

async function deleteSupraSpaceAttachmentFiles(attachment: any, logContext?: Record<string, unknown>) {
  const keys = new Set<string>();
  if (attachment?.fileKey) keys.add(attachment.fileKey);
  const thumbnailKey = attachment?.thumbnailUrl;
  if (thumbnailKey && !String(thumbnailKey).startsWith('http') && thumbnailKey !== attachment?.fileKey && thumbnailKey !== attachment?.url) keys.add(thumbnailKey);
  await Promise.all([...keys].map(key => storageService.delete(key).catch(err => logger.warn({ err, ...logContext }, '[SupraSpace] Attachment cleanup failed'))));
}

function emitToConversation(conv: any, event: string, payload: any) {
  try {
    const io = getIO();
    (conv.members || []).forEach((m: any) => {
      const memberId = m.toString ? m.toString() : String(m);
      // Personal archives keep history and membership intact, but should not
      // receive newly delivered conversation activity until unarchived.
      if (event === 'message:new' && idIn(conv.archivedBy as any, memberId)) return;
      io.to(`user:${memberId}`).emit(event, payload);
    });
  } catch (err) {
    console.warn(`[SupraSpace] Socket emit failed on ${event}:`, err);
  }
}

async function createConversationActivityMessage(
  conversation: any,
  sender: any,
  content: string,
  metadata: Record<string, unknown> = {},
) {
  const message = await SupraSpaceMessage.create({
    conversationId: conversation._id,
    sender: sender._id,
    content,
    type: 'system',
    readBy: [sender._id],
    metadata,
  });
  await message.populate('sender', 'fullName username avatar');
  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  await conversation.save({ validateModifiedOnly: true });
  return message.toObject();
}

async function getConversationMemberNames(memberIds: string[]) {
  if (!memberIds.length) return [];
  const members = await CrmUser.find({ _id: { $in: memberIds } }).select('fullName').lean();
  const names = new Map(members.map((member: any) => [member._id.toString(), member.fullName || 'Someone']));
  return memberIds.map(memberId => names.get(memberId) || 'Someone');
}

/** Keeps the denormalized summary aligned with messages visible in a conversation. */
async function recomputeConversationLastMessage(conversationId: any, expectedLastMessageId?: any) {
  const current = await SupraSpaceConversation.findById(conversationId).select('lastMessage lastMessageAt lastReaction').lean();
  const lastMessageId = expectedLastMessageId === undefined ? current?.lastMessage : expectedLastMessageId;
  const latest = await SupraSpaceMessage.findOne({
    conversationId,
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
  })
    .sort({ createdAt: -1, _id: -1 })
    .populate('sender', 'fullName username avatar')
    .lean();
  const storedReaction = (current as any)?.lastReaction;
  // A reaction may belong to the current latest message. Its own visibility
  // determines whether it remains valid; comparing it with `lastMessageId`
  // would incorrectly clear that still-visible reaction during a summary repair.
  const reactionMessage = storedReaction?.messageId
    ? await SupraSpaceMessage.exists({
      _id: storedReaction.messageId,
      conversationId,
      isDeleted: false,
      scheduledStatus: { $ne: 'pending' },
    })
    : null;
  const update: any = {
    $set: {
      lastMessage: latest?._id || null,
      // This is the shared message-ordering timestamp. Reactions are personal
      // activity (for the reactor and message author), so they must never make
      // the entire channel look more recent for every member.
      lastMessageAt: latest?.createdAt || null,
    },
  };
  if (!reactionMessage) {
    update.$unset = { lastReaction: '' };
  }

  return SupraSpaceConversation.findOneAndUpdate(
    { _id: conversationId, lastMessage: lastMessageId || null },
    update,
    { new: true },
  )
    .populate({ path: 'lastMessage', populate: { path: 'sender', select: 'fullName username avatar' } })
    .lean();
}

function emitNotificationToUser(userId: string, notification: any) {
  const payload = notification?.toObject ? notification.toObject() : notification;
  emitToCrmUser(userId, 'crm:notification:new', payload);
  try {
    getIO().to(`user:${userId}`).emit('notification:new', payload);
  } catch (err) {
    logger.warn({ err, userId }, '[SupraSpace] Socket notification emit failed');
  }
}

function crmOrganizationCandidates(organizationId: string) {
  return [
    { organizationId },
    { organizationId: null },
    { organizationId: { $exists: false } },
  ];
}

async function claimLegacyCrmOrganization<T extends { _id: any; organizationId?: any }>(
  crmUser: T | null,
  organizationId: string,
): Promise<T | null> {
  if (!crmUser || crmUser.organizationId) return crmUser;

  const result = await CrmUser.updateOne(
    {
      _id: crmUser._id,
      $or: [
        { organizationId: null },
        { organizationId: { $exists: false } },
      ],
    },
    { $set: { organizationId } },
  );

  if (result.matchedCount === 0) {
    return null;
  }

  return {
    ...crmUser,
    organizationId: new mongoose.Types.ObjectId(organizationId),
  };
}


type MainUserForCrmIdentity = {
  _id: any;
  name?: string | null;
  email?: string | null;
  avatar?: string | null;
};

async function ensureCrmIdentityForMainUser(
  mainUser: MainUserForCrmIdentity,
  organizationId: string,
) {
  const email = String(mainUser.email ?? '').trim().toLowerCase();
  if (!email) {
    throw new ApiError(400, 'A valid email is required for Suprah Space messaging.');
  }

  const validateExisting = async (candidate: any) => {
    if (!candidate) return null;
    if (!candidate.isActive) {
      throw new ApiError(403, 'The linked Suprah Space account is inactive.');
    }
    if (
      candidate.organizationId &&
      String(candidate.organizationId) !== String(organizationId)
    ) {
      throw new ApiError(
        409,
        'A Suprah Space account for this email belongs to another organization.',
      );
    }

    const claimed = await claimLegacyCrmOrganization(candidate, organizationId);
    if (!claimed) {
      throw new ApiError(
        409,
        'The Suprah Space account could not be linked to the active organization.',
      );
    }
    return claimed;
  };

  let crmUser = await CrmUser.findOne({ email })
    .select('_id isActive organizationId email')
    .lean();

  crmUser = await validateExisting(crmUser);
  if (crmUser) return crmUser;

  const employeeId = await resolveNextEmployeeId(organizationId);

  try {
    const created = await CrmUser.create({
      organizationId,
      fullName: String(mainUser.name ?? '').trim() || email,
      username: employeeId,
      email,
      password: randomBytes(32).toString('hex'),
      avatar: mainUser.avatar ?? null,
      role: 'employee',
      isActive: true,
    });

    return {
      _id: created._id,
      isActive: created.isActive,
      organizationId: created.organizationId,
      email: created.email,
    } as any;
  } catch (error: any) {
    if (error?.code !== 11000) throw error;

    const raced = await CrmUser.findOne({ email })
      .select('_id isActive organizationId email')
      .lean();
    const resolved = await validateExisting(raced);
    if (resolved) return resolved;
    throw error;
  }
}

/**
 * Deep link for a SupraSpace conversation.
 *
 * `/supraspace` is a real route on www.suprah-app.com and is left un-rewritten
 * on space.suprah-app.com (the Space proxy only rewrites paths that do not
 * already start with `/supraspace`). `/crm/supra-space` 404s on the Space
 * subdomain when a notification tap falls back to `data.url`.
 *
 * conversationId and messageId are always preserved as query params so the
 * service worker can still remap to `/` or `/crm/supra-space` at click time.
 */
export function supraSpaceMessageUrl(conversationId: string, messageId?: string): string {
  const params = new URLSearchParams();
  const convId = String(conversationId || '').trim();
  const msgId = String(messageId || '').trim();
  if (convId) params.set('conversationId', convId);
  if (msgId) params.set('messageId', msgId);
  const query = params.toString();
  return query ? `/supraspace?${query}` : '/supraspace';
}

function extractMemberId(member: any): string {
  if (!member) return '';
  if (typeof member === 'string') return member;
  if (typeof member === 'object' && member._id) {
    return member._id.toString ? member._id.toString() : String(member._id);
  }
  return member.toString ? member.toString() : String(member);
}

export async function pushToConversationMembers(conv: any, senderId: string, title: string, body: string, textForMention = '', messageId?: string): Promise<void> {
  try {
    const senderIdStr = senderId == null ? '' : String(senderId);
    const recipientIds = (conv.members || [])
      .map(extractMemberId)
      .filter((id: string) => !!id && id !== senderIdStr && !idIn(conv.archivedBy as any, id));

    if (!recipientIds.length) return;

    const pushTitle = conv.type === 'group' && conv.emoji ? `${conv.emoji} ${title}` : title;

    const senderDoc = await CrmUser.findById(senderIdStr).select('fullName avatar').lean();
    const senderName = (senderDoc as any)?.fullName || 'Someone';
    const senderAvatar = (senderDoc as any)?.avatar as string | undefined;
    const channelAvatar = conv.type === 'group'
      ? (conv.avatarKey
        ? await getCachedSignedUrl('supraspace-avatar', conv.avatarKey, AVATAR_SIGN_TTL)
        : conv.avatar)
      : undefined;
    const iconUrl = channelAvatar || senderAvatar || createPushAvatarFallback(senderIdStr, senderName);
    const senderPrefix = new RegExp(`^${escapeRegex(senderName)}:\\s*`, 'i');
    const singlePreview = body.replace(senderPrefix, '').trim() || 'New message';
    const notificationTitle = conv.type === 'group' ? pushTitle : senderName;
    const notificationMessage = conv.type === 'group' ? `${senderName}\n${singlePreview}` : singlePreview;

    const recentMessages = await SupraSpaceMessage.find({
      conversationId: conv._id,
      isDeleted: false,
      scheduledStatus: { $ne: 'pending' },
    })
      .sort({ createdAt: -1 })
      .limit(5)
      .populate('sender', 'fullName')
      .lean();
    const recentPreviewLines = recentMessages.reverse().map((m: any) => {
      const name = m.sender?.fullName || 'Someone';
      const cleanText = m.content?.trim() ? truncateWithEllipsis(stripMessageFormatting(m.content.trim()), 120) : '';
      const text = cleanText || (m.attachments?.length ? 'Sent an attachment' : m.gif ? 'Sent a GIF' : '...');
      return `${name}: ${text}`;
    });

    const recipients = await CrmUser.find({ _id: { $in: recipientIds } })
      .select('_id fullName username notificationPreferences pushSubscriptions organizationId')
      .lean();
    const organizationId = (recipients.find((user: any) => user.organizationId) as any)?.organizationId
      || conv.organizationId
      || '';
    await grantGroupMentionAccess({
      text: textForMention,
      conversation: conv,
      senderId: senderIdStr,
      organizationId,
    });
    const groupMentionedIds = await resolveGroupMentionedMemberIds({
      text: textForMention,
      organizationId,
      conversationMemberIds: (conv.members || []).map(extractMemberId),
    });

    await Promise.allSettled(recipientIds.map(async (memberId: string) => {
      const recipient = recipients.find((user: any) => user._id.toString() === memberId);
      const pref = getConversationNotificationPref(conv, memberId);
      const mentioned = recipient
        ? (isUserMentioned(textForMention, recipient as any) || groupMentionedIds.has(memberId))
        : /(^|[^\w@])@all(?=$|[^\w])/i.test(textForMention);
      const notifPrefs = (recipient as any)?.notificationPreferences;

      const isPrioritySender = Array.isArray(notifPrefs?.prioritySenders) && notifPrefs.prioritySenders.includes(senderIdStr);

      if (mentioned) return;

      if ((recipient as any)?.organizationId) {
        Notification.create({
          userId: memberId,
          organizationId: (recipient as any).organizationId.toString(),
          type: 'crm_message',
          category: 'crm',
          title: notificationTitle,
          message: notificationMessage,
          metadata: {
            conversationId: conv._id.toString(),
            messageId,
            route: supraSpaceMessageUrl(conv._id.toString(), messageId),
            kind: 'message',
          },
        })
          .then((notification) => emitNotificationToUser(memberId, notification))
          .catch((err) => logger.warn({ err, memberId }, '[SupraSpace] Failed to persist notification log entry'));
      }

      if (!isPrioritySender && !shouldNotifyForPreference(pref, mentioned)) return;

      const allSubs: any[] = Array.isArray((recipient as any)?.pushSubscriptions) ? (recipient as any).pushSubscriptions : [];
      const isMobileHint = (hint?: string) => !!hint && hint.toLowerCase().includes('mobile');
      const hasDedicatedMobileApp = allSubs.some((s) => s.appSource === 'supraspace' && isMobileHint(s.deviceHint));
      const excludeEndpoints = hasDedicatedMobileApp
        ? allSubs.filter((s) => s.appSource !== 'supraspace' && isMobileHint(s.deviceHint)).map((s) => s.endpoint)
        : undefined;

      let restrictToAppSources: string[] = ['main', 'supraspace'];

      if (!isPrioritySender) {
        const crmCategoryOff = notifPrefs?.crm === false;
        const messagesMuted = Array.isArray(notifPrefs?.mutedTypes) && notifPrefs.mutedTypes.includes('crm_message');
        if (crmCategoryOff || messagesMuted) restrictToAppSources = ['supraspace'];
      }

      const unreadCount = await SupraSpaceMessage.countDocuments({
        conversationId: conv._id,
        sender: { $ne: memberId },
        readBy: { $ne: memberId },
        isDeleted: false,
        scheduledStatus: { $ne: 'pending' },
      });
      let previewBody = notificationMessage;
      if (unreadCount >= 2) {
        const n = Math.min(unreadCount, recentPreviewLines.length);
        const lines = recentPreviewLines.slice(-n);
        previewBody = unreadCount > recentPreviewLines.length
          ? `${lines.join('\n')}\n+${unreadCount - recentPreviewLines.length} more`
          : lines.join('\n');
      }
      const pushResult = await CrmPushService.sendToUsers([memberId], {
        title: pushTitle,
        body: previewBody,
        icon: iconUrl,
        tag: conv._id?.toString() ?? 'supraspace',
        topic: conv._id?.toString(),
        actions: [
          { action: 'mark_read', title: 'Mark as Read' },
          { action: 'reply', title: 'Reply', type: 'text', placeholder: 'Type a message…' },
        ],
        data: {
          url: supraSpaceMessageUrl(conv._id.toString(), messageId),
          conversationId: conv._id.toString(),
          messageId,
        },
      }, { appSources: restrictToAppSources, excludeEndpoints });
      if (pushResult.sent === 0 && pushResult.subscriptions > 0) {
        logger.warn(
          { memberId, conversationId: conv._id?.toString(), pushResult },
          '[SupraSpace] Message push delivered to NO devices'
        );
      }
    }));
  } catch (err) {
    logger.warn({ err }, '[SupraSpace] pushToConversationMembers failed');
  }
}

function isDayPulseReportConversation(conversation: { name?: string | null }): boolean {
  return DAYPULSE_REPORT_CHANNEL_NAME_REGEX.test(conversation.name || '');
}

function isShiftAlertsConversation(conversation: { name?: string | null }): boolean {
  return SHIFT_ALERTS_CHANNEL_NAME_REGEX.test(conversation.name || '');
}

function withMemberNicknames(conv: any): any {
  const settings = conv?.memberSettings || {};
  const members = (conv?.members || []).map((m: any) => {
    if (!m) return m;
    const nickname = settings[m._id?.toString?.() || m._id]?.nickname;
    return nickname ? { ...m, displayNickname: nickname } : m;
  });
  return { ...conv, members };
}

function omitMemberSettings(conv: any, canToggleGrok = false): any {
  const { memberSettings, ...rest } = conv || {};
  try {
    return presentChannelGrok(rest, canToggleGrok);
  } catch (error) {
    logger.warn({ error }, '[SupraSpace] Channel Grok flags failed');
    return { ...rest, grokEnabled: rest?.grokEnabled === true, canToggleGrok: false };
  }
}

function getConversationNotificationPref(conv: any, userId: string): SupraSpaceNotifPref {
  const raw = conv?.notificationPrefs?.[userId];
  const type = raw?.type === 'main' || raw?.type === 'foryou' || raw?.type === 'none' ? raw.type : 'all';
  const muteUntil: string | null = raw?.muteUntil ? new Date(raw.muteUntil).toISOString() : null;
  const timedMuteActive = !!muteUntil && new Date(muteUntil).getTime() > Date.now();
  return { type, muted: !!raw?.muted || timedMuteActive, muteUntil: raw?.muted ? null : muteUntil };
}

function mentionBoundaryRegex(alias: string): RegExp | null {
  const normalized = alias.trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  return new RegExp(`(^|[^\\p{L}\\p{N}_@])@\\s*${escapeRegex(normalized).replace(/\\ /g, '\\s+')}(?=$|[^\\p{L}\\p{N}_])`, 'iu');
}

function mentionAliasesForName(fullName: string): string[] {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const aliases = new Set<string>();
  if (parts.length) aliases.add(parts[0]);
  if (parts.length >= 2) aliases.add(`${parts[0]} ${parts[parts.length - 1]}`);
  if (fullName.trim()) aliases.add(fullName.trim());
  return [...aliases];
}

function isUserMentioned(text: string, user: { fullName?: string | null; username?: string | null }): boolean {
  const mentionText = normalizeMentionText(text);
  if (/(^|[^\p{L}\p{N}_@])@\s*all(?=$|[^\p{L}\p{N}_])/iu.test(mentionText)) return true;
  const aliases = [
    ...(user.username ? [user.username] : []),
    ...mentionAliasesForName(user.fullName || ''),
  ];
  return aliases.some((alias) => mentionBoundaryRegex(alias)?.test(mentionText));
}

function mentionContentQueryForUser(user: { fullName?: string | null; username?: string | null }): any[] {
  const mentionPatterns = [
    /(^|[^\p{L}\p{N}_@])@\s*all(?=$|[^\p{L}\p{N}_])/iu,
    ...(user.username ? [user.username] : []),
    ...mentionAliasesForName(user.fullName || ''),
  ]
    .map((alias: string | RegExp) => (alias instanceof RegExp ? alias : mentionBoundaryRegex(alias)))
    .filter(Boolean) as RegExp[];

  return mentionPatterns.map((rx) => ({ content: rx }));
}

function normalizeMentionText(value: string): string {
  return (value || '')
    .normalize('NFKC')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ');
}

function shouldNotifyForPreference(pref: SupraSpaceNotifPref, isMentioned: boolean): boolean {
  if (pref.muted || pref.type === 'none') return false;
  if (pref.type === 'foryou') return isMentioned;
  return true;
}

export async function notifyMentionedMembers(params: {
  text: string;
  conversation: any;
  senderId: any;
  organizationId: string;
  messageId: string;
  route?: string;
}) {
  try {
    const text = normalizeMentionText(params.text).trim();
    if (!text) return;

    const senderIdStr = params.senderId?.toString?.() ? params.senderId.toString() : String(params.senderId ?? '');
    const hasAll = /(^|[^\p{L}\p{N}_@])@\s*all(?=$|[^\p{L}\p{N}_])/iu.test(text);
    if (!hasAll) {
      await grantGroupMentionAccess({
        text,
        conversation: params.conversation,
        senderId: senderIdStr,
        organizationId: params.organizationId,
      });
    }
    const memberIds = (params.conversation.members as any[])
      .map(extractMemberId)
      .filter((x: string) => !!x && x !== senderIdStr && !idIn(params.conversation.archivedBy as any, x));
    if (!memberIds.length) return;

    const members = await CrmUser.find({ _id: { $in: memberIds } })
      .select('_id fullName username notificationPreferences pushSubscriptions organizationId')
      .lean();
    const groupMentionedIds = hasAll
      ? new Set<string>()
      : await resolveGroupMentionedMemberIds({
        text,
        organizationId: params.organizationId,
        conversationMemberIds: memberIds,
      });
    const toNotify = hasAll
      ? members.map((x: any) => x._id.toString())
      : members
          .filter((member: any) => isUserMentioned(text, member) || groupMentionedIds.has(member._id.toString()))
          .map((x: any) => x._id.toString());

    const isPrioritySender = (memberId: string) => {
      const member = members.find((m: any) => m._id.toString() === memberId);
      const list = (member as any)?.notificationPreferences?.prioritySenders;
      return Array.isArray(list) && list.includes(senderIdStr);
    };

    const uniqueRecipients = [...new Set(toNotify)].filter((memberId) =>
      isPrioritySender(memberId) || shouldNotifyForPreference(getConversationNotificationPref(params.conversation, memberId), true)
    );

    if (!hasAll) {
      const missed = members.filter((member: any) => !toNotify.includes(member._id.toString()));
      if (missed.length) {
        logger.info(
          {
            conversationId: params.conversation._id?.toString(),
            messageId: params.messageId,
            text,
            notMatched: missed.map((m: any) => ({ id: m._id.toString(), fullName: m.fullName, username: m.username })),
          },
          '[SupraSpace] Mention text did not match these conversation members — check fullName/username against the @mention text above'
        );
      }
      const mutedOut = toNotify.filter((id) => !uniqueRecipients.includes(id));
      if (mutedOut.length) {
        logger.info(
          { conversationId: params.conversation._id?.toString(), messageId: params.messageId, mutedOut },
          '[SupraSpace] Mention matched but suppressed by conversation notification preference'
        );
      }
    }

    if (!uniqueRecipients.length) return;

    const senderDoc = await CrmUser.findById(senderIdStr).select('fullName avatar').lean();
    const senderName = (senderDoc as any)?.fullName || 'Someone';
    const preview = truncateWithEllipsis(stripMessageFormatting(text), 100);
    const isGroup = params.conversation.type === 'group';
    const context = isGroup ? (params.conversation.name || 'Channel') : senderName;
    const message = isGroup ? `${senderName}\nMentioned you: ${preview}` : `Mentioned you: ${preview}`;
    const pushIcon = (senderDoc as any)?.avatar || createPushAvatarFallback(senderIdStr, senderName);
    const route = params.route || supraSpaceMessageUrl(params.conversation._id.toString(), params.messageId);
    const convIdStr = params.conversation._id.toString();

    // Mention pushes go through the same SupraSpace pipeline as ordinary
    // channel messages. notificationService.createNotification('crm_message')
    // returns before any push when the main app has CRM notifications off or
    // crm_message muted, which dropped @mentions and @all entirely — including
    // on the dedicated SupraSpace app, and including priority senders.
    await Promise.allSettled(uniqueRecipients.map(async (memberId: string) => {
      const recipient = members.find((m: any) => m._id.toString() === memberId);
      const notifPrefs = (recipient as any)?.notificationPreferences;
      const priority = isPrioritySender(memberId);
      const orgId = (recipient as any)?.organizationId?.toString?.() || params.organizationId;

      if (orgId) {
        Notification.create({
          userId: memberId,
          organizationId: orgId,
          type: 'crm_message',
          category: 'crm',
          title: context,
          message,
          metadata: {
            conversationId: convIdStr,
            messageId: params.messageId,
            route,
            pushPresentation: 'conversation',
            pushIcon,
            kind: 'mention',
          },
        })
          .then((notification) => emitNotificationToUser(memberId, notification))
          .catch((err) => logger.warn({ err, memberId }, '[SupraSpace] Failed to persist mention notification log entry'));
      }

      const allSubs: any[] = Array.isArray((recipient as any)?.pushSubscriptions) ? (recipient as any).pushSubscriptions : [];
      const isMobileHint = (hint?: string) => !!hint && hint.toLowerCase().includes('mobile');
      const hasDedicatedMobileApp = allSubs.some((s) => s.appSource === 'supraspace' && isMobileHint(s.deviceHint));
      const excludeEndpoints = hasDedicatedMobileApp
        ? allSubs.filter((s) => s.appSource !== 'supraspace' && isMobileHint(s.deviceHint)).map((s) => s.endpoint)
        : undefined;

      let restrictToAppSources: string[] = ['main', 'supraspace'];
      if (!priority) {
        const crmCategoryOff = notifPrefs?.crm === false;
        const messagesMuted = Array.isArray(notifPrefs?.mutedTypes) && notifPrefs.mutedTypes.includes('crm_message');
        if (crmCategoryOff || messagesMuted) restrictToAppSources = ['supraspace'];
      }

      const pushResult = await CrmPushService.sendToUsers([memberId], {
        title: context,
        body: message,
        icon: pushIcon,
        tag: convIdStr,
        topic: convIdStr,
        actions: [
          { action: 'mark_read', title: 'Mark as Read' },
          { action: 'reply', title: 'Reply', type: 'text', placeholder: 'Type a message…' },
        ],
        data: {
          url: route,
          conversationId: convIdStr,
          messageId: params.messageId,
          pushPresentation: 'conversation',
          kind: 'mention',
        },
      }, { appSources: restrictToAppSources, excludeEndpoints });
      if (pushResult.sent === 0 && pushResult.subscriptions > 0) {
        logger.warn(
          { memberId, conversationId: convIdStr, pushResult },
          '[SupraSpace] Mention push delivered to NO devices'
        );
      }
    }));
  } catch (err) {
    logger.warn({ err }, '[SupraSpace] notifyMentionedMembers failed');
  }
}

function messageReactionNoticeKey(targetUserId: string, messageId: string, reactorId: string, emoji: string) {
  return `supraspace-reaction:${targetUserId}:${messageId}:${reactorId}:${emoji}`;
}

async function withdrawMessageReactionNotice(params: {
  targetUserId: string;
  reactorId: string;
  emoji: string;
  messageId: string;
}) {
  try {
    if (!params.targetUserId || params.targetUserId === params.reactorId) return;
    const notices = await Notification.find({
      userId: params.targetUserId,
      dedupeKey: messageReactionNoticeKey(params.targetUserId, params.messageId, params.reactorId, params.emoji),
    }).select('_id').lean();
    if (!notices.length) return;
    await Notification.deleteMany({ _id: { $in: notices.map((notice: any) => notice._id) } });
    notices.forEach((notice: any) => {
      const notificationId = notice._id.toString();
      emitToUser(params.targetUserId, 'notification:deleted', { notificationId });
      emitToCrmUser(params.targetUserId, 'crm:notification:deleted', { notificationId });
    });
  } catch (err) {
    logger.warn({ err, messageId: params.messageId }, '[SupraSpace] Failed to withdraw message reaction notification');
  }
}

async function notifyMessageReaction(params: {
  conversation: any;
  targetUserId: string;
  reactorId: string;
  reactorName: string;
  emoji: string;
  messageId: string;
  organizationId: string;
}) {
  try {
    if (!params.targetUserId || params.targetUserId === params.reactorId) return;
    const pref = getConversationNotificationPref(params.conversation, params.targetUserId);
    if (!shouldNotifyForPreference(pref, true)) return;
    const reactor = await CrmUser.findById(params.reactorId).select('avatar').lean();
    const isGroup = params.conversation.type === 'group';
    const context = isGroup ? (params.conversation.name || 'Channel') : params.reactorName;
    const message = isGroup
      ? `${params.reactorName}\nReacted ${params.emoji} to your message`
      : `Reacted ${params.emoji} to your message`;

    await notificationService.createNotification({
      userId: params.targetUserId,
      organizationId: params.organizationId,
      type: 'crm_message',
      title: context,
      message,
      metadata: {
        conversationId: params.conversation._id.toString(),
        messageId: params.messageId,
        route: supraSpaceMessageUrl(params.conversation._id.toString(), params.messageId),
        pushPresentation: 'conversation',
        pushIcon: (reactor as any)?.avatar || createPushAvatarFallback(params.reactorId, params.reactorName),
        kind: 'reaction',
        reaction: params.emoji,
        reactorId: params.reactorId,
      },
      dedupeKey: messageReactionNoticeKey(params.targetUserId, params.messageId, params.reactorId, params.emoji),
      groupWindowMinutes: 5,
    });
  } catch (err) {
    logger.warn({ err, messageId: params.messageId }, '[SupraSpace] Failed to notify message reaction');
  }
}

async function getOrCreateDayPulseReportConversation(organizationId: string, creatorId: any) {
  const orgMembers = await CrmUser.find({ organizationId, isActive: true }).select('_id').lean();
  const memberIds = orgMembers.map((m) => m._id);
  if (!memberIds.length) throw new ApiError(400, 'No active CRM users found for this organization');

  const candidates = await SupraSpaceConversation.find({
    type: 'group',
    isActive: true,
    name: { $regex: DAYPULSE_REPORT_CHANNEL_NAME_REGEX },
    members: { $in: memberIds },
  }).sort({ createdAt: 1 });

  let canonical = candidates[0];

  if (!canonical) {
    canonical = await SupraSpaceConversation.create({
      type: 'group',
      name: DAYPULSE_REPORT_CHANNEL_NAME,
      members: memberIds,
      admins: [creatorId],
      createdBy: creatorId,
    });
  }

  canonical.name = DAYPULSE_REPORT_CHANNEL_NAME;
  canonical.members = memberIds as any;
  canonical.deletedFor = [];
  canonical.isActive = true;
  await canonical.save({ validateModifiedOnly: true });

  const duplicates = candidates.filter((conversation) => conversation._id.toString() !== canonical._id.toString());
  for (const duplicate of duplicates) {
    duplicate.isActive = false;
    duplicate.deletedAt = new Date();
    await duplicate.save({ validateModifiedOnly: true });
    emitToConversation(duplicate, 'conversation:deleted', { conversationId: duplicate._id.toString() });
  }

  return canonical;
}

const DAYPULSE_DEPARTMENT_LABELS: Record<string, string> = {
  SalesAndFinance: 'Sales & Finance',
  Accounting: 'Accounting',
  Recon: 'Recon',
  Marketing: 'Marketing',
  OnlineTeam: 'Online Team',
  WebDevTeam: 'Web Dev',
  WholesaleTeam: 'Wholesale',
  BuyingTeam: 'Buying',
  OperationsTeam: 'Operations',
  LotTechTeam: 'Lot Tech',
  FundingTeam: 'Funding',
  ProspectsTeam: 'Prospects',
  PriceCheckTeam: 'Price Check',
};

function dayPulseBullets(text: string): string {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `- ${line.replace(/^[-•]\s+/, '')}`)
    .join('\n');
}

function dayPulseDateLabel(value: Date | string): string {
  const date = new Date(value);
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function dayPulseMountainTimeLabel(value: Date | string): string {
  return new Date(value).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'America/Denver',
  });
}

function buildDayPulseSupraSpaceContent(report: any): string {
  const department = DAYPULSE_DEPARTMENT_LABELS[report.department] || report.department || 'Team';
  const dateLabel = dayPulseDateLabel(report.reportDate);
  const timeLabel = dayPulseMountainTimeLabel(report.createdAt || new Date());

  return (
    `Department - ${department}\n` +
    `Name - ${report.authorName}\n\n` +
    `**Accomplishments**\n${dayPulseBullets(report.accomplishment)}\n\n` +
    `**Blockers**\n${dayPulseBullets(report.blockers)}\n\n` +
    `**In Progress**\n${dayPulseBullets(report.inProgress)}` +
    `\n\nDaily Report - Generated on ${dateLabel} at ${timeLabel}`
  );
}

function normalizeDayPulseSupraSpaceAttachments(report: any): any[] {
  if (!Array.isArray(report?.attachments)) return [];

  return report.attachments.map((attachment: any) => {
    const key = attachment.fileKey || attachment.url;
    return {
      url: key,
      fileKey: key,
      originalName: attachment.originalName,
      mimeType: attachment.mimeType,
      size: attachment.size,
      thumbnailUrl: attachment.thumbnailUrl ? key : null,
    };
  });
}

export async function syncDayPulseReportToSupraSpace(report: any): Promise<{
  conversationId: string;
  messageId: string;
  created: boolean;
}> {
  if (!report?._id) throw new ApiError(400, 'DayPulse report id is required');
  if (!report?.organizationId) throw new ApiError(400, 'DayPulse organization is required');
  if (!report?.userId) throw new ApiError(400, 'DayPulse author is required');

  const reportId = new mongoose.Types.ObjectId(report._id.toString());
  const organizationId = report.organizationId.toString();
  const senderId = report.userId;
  const conversation = await getOrCreateDayPulseReportConversation(organizationId, senderId);

  const existing = await SupraSpaceMessage.findOne({
    'metadata.source': 'daypulse',
    'metadata.dayPulseReportId': reportId,
  });

  if (existing) {
    return {
      conversationId: conversation._id.toString(),
      messageId: existing._id.toString(),
      created: false,
    };
  }

  const content = buildDayPulseSupraSpaceContent(report);
  const attachments = normalizeDayPulseSupraSpaceAttachments(report);
  const hasImage = attachments.some((attachment: any) => attachment.mimeType?.startsWith('image/'));
  const msgType: any = attachments.length
    ? hasImage && attachments.length === 1 ? 'image' : 'file'
    : 'system';

  let message: any;
  try {
    message = await SupraSpaceMessage.create({
      conversationId: conversation._id,
      sender: senderId,
      content,
      type: msgType,
      attachments,
      readBy: [senderId],
      metadata: {
        source: 'daypulse',
        dayPulseReportId: reportId,
      },
    });
  } catch (error: any) {
    if (error?.code === 11000) {
      const raced = await SupraSpaceMessage.findOne({
        'metadata.source': 'daypulse',
        'metadata.dayPulseReportId': reportId,
      });
      if (raced) {
        return {
          conversationId: conversation._id.toString(),
          messageId: raced._id.toString(),
          created: false,
        };
      }
    }
    throw error;
  }

  await message.populate('sender', 'fullName username avatar');

  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  conversation.deletedFor = [];
  await conversation.save({ validateModifiedOnly: true });

  let messageForClient = message.toObject() as any;
  try {
    messageForClient = await signAttachments(messageForClient);
  } catch (error) {
    logger.warn({ error, messageId: message._id.toString() }, '[DayPulse] Suprah Space attachment signing failed');
  }

  emitToConversation(conversation, 'conversation:updated', {
    _id: conversation._id.toString(),
    name: DAYPULSE_REPORT_CHANNEL_NAME,
    lastMessage: messageForClient,
    lastMessageAt: message.createdAt,
  });
  emitToConversation(conversation, 'message:new', {
    conversationId: conversation._id.toString(),
    message: messageForClient,
  });

  const senderName = report.authorName || 'Someone';
  const pushBody = truncateWithEllipsis(stripMessageFormatting(content), 120);
  pushToConversationMembers(
    conversation,
    senderId.toString(),
    DAYPULSE_REPORT_CHANNEL_NAME,
    `${senderName}: ${pushBody}`,
    '',
    message._id.toString(),
  );

  return {
    conversationId: conversation._id.toString(),
    messageId: message._id.toString(),
    created: true,
  };
}

async function signAttachments(message: any) {
  if (Array.isArray(message?.attachments)) {
    await Promise.all(message.attachments.map(async (a: any) => {
      const fileKey = a.fileKey || a.url;
      if (fileKey && !fileKey.startsWith('http')) {
        const signed = await getCachedSignedUrl('supraspace-attachment', fileKey);
        if (signed) {
          a.url = signed;
        }
      }
      const thumbnailKey = a.thumbnailUrl;
      if (thumbnailKey && !thumbnailKey.startsWith('http')) {
        const signedThumbnail = await getCachedSignedUrl('supraspace-attachment-thumbnail', thumbnailKey);
        if (signedThumbnail) a.thumbnailUrl = signedThumbnail;
      }
    }));
  }
  return message;
}

async function serializeDeliveredMessage(message: any, fallbackSender: any, replyTo?: string) {
  try {
    await message.populate('sender', 'fullName username avatar');
    if (replyTo) await message.populate({ path: 'replyTo', populate: { path: 'sender', select: 'fullName username avatar' } });
  } catch (error) {
    logger.warn({ error, messageId: message._id?.toString() }, '[SupraSpace] Message presentation lookup failed');
  }

  const result = message.toObject() as any;
  if (!result.sender || typeof result.sender.fullName !== 'string') {
    result.sender = {
      _id: fallbackSender._id?.toString(),
      fullName: fallbackSender.fullName || 'Someone',
      username: fallbackSender.username || 'user',
      avatar: fallbackSender.avatar,
    };
  }

  try {
    return await signAttachments(result);
  } catch (error) {
    logger.warn({ error, messageId: message._id?.toString() }, '[SupraSpace] Message attachment signing failed');
    return result;
  }
}

async function updateDeliveredConversationSummary(conversation: any, message: any, senderId: string) {
  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  conversation.deletedFor = (conversation.deletedFor as any[])
    .map(String)
    .filter(id => id !== senderId);

  try {
    await conversation.save();
  } catch (error) {
    logger.error({ error, conversationId: conversation._id?.toString(), messageId: message._id?.toString() }, '[SupraSpace] Message saved but conversation summary update failed');
  }
}

/** Socket, push, and mention side effects shared by human sends and the agent bot. */
export async function broadcastDeliveredSupraSpaceMessage(params: {
  conversation: any;
  message: any;
  sender: any;
  replyTo?: string | null;
  organizationId?: string;
  pushTitle: string;
  pushBody: string;
  mentionText?: string;
}): Promise<any> {
  const senderId = params.sender?._id?.toString?.()
    ? params.sender._id.toString()
    : String(params.sender?._id ?? params.sender ?? '');
  const conversationId = params.conversation?._id?.toString?.()
    ? params.conversation._id.toString()
    : String(params.conversation?._id ?? '');
  const resurrectedFor = (params.conversation?.deletedFor as any[] || [])
    .map(String)
    .filter(memberId => memberId !== senderId);

  await updateDeliveredConversationSummary(params.conversation, params.message, senderId);

  try {
    const access = await grantGroupMentionAccess({
      text: params.mentionText || '',
      conversation: params.conversation,
      senderId,
      organizationId: String(params.organizationId || ''),
    });
    if (access.addedMemberIds.length) {
      const convForClient = await SupraSpaceConversation.findById(conversationId)
        .populate('members', 'fullName username avatar role')
        .lean();
      if (convForClient) {
        emitToConversation(convForClient, 'conversation:updated', convForClient);
        const io = getIO();
        access.addedMemberIds.forEach((memberId) => {
          io.to(`user:${memberId}`).emit('conversation:new', convForClient);
        });
      }
    }
  } catch (error) {
    logger.warn({ error, conversationId }, '[SupraSpace] Group mention access grant failed');
  }

  const messageForClient = await serializeDeliveredMessage(params.message, params.sender, params.replyTo || undefined);
  emitToConversation(params.conversation, 'message:new', { conversationId, message: messageForClient });

  try {
    pushToConversationMembers(
      params.conversation,
      senderId,
      params.pushTitle,
      params.pushBody,
      params.mentionText || '',
      params.message._id.toString(),
    );
  } catch (error) {
    logger.warn({ error, conversationId, messageId: params.message._id.toString() }, '[SupraSpace] Message push dispatch failed');
  }

  if (resurrectedFor.length > 0) {
    try {
      const io = getIO();
      const convForClient = await SupraSpaceConversation.findById(conversationId)
        .populate('members', 'fullName username avatar role')
        .lean();
      if (convForClient) {
        resurrectedFor.forEach(memberId => {
          io.to(`user:${memberId}`).emit('conversation:new', convForClient);
        });
      }
    } catch { /* non-critical */ }
  }

  try {
    notifyMentionedMembers({
      text: params.mentionText || '',
      conversation: params.conversation,
      senderId: params.sender?._id ?? senderId,
      organizationId: String(params.organizationId || ''),
      messageId: params.message._id.toString(),
    });
  } catch (error) {
    logger.warn({ error, conversationId, messageId: params.message._id.toString() }, '[SupraSpace] Message mention notification dispatch failed');
  }

  return messageForClient;
}

const AVATAR_SIGN_TTL = 7 * 24 * 60 * 60;
const SUPRASPACE_COUNT_MAX_TIME_MS = 5000;

async function withFreshAvatar<T extends { avatarKey?: string | null; avatar?: string | null }>(conv: T): Promise<T> {
  if (conv?.avatarKey) {
    const signed = await getCachedSignedUrl('supraspace-avatar', conv.avatarKey, AVATAR_SIGN_TTL);
    if (signed) conv.avatar = signed;
  }
  return conv;
}

// ─── Conversations ───────────────────────────────────────────────────────────

/** GET /api/supraspace/conversations */
const getConversations = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const archivedOnly = String(req.query.archived || '').toLowerCase() === 'true';
  const mentionContentQuery = [
    ...mentionContentQueryForUser(req.crmUser as any),
    ...mentionGroupContentQueries(await loadMentionGroupsForMember(req.crmUser!.organizationId, userId)),
  ];
  const requestedLimit = parseInt(String(req.query.limit || ''), 10);
  const requestedOffset = parseInt(String(req.query.offset || ''), 10);
  const hasPagination = Number.isFinite(requestedLimit) && requestedLimit > 0;
  const limit = hasPagination ? Math.min(Math.max(requestedLimit, 1), 100) : 0;
  const offset = Number.isFinite(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  const includeConversationId = String(req.query.includeConversationId || req.query.conversationId || '').trim();

  // Hide deprecated auto-generated technical/orphan groups (configurable via env).
  const deprecated = (process.env.DEPRECATED_AUTO_GROUPS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const baseConversationQuery = {
    $or: [{ members: userId }, { leftBy: userId }],
    isActive: true,
    deletedFor: { $ne: userId },
    ...(archivedOnly ? { archivedBy: userId } : {}),
    'metadata.type': { $nin: ['customer_concern', 'customer_call'] },
    ...(deprecated.length ? { name: { $nin: deprecated } } : {}),
  };

  // Reactions used to overwrite `lastMessageAt`. Repair only those legacy
  // summaries before applying the database sort, otherwise an old reaction can
  // still displace a genuinely recent conversation after this release.
  const reactionSummaryCandidates = await SupraSpaceConversation.find({
    ...baseConversationQuery,
    lastReaction: { $ne: null },
  })
    .select('lastMessage lastMessageAt lastReaction')
    .populate('lastMessage', 'createdAt isDeleted scheduledStatus')
    .lean();
  const staleReactionSummaryIds = reactionSummaryCandidates
    .filter((conversation: any) => {
      const reactionAt = new Date(conversation.lastReaction?.createdAt || 0).getTime();
      const messageAt = new Date(conversation.lastMessage?.createdAt || 0).getTime();
      const summaryAt = new Date(conversation.lastMessageAt || 0).getTime();
      return Number.isFinite(reactionAt)
        && reactionAt > messageAt
        && summaryAt === reactionAt;
    })
    .map((conversation: any) => conversation._id);
  if (staleReactionSummaryIds.length) {
    await Promise.all(staleReactionSummaryIds.map((conversationId: any) => recomputeConversationLastMessage(conversationId)));
  }

  let conversationQuery = SupraSpaceConversation.find(baseConversationQuery)
    .populate('members', 'fullName username avatar role')
    .populate({
      path: 'lastMessage',
      populate: { path: 'sender', select: 'fullName username avatar' },
    })
    .sort({ lastMessageAt: -1 });

  if (hasPagination) conversationQuery = conversationQuery.skip(offset).limit(limit + 1);

  const conversations = await conversationQuery.lean();
  // Older deletes did not update the denormalized summary fields. Repair only
  // pointers that are missing or no longer refer to a visible message.
  const repairedSummaries = await Promise.all(conversations.map(async (conversation: any) => {
    const lastMessage = conversation.lastMessage;
    if (!conversation.lastMessageAt || (lastMessage && !lastMessage.isDeleted && lastMessage.scheduledStatus !== 'pending')) {
      return conversation;
    }
    const repaired = await recomputeConversationLastMessage(conversation._id);
    return repaired
      ? { ...conversation, lastMessage: repaired.lastMessage, lastMessageAt: repaired.lastMessageAt, lastReaction: repaired.lastReaction }
      : conversation;
  }));
  const hasMore = hasPagination && conversations.length > limit;
  const basePagedConversations = hasPagination ? repairedSummaries.slice(0, limit) : repairedSummaries;
  let pagedConversations = basePagedConversations;
  if (
    includeConversationId
    && mongoose.Types.ObjectId.isValid(includeConversationId)
    && !basePagedConversations.some((conversation: any) => conversation._id.toString() === includeConversationId)
  ) {
    const includedConversation = await SupraSpaceConversation.findOne({
      ...baseConversationQuery,
      _id: includeConversationId,
    })
      .populate('members', 'fullName username avatar role')
      .populate({
        path: 'lastMessage',
        populate: { path: 'sender', select: 'fullName username avatar' },
      })
      .lean();
    if (includedConversation) {
      const lastMessage = (includedConversation as any).lastMessage;
      const repairedIncludedConversation = includedConversation.lastMessageAt
        && (!lastMessage || lastMessage.isDeleted || lastMessage.scheduledStatus === 'pending')
        ? await recomputeConversationLastMessage(includedConversation._id)
        : null;
      pagedConversations = [
        repairedIncludedConversation
          ? {
            ...includedConversation,
            lastMessage: repairedIncludedConversation.lastMessage,
            lastMessageAt: repairedIncludedConversation.lastMessageAt,
            lastReaction: repairedIncludedConversation.lastReaction,
          }
          : includedConversation,
        ...basePagedConversations,
      ];
    }
  }

  const userIdStr = userId.toString();
  const signed = await Promise.all(pagedConversations.map((c: any) => withFreshAvatar(c)));
  const signedSafe = signed.map((c: any) => withMemberNicknames({ ...c, members: (c.members || []).filter(Boolean) }));
  const historySafe = await Promise.all(signedSafe.map(async (conversation: any) => {
    const leftAt = getConversationLeftAt(conversation, userId);
    if (!leftAt) return conversation;
    const lastMessage = await SupraSpaceMessage.findOne({
      conversationId: conversation._id,
      isDeleted: false,
      scheduledStatus: { $ne: 'pending' },
      createdAt: { $lte: leftAt },
    })
      .populate('sender', 'fullName username avatar')
      .sort({ createdAt: -1, _id: -1 })
      .lean();
    return {
      ...conversation,
      lastMessage: lastMessage ? await signAttachments(lastMessage) : null,
      lastMessageAt: lastMessage?.createdAt || null,
      lastReaction: null,
    };
  }));
  const visibleSafe = historySafe.filter((c: any) => {
    const clearedAt = c.clearedAt?.[userIdStr];
    return !(clearedAt && c.lastMessageAt && new Date(c.lastMessageAt) <= new Date(clearedAt));
  });
  const visibleIds = visibleSafe.map((c: any) => c._id);

  const groupCounts = async (match: any) => {
    try {
      const rows = await SupraSpaceMessage.aggregate([
        { $match: match },
        { $group: { _id: '$conversationId', count: { $sum: 1 } } },
      ])
        .read('secondaryPreferred')
        .option({ maxTimeMS: SUPRASPACE_COUNT_MAX_TIME_MS });
      return new Map<string, number>(rows.map((row: any) => [row._id.toString(), row.count]));
    } catch (err) {
      logger.warn({ err, userId: userIdStr }, '[SupraSpace] Conversation counts skipped');
      return new Map<string, number>();
    }
  };

  const safeCount = async (filter: any) => {
    try {
      return await SupraSpaceMessage.countDocuments(filter)
        .read('secondaryPreferred')
        .maxTimeMS(SUPRASPACE_COUNT_MAX_TIME_MS);
    } catch (err) {
      logger.warn({ err, userId: userIdStr }, '[SupraSpace] Conversation count skipped');
      return 0;
    }
  };

  const messageBaseMatch = {
    conversationId: { $in: visibleIds },
    sender: { $ne: userId },
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
  };

  const [unreadCounts, unreadMentionCounts] = await Promise.all([
    groupCounts({ ...messageBaseMatch, readBy: { $ne: userId } }),
    mentionContentQuery.length
      ? groupCounts({ ...messageBaseMatch, readBy: { $ne: userId }, $or: mentionContentQuery })
      : Promise.resolve(new Map<string, number>()),
  ]);

  await Promise.all(visibleSafe
    .filter((c: any) => c.clearedAt?.[userIdStr])
    .map(async (c: any) => {
      const convId = c._id.toString();
      const createdAt = { $gt: new Date(c.clearedAt[userIdStr]) };
      const base = {
        conversationId: c._id,
        sender: { $ne: userId },
        isDeleted: false,
        scheduledStatus: { $ne: 'pending' },
        createdAt,
      };
      const [unread, unreadMentions] = await Promise.all([
        safeCount({ ...base, readBy: { $ne: userId } }),
        mentionContentQuery.length ? safeCount({ ...base, readBy: { $ne: userId }, $or: mentionContentQuery }) : Promise.resolve(0),
      ]);
      unreadCounts.set(convId, unread);
      unreadMentionCounts.set(convId, unreadMentions);
    }));

  let viewerCanToggleGrok = false;
  try {
    viewerCanToggleGrok = await userCanToggleGrok(req.crmUser);
  } catch (error) {
    logger.warn({ error }, '[SupraSpace] Grok toggle permission check failed');
  }
  const filtered = historySafe.map((safeConv: any) => {
    const convId = safeConv._id.toString();
    const clearedAt = safeConv.clearedAt?.[userIdStr];
    if (clearedAt && safeConv.lastMessageAt && new Date(safeConv.lastMessageAt) <= new Date(clearedAt)) {
      const manualUnreadCleared = idIn(safeConv.manualUnreadBy as any, userId);
      return omitMemberSettings({
        ...safeConv,
        notificationPreference: getConversationNotificationPref(safeConv, userIdStr),
        viewerQuickReactions: safeConv.memberSettings?.[userIdStr]?.quickReactions || [],
        lastMessage: null,
        lastMessageAt: null,
        unreadCount: manualUnreadCleared ? 1 : 0,
        manualUnread: manualUnreadCleared,
      }, viewerCanToggleGrok);
    }
    const unreadCount = unreadCounts.get(convId) || 0;
    const unreadMentionCount = unreadMentionCounts.get(convId) || 0;
    const manualUnread = idIn(safeConv.manualUnreadBy as any, userId);
    const leftAt = getConversationLeftAt(safeConv, userId);
    if (leftAt) {
      return omitMemberSettings({
        ...safeConv,
        notificationPreference: getConversationNotificationPref(safeConv, userIdStr),
        viewerQuickReactions: safeConv.memberSettings?.[userIdStr]?.quickReactions || [],
        unreadCount: 0,
        mentionCount: 0,
        unreadMentionCount: 0,
        manualUnread: false,
      }, viewerCanToggleGrok);
    }
    return omitMemberSettings({
      ...safeConv,
      notificationPreference: getConversationNotificationPref(safeConv, userIdStr),
      viewerQuickReactions: safeConv.memberSettings?.[userIdStr]?.quickReactions || [],
      unreadCount: manualUnread ? Math.max(unreadCount, 1) : unreadCount,
      mentionCount: unreadMentionCount,
      unreadMentionCount,
      manualUnread,
    }, viewerCanToggleGrok);
  });

  if (hasPagination) {
    res.json(new ApiResponse(200, {
      conversations: filtered,
      hasMore,
      nextOffset: offset + basePagedConversations.length,
    }, 'Conversations fetched'));
    return;
  }

  res.json(new ApiResponse(200, filtered, 'Conversations fetched'));
});

const updateConversationNotifications = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { type, muted, muteUntil } = req.body || {};
  const validTypes: SupraSpaceNotifType[] = ['all', 'main', 'foryou', 'none'];

  if (!validTypes.includes(type)) throw new ApiError(400, 'Invalid notification type');
  if (muteUntil !== undefined && muteUntil !== null && Number.isNaN(new Date(muteUntil).getTime())) {
    throw new ApiError(400, 'Invalid muteUntil date');
  }

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const userKey = userId.toString();
  const nextPref: SupraSpaceNotifPref = { type, muted: !!muted, muteUntil: muteUntil ? new Date(muteUntil).toISOString() : null };
  conversation.notificationPrefs = {
    ...((conversation.notificationPrefs as any) || {}),
    [userKey]: nextPref,
  };
  conversation.markModified('notificationPrefs');
  await conversation.save({ validateModifiedOnly: true });

  try {
    getIO().to(`user:${userKey}`).emit('conversation:notification-preference', {
      conversationId: id,
      preference: nextPref,
    });
  } catch {
    // Realtime preference sync is best-effort; the REST response remains source of truth.
  }

  res.json(new ApiResponse(200, nextPref, 'Notification settings saved'));
});

/** POST /api/supraspace/conversations/direct */
const getOrCreateDirect = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { targetUserId } = req.body;

  if (!targetUserId) throw new ApiError(400, 'targetUserId is required');
  if (targetUserId === userId.toString()) throw new ApiError(400, 'Cannot DM yourself');

  const organizationId = req.crmUser!.organizationId;

  let target = await CrmUser.findOne({
    _id: targetUserId,
    isActive: true,
    $or: crmOrganizationCandidates(organizationId.toString()),
  }).lean();

  target = await claimLegacyCrmOrganization(
    target as any,
    organizationId.toString(),
  );

  if (!target) {
    const mainUser = await User.findOne({
      _id: targetUserId,
      organizationId,
      isActive: true,
    })
      .select('name email avatar organizationId isActive')
      .lean();

    if (mainUser?.email) {
      target = await ensureCrmIdentityForMainUser(
        mainUser as MainUserForCrmIdentity,
        organizationId.toString(),
      );
    }
  }

  if (!target) {
    throw new ApiError(
      409,
      'Messaging is unavailable because this driver does not have an active Suprah Space account in your organization',
    );
  }

  const resolvedTargetId = target._id;
  if (resolvedTargetId.toString() === userId.toString()) {
    throw new ApiError(400, 'Cannot DM yourself');
  }

  let conversation = await SupraSpaceConversation.findOne({
    type: 'direct',
    members: { $all: [userId, resolvedTargetId], $size: 2 },
  })
    .populate('members', 'fullName username avatar role')
    .populate({
      path: 'lastMessage',
      populate: { path: 'sender', select: 'fullName username avatar' },
    });

  if (!conversation) {
    conversation = await SupraSpaceConversation.create({
      type: 'direct',
      members: [userId, resolvedTargetId],
      admins: [],
      createdBy: userId,
    });
    await conversation.populate('members', 'fullName username avatar role');
  } else {
    if (idIn(conversation.deletedFor as any, userId)) {
      conversation.deletedFor = (conversation.deletedFor as any).filter(
        (m: any) => m.toString() !== userId.toString()
      );
      await conversation.save();
    }
  }

  const convObj: any = conversation.toObject();
  convObj.members = (convObj.members || []).filter(Boolean);
  const clearedAt = convObj.clearedAt?.[userId.toString()];
  if (clearedAt && convObj.lastMessageAt && new Date(convObj.lastMessageAt) <= new Date(clearedAt)) {
    convObj.lastMessage = null;
    convObj.lastMessageAt = null;
  }

  res.json(new ApiResponse(200, convObj, 'Direct conversation ready'));
});

/** POST /api/supraspace/conversations/group */
const createGroup = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { name, emoji, memberIds } = req.body;

  if (!name?.trim()) throw new ApiError(400, 'Group name is required');
  if (!Array.isArray(memberIds) || memberIds.length < 1) {
    throw new ApiError(400, 'At least one other member is required');
  }

  const validMembers = await validateSupraSpaceMembers(memberIds, req.crmUser!.organizationId);
  const uniqueMembers = [...new Set([userId.toString(), ...validMembers])];

  const conversation = await SupraSpaceConversation.create({
    type: 'group',
    name: name.trim(),
    emoji: emoji?.trim?.() || null,
    members: uniqueMembers,
    admins: [userId],
    createdBy: userId,
  });

  const activityMessage = await createConversationActivityMessage(
    conversation,
    req.crmUser!,
    `${req.crmUser!.fullName || 'Someone'} created this channel.`
  );
  await conversation.populate('members', 'fullName username avatar role');
  await conversation.populate({ path: 'lastMessage', populate: { path: 'sender', select: 'fullName username avatar' } });
  emitToConversation(conversation, 'conversation:new', conversation);
  emitToConversation(conversation, 'message:new', { conversationId: conversation._id.toString(), message: activityMessage });

  res.status(201).json(new ApiResponse(201, conversation, 'Group created'));
});

/** PATCH /api/supraspace/conversations/:id  — name + add/remove members */
const updateConversation = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { name, emoji, addMembers, removeMembers } = req.body;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (conversation.type !== 'group') throw new ApiError(400, 'Only group conversations can be updated');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const isAdmin = canManageConversation(conversation, req.crmUser!);

  // Name/emoji are open to any member now, same as the group photo
  // (updateAvatar below never required admin either) — isAdmin is still
  // computed above and still gates add/removeMembers further down.
  if (name !== undefined) {
    conversation.name = (name || '').trim();
  }

  if (emoji !== undefined) {
    conversation.emoji = (emoji || '').trim() || null;
  }

  const addedMemberIds: string[] = [];
  if (Array.isArray(addMembers)) {
    const validMembers = await validateSupraSpaceMembers(addMembers, req.crmUser!.organizationId);
    validMembers.forEach((m) => {
      if (!idIn(conversation.members as any, m)) {
        conversation.members.push(new mongoose.Types.ObjectId(m));
        addedMemberIds.push(m);
      }
    });
    if (addedMemberIds.length) {
      conversation.archivedBy = conversation.archivedBy.filter(member => !addedMemberIds.includes(member.toString())) as any;
      conversation.leftBy = conversation.leftBy.filter(member => !addedMemberIds.includes(member.toString())) as any;
      const leftAt = { ...((conversation.leftAt as any) || {}) };
      addedMemberIds.forEach(memberId => delete leftAt[memberId]);
      conversation.leftAt = leftAt;
      conversation.markModified('leftAt');
    }
  }

  const removedMemberIds: string[] = [];
  if (Array.isArray(removeMembers) && removeMembers.length) {
    if (removeMembers.length > 500 || removeMembers.some((memberId: unknown) => typeof memberId !== 'string' || !mongoose.isValidObjectId(memberId))) {
      throw new ApiError(400, 'Invalid conversation members');
    }
    const uniqueRemovedMembers = [...new Set(removeMembers)];
    const removingOnlySelf = uniqueRemovedMembers.length === 1 && uniqueRemovedMembers[0] === userId.toString();
    if (!isAdmin && !removingOnlySelf) throw new ApiError(403, 'Only admins can remove members');
    conversation.members.forEach((member) => {
      if (uniqueRemovedMembers.includes(member.toString())) removedMemberIds.push(member.toString());
    });
    conversation.members = conversation.members.filter(
      (m) => !uniqueRemovedMembers.includes(m.toString())
    ) as any;
    conversation.admins = conversation.admins.filter(
      (m) => !uniqueRemovedMembers.includes(m.toString())
    ) as any;
  }

  await conversation.save();
  const leavingSelf = removedMemberIds.includes(userId.toString());
  if (leavingSelf) {
    if (!idIn(conversation.leftBy as any, userId)) conversation.leftBy.push(userId as any);
    if (!idIn(conversation.archivedBy as any, userId)) conversation.archivedBy.push(userId as any);
    conversation.manualUnreadBy = conversation.manualUnreadBy.filter(member => member.toString() !== userId.toString()) as any;
    await conversation.save();
  }

  const activityMessages: any[] = [];
  if (addedMemberIds.length) {
    const names = await getConversationMemberNames(addedMemberIds);
    activityMessages.push(await createConversationActivityMessage(
      conversation,
      req.crmUser!,
      `${req.crmUser!.fullName || 'Someone'} added ${names.join(', ')}.`
    ));
  }
  if (removedMemberIds.length) {
    const names = await getConversationMemberNames(removedMemberIds);
    const content = leavingSelf
      ? `${req.crmUser!.fullName || 'Someone'} left this channel.`
      : `${req.crmUser!.fullName || 'Someone'} removed ${names.join(', ')}.`;
    const activityMessage = await createConversationActivityMessage(conversation, req.crmUser!, content);
    activityMessages.push(activityMessage);
    if (leavingSelf) {
      conversation.leftAt = {
        ...((conversation.leftAt as any) || {}),
        [userId.toString()]: activityMessage.createdAt,
      };
      conversation.markModified('leftAt');
      await conversation.save({ validateModifiedOnly: true });
    }
  }

  await conversation.populate('members', 'fullName username avatar role');
  await conversation.populate({ path: 'lastMessage', populate: { path: 'sender', select: 'fullName username avatar' } });
  await withFreshAvatar(conversation);
  emitToConversation(conversation, 'conversation:updated', conversation);
  if (addedMemberIds.length || removedMemberIds.length) {
    try {
      const io = getIO();
      addedMemberIds.forEach((memberId) => {
        io.to(`user:${memberId}`).emit('conversation:new', conversation);
      });
      removedMemberIds.forEach((memberId) => {
        if (memberId === userId.toString() && leavingSelf) {
          io.to(`user:${memberId}`).emit('conversation:left', { conversationId: id, leftAt: (conversation.leftAt as any)?.[memberId] });
        } else {
          io.to(`user:${memberId}`).emit('conversation:deleted', { conversationId: id });
        }
      });
    } catch (err) {
      console.warn('[SupraSpace] Socket emit failed on membership update:', err);
    }
  }
  activityMessages.forEach(message => {
    emitToConversation(conversation, 'message:new', { conversationId: id, message });
  });

  res.json(new ApiResponse(200, conversation, 'Group updated'));
});

/** PATCH /api/supraspace/conversations/:id/grok  { enabled: boolean } */
const setChannelGrok = asyncHandler(async (req: Request, res: Response) => {
  if (typeof req.body?.enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
  const result = await setSupraSpaceChannelGrok({
    channelId: req.params.id,
    enabled: req.body.enabled,
    actor: req.crmUser,
  });
  const conversation = result.conversation;
  const payload = presentChannelGrok(typeof conversation.toObject === 'function' ? conversation.toObject() : { ...conversation }, true);

  if (result.changed) {
    try {
      await conversation.populate?.('members', 'fullName username avatar role');
    } catch (error) {
      logger.warn({ error }, '[SupraSpace] Grok member lookup failed');
    }
    const emitted = presentChannelGrok(typeof conversation.toObject === 'function' ? conversation.toObject() : payload);
    emitToConversation(conversation, 'conversation:updated', emitted);
    if (result.activityMessage) {
      emitToConversation(conversation, 'message:new', {
        conversationId: conversation._id.toString(),
        message: result.activityMessage,
      });
    }
  }

  res.json(new ApiResponse(200, payload, result.changed
    ? (req.body.enabled ? 'Grok turned on' : 'Grok turned off')
    : 'Grok setting unchanged'));
});

/** POST /api/supraspace/conversations/:id/avatar  — channel photo (multipart, field 'avatar') */
const updateAvatar = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (conversation.type !== 'group') throw new ApiError(400, 'Only channels support custom photos');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const file = (req.file as Express.Multer.File) || (req.files as Express.Multer.File[] | undefined)?.[0];
  if (!file) throw new ApiError(400, 'No image uploaded');
  if (!file.mimetype.startsWith('image/')) throw new ApiError(400, 'Avatar must be an image');

  let url: string;
  try {
    url = await storageService.upload(file, 'chat-avatars', BucketType.PRIVATE, { allowLocalFallback: false });
  } catch (err: any) {
    logger.error({ err, conversationId: id }, '[SupraSpace] Avatar upload failed');
    throw new ApiError(503, 'Avatar upload is temporarily unavailable. Please try again.');
  }

  // Clean previous avatar
  if (conversation.avatarKey) {
    await storageService.delete(conversation.avatarKey).catch(() => {});
  }

  conversation.avatarKey = storageService.getKeyFromUrl(url) || url;
  conversation.avatar = (await storageService.getSignedUrl(conversation.avatarKey, AVATAR_SIGN_TTL)) || url;
  await conversation.save();

  emitToConversation(conversation, 'conversation:updated', { _id: id, avatar: conversation.avatar });
  res.json(new ApiResponse(200, { _id: id, avatar: conversation.avatar }, 'Channel photo updated'));
});

/** DELETE /api/supraspace/conversations/:id  — delete channel (admin) or hide DM/thread (per user) */
const deleteConversation = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const isAdmin = canManageConversation(conversation, req.crmUser!);

  if (conversation.type === 'group' && isAdmin) {
    // Permanently delete the channel for everyone
    conversation.isActive = false;
    conversation.deletedAt = new Date();
    await conversation.save();
    await SupraSpaceMessage.updateMany(
      { conversationId: id },
      { $set: { isDeleted: true, deletedAt: new Date() } }
    );
    emitToConversation(conversation, 'conversation:deleted', { conversationId: id });
    return res.json(new ApiResponse(200, { conversationId: id, permanent: true }, 'Channel deleted'));
  }

  if (conversation.type === 'group') {
    conversation.members = conversation.members.filter(member => member.toString() !== userId.toString()) as any;
    conversation.admins = conversation.admins.filter(member => member.toString() !== userId.toString()) as any;
    if (!idIn(conversation.leftBy as any, userId)) conversation.leftBy.push(userId as any);
    if (!idIn(conversation.archivedBy as any, userId)) conversation.archivedBy.push(userId as any);
    conversation.manualUnreadBy = conversation.manualUnreadBy.filter(member => member.toString() !== userId.toString()) as any;
    await conversation.save();

    const activityMessage = await createConversationActivityMessage(
      conversation,
      req.crmUser!,
      `${req.crmUser!.fullName || 'Someone'} left this channel.`
    );
    conversation.leftAt = {
      ...((conversation.leftAt as any) || {}),
      [userId.toString()]: activityMessage.createdAt,
    };
    conversation.markModified('leftAt');
    await conversation.save({ validateModifiedOnly: true });
    await conversation.populate('members', 'fullName username avatar role');
    await conversation.populate({ path: 'lastMessage', populate: { path: 'sender', select: 'fullName username avatar' } });
    await withFreshAvatar(conversation);
    emitToConversation(conversation, 'conversation:updated', conversation);
    emitToConversation(conversation, 'message:new', { conversationId: id, message: activityMessage });
    try {
      getIO().to(`user:${userId.toString()}`).emit('conversation:left', {
        conversationId: id,
        leftAt: activityMessage.createdAt,
      });
    } catch (err) {
      console.warn('[SupraSpace] Socket emit failed on conversation:left:', err);
    }
    return res.json(new ApiResponse(200, { conversationId: id, permanent: false, left: true }, 'Left channel'));
  }

  // Hide the conversation for this user and record the clear timestamp so that
  // getMessages filters out all messages sent before this moment.
  // Even if the user re-opens the same DM later (getOrCreateDirect removes them
  // from deletedFor), messages sent before this timestamp remain hidden for them.
  const userIdStr = userId.toString();
  await SupraSpaceConversation.updateOne(
    { _id: id },
    {
      $addToSet: { deletedFor: userId },
      $set: { [`clearedAt.${userIdStr}`]: new Date() },
    }
  );
  res.json(new ApiResponse(200, { conversationId: id, permanent: false }, 'Conversation removed'));
});

/** POST /api/supraspace/conversations/:id/archive  { archived: boolean } */
const archiveConversation = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const archived = req.body?.archived !== false;

  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid conversation identifier');

  // Do not read, mutate, and save the whole document here: members archiving
  // the same conversation from different devices could otherwise overwrite
  // each other's `archivedBy` update. These per-user transitions are
  // deliberately atomic and idempotent.
  const conversation = await SupraSpaceConversation.findOneAndUpdate(
    { _id: id, members: userId, isActive: true },
    archived
      ? { $addToSet: { archivedBy: userId } }
      : { $pull: { archivedBy: userId } },
    { new: true },
  ).select('_id');
  if (!conversation) {
    const exists = await SupraSpaceConversation.exists({ _id: id });
    if (!exists) throw new ApiError(404, 'Conversation not found');
    throw new ApiError(403, 'Not a member of this conversation');
  }
  try {
    // Archive state is personal, so sync only this member's open sessions.
    getIO().to(`user:${userId.toString()}`).emit('conversation:archive', {
      conversationId: id,
      archived,
    });
  } catch {
    // The persisted archive state remains authoritative if Socket.IO is unavailable.
  }
  res.json(new ApiResponse(200, { conversationId: id, archived }, archived ? 'Conversation archived' : 'Conversation unarchived'));
});

/** POST /api/supraspace/conversations/:id/pin  { pinned: boolean } */
const pinConversation = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const pinned = req.body?.pinned !== false;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  if (pinned) {
    if (!idIn(conversation.pinnedBy as any, userId)) conversation.pinnedBy.push(userId as any);
  } else {
    conversation.pinnedBy = conversation.pinnedBy.filter((m) => m.toString() !== userId.toString()) as any;
  }
  await conversation.save();
  res.json(new ApiResponse(200, { conversationId: id, pinned }, pinned ? 'Conversation pinned' : 'Conversation unpinned'));
});

/** POST /api/supraspace/conversations/:id/mark-unread  { unread: boolean } */
const markConversationUnread = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const unread = req.body?.unread !== false;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  if (unread) {
    if (!idIn(conversation.manualUnreadBy as any, userId)) conversation.manualUnreadBy.push(userId as any);
  } else {
    conversation.manualUnreadBy = conversation.manualUnreadBy.filter((m) => m.toString() !== userId.toString()) as any;
  }
  await conversation.save();

  try {
    getIO().to(`user:${userId.toString()}`).emit('conversation:manual-unread', { conversationId: id, unread });
  } catch {
    // Realtime sync across the user's own tabs/devices is best-effort only.
  }

  res.json(new ApiResponse(200, { conversationId: id, unread }, unread ? 'Conversation marked unread' : 'Conversation marked read'));
});

/** PATCH /api/supraspace/conversations/:id/theme  { theme } */
const setTheme = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { theme } = req.body;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  conversation.theme = {
    accent: theme?.accent ?? null,
    bubble: theme?.bubble ?? null,
    wallpaper: theme?.wallpaper ?? null,
    emoji: theme?.emoji ?? null,
  };
  await conversation.save();
  emitToConversation(conversation, 'conversation:theme', { conversationId: id, theme: conversation.theme });
  res.json(new ApiResponse(200, { conversationId: id, theme: conversation.theme }, 'Theme updated'));
});

const MAX_NICKNAME_LENGTH = 32;
const MAX_QUICK_REACTIONS = 8;

/** PATCH /api/supraspace/conversations/:id/member-settings  { nickname?, quickReactions? } — self-service only */
const updateMemberSettings = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { nickname, quickReactions } = req.body;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  if (nickname !== undefined && nickname !== null && typeof nickname !== 'string') {
    throw new ApiError(400, 'Invalid nickname');
  }
  if (nickname && nickname.length > MAX_NICKNAME_LENGTH) {
    throw new ApiError(400, `Nickname must be ${MAX_NICKNAME_LENGTH} characters or fewer`);
  }
  if (quickReactions !== undefined) {
    if (!Array.isArray(quickReactions) || quickReactions.some((e: any) => typeof e !== 'string')) {
      throw new ApiError(400, 'quickReactions must be an array of emoji strings');
    }
    if (quickReactions.length > MAX_QUICK_REACTIONS) {
      throw new ApiError(400, `You can pick up to ${MAX_QUICK_REACTIONS} quick reactions`);
    }
  }

  const userKey = userId.toString();
  const existing = ((conversation.memberSettings as any)?.[userKey]) || {};
  const nextSettings = {
    nickname: nickname !== undefined ? (nickname?.trim() || null) : (existing.nickname ?? null),
    quickReactions: quickReactions !== undefined ? quickReactions : (existing.quickReactions ?? []),
  };
  conversation.memberSettings = {
    ...((conversation.memberSettings as any) || {}),
    [userKey]: nextSettings,
  };
  conversation.markModified('memberSettings');
  await conversation.save({ validateModifiedOnly: true });

  emitToConversation(conversation, 'conversation:member-settings', {
    conversationId: id,
    userId: userKey,
    settings: nextSettings,
  });

  res.json(new ApiResponse(200, { conversationId: id, userId: userKey, settings: nextSettings }, 'Settings saved'));
});

// ─── Messages ─────────────────────────────────────────────────────────────────

/** GET /api/supraspace/conversations/:id/messages */
const getMessages = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { before, beforeId, limit = '40' } = req.query;
  const requestedLimit = Math.min(Math.max(parseInt(String(limit), 10) || 40, 1), 100);

  // Use lean() so clearedAt comes back as a plain JS object — no Mongoose Mixed
  // type accessor wrapping that can silently swallow bracket-notation key access.
  const conversation = await SupraSpaceConversation.findById(id).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!canReadConversationHistory(conversation, userId)) throw new ApiError(403, 'Not a member of this conversation');
  const leftAt = getConversationLeftAt(conversation, userId);

  const filter: any = { conversationId: id, isDeleted: false, scheduledStatus: { $ne: 'pending' } };
  const createdAtFilter: any = {};
  if (before) {
    const cursor = new Date(String(before));
    if (Number.isNaN(cursor.getTime())) throw new ApiError(400, 'Invalid message cursor');
    if (typeof beforeId === 'string' && mongoose.isValidObjectId(beforeId)) {
      filter.$or = [{ createdAt: { $lt: cursor } }, { createdAt: cursor, _id: { $lt: new mongoose.Types.ObjectId(beforeId) } }];
    } else createdAtFilter.$lt = cursor;
  }
  const rawClearedAt = (conversation as any).clearedAt?.[userId.toString()];
  if (rawClearedAt) {
    // Stored as BSON Date; ensure it's a JS Date regardless of driver version
    createdAtFilter.$gt = rawClearedAt instanceof Date ? rawClearedAt : new Date(rawClearedAt);
  }
  if (leftAt) createdAtFilter.$lte = leftAt;
  if (Object.keys(createdAtFilter).length > 0) filter.createdAt = createdAtFilter;

  const messages = await SupraSpaceMessage.find(filter)
    .populate('sender', 'fullName username avatar')
    .populate({ path: 'replyTo', populate: { path: 'sender', select: 'fullName username avatar' } })
    .sort({ createdAt: -1, _id: -1 })
    .limit(requestedLimit)
    .lean();

  const visibleMessages = await filterBlockedMessages({
    organizationId: String(req.orgId || req.crmUser?.organizationId || ''),
    viewerIds: await viewerIdsForCrm(String(userId), String(req.orgId || req.crmUser?.organizationId || ''), req.crmUser?.email),
    messages,
  });

  if (!leftAt) {
    // Complete the receipt before returning the message snapshot. Previously
    // these writes were fire-and-forget, so an immediate conversation refresh
    // could count the just-opened messages as unread again. Each operation is
    // intentionally failure-tolerant: a notification-cleanup issue must not
    // prevent an authorized member from reading their conversation.
    const [readResult] = await Promise.all([
      SupraSpaceMessage.updateMany(
        { conversationId: id, readBy: { $ne: userId } },
        { $addToSet: { readBy: userId } }
      ).catch(() => null),
      SupraSpaceConversation.updateOne(
        { _id: id, manualUnreadBy: userId },
        { $pull: { manualUnreadBy: userId } }
      ).catch(() => undefined),
      Notification.updateMany(
        { userId, type: 'crm_message', 'metadata.conversationId': id, isRead: false },
        { $set: { isRead: true } }
      ).catch(() => undefined),
    ]);

    // HTTP history loads also advance the receipt. Broadcast that movement so
    // full-page, phone, and Mini Suprah timelines update without a refresh.
    if (readResult?.modifiedCount) {
      emitToConversation(conversation, 'messages:read', {
        conversationId: id,
        userId: userId.toString(),
      });
    }
  }

  const fallbackSender = (m: any) => ({
    _id: m.metadata?.customerUserId || 'unknown',
    fullName: m.metadata?.customerName || 'Customer',
    username: m.metadata?.customerUserId || 'customer',
    avatar: m.metadata?.customerAvatar || null,
    isCustomer: true,
  });
  const safeMsgs = visibleMessages.map((m: any) => ({
    ...m,
    sender: m.sender || fallbackSender(m),
    replyTo: m.replyTo ? { ...m.replyTo, sender: m.replyTo.sender || fallbackSender(m.replyTo) } : m.replyTo,
  }));

  const signed = await Promise.all(safeMsgs.map((m: any) => signAttachments(m)));
  res.json(new ApiResponse(200, signed.reverse(), 'Messages fetched'));
});

/** GET /api/supraspace/conversations/:id/messages/:messageId — exact idempotent-send reconciliation */
const getDeliveredMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id, messageId } = req.params;
  if (!mongoose.isValidObjectId(messageId)) throw new ApiError(400, 'Invalid message identifier');

  const conversation = await SupraSpaceConversation.findById(id).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!canReadConversationHistory(conversation, userId)) throw new ApiError(403, 'Not a member of this conversation');

  const historyFilter: any = { _id: messageId, conversationId: id, isDeleted: false };
  const clearedAt = (conversation as any).clearedAt?.[userId.toString()];
  const leftAt = getConversationLeftAt(conversation, userId);
  // Default reads reconcile sends, including a sender's newly scheduled message.
  // Navigation opts into the normal timeline boundaries without changing that contract.
  if (req.query.history === 'true') {
    historyFilter.scheduledStatus = { $ne: 'pending' };
    if (clearedAt || leftAt) {
      historyFilter.createdAt = {
        ...(clearedAt ? { $gt: new Date(clearedAt) } : {}),
        ...(leftAt ? { $lte: leftAt } : {}),
      };
    }
  }
  const message = await SupraSpaceMessage.findOne(historyFilter)
    .populate('sender', 'fullName username avatar')
    .populate({ path: 'replyTo', populate: { path: 'sender', select: 'fullName username avatar' } });
  if (!message) throw new ApiError(404, 'Message not found');

  res.json(new ApiResponse(200, await serializeDeliveredMessage(message, req.crmUser), 'Message found'));
});

const getConversationAttachments = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { before, limit = '60' } = req.query;
  const type = req.query.type === 'files' ? 'files' : 'media';

  const conversation = await SupraSpaceConversation.findById(id).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!canReadConversationHistory(conversation, userId)) throw new ApiError(403, 'Not a member of this conversation');
  const leftAt = getConversationLeftAt(conversation, userId);

  const filter: any = {
    conversationId: id,
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
    attachments: { $exists: true, $not: { $size: 0 } },
  };
  if (before) filter.createdAt = { $lt: new Date(before as string) };
  const rawClearedAt = (conversation as any).clearedAt?.[userId.toString()];
  if (rawClearedAt) {
    const clearedDate = rawClearedAt instanceof Date ? rawClearedAt : new Date(rawClearedAt);
    filter.createdAt = { ...(filter.createdAt || {}), $gt: clearedDate };
  }
  if (leftAt) filter.createdAt = { ...(filter.createdAt || {}), $lte: leftAt };

  const messages = await SupraSpaceMessage.find(filter)
    .select('_id conversationId sender attachments createdAt')
    .sort({ createdAt: -1 })
    .limit(Math.min(parseInt(limit as string) || 60, 100))
    .lean();

  const isMedia = (mimeType: string, originalName: string) =>
    mimeType?.startsWith('image/') || mimeType?.startsWith('video/') || /\.(mp4|mov|webm|m4v|avi|mkv|wmv|flv|3gp|mpeg|mpg|ogv)$/i.test(originalName || '');

  const items: any[] = [];
  for (const m of messages) {
    for (const a of (m as any).attachments || []) {
      const matchesType = type === 'media' ? isMedia(a.mimeType, a.originalName) : !isMedia(a.mimeType, a.originalName);
      if (matchesType) items.push({ messageId: m._id, createdAt: (m as any).createdAt, attachment: a });
    }
  }

  const signed = await Promise.all(items.map(async (item) => {
    const fileKey = item.attachment.fileKey || item.attachment.url;
    if (fileKey && !fileKey.startsWith('http')) {
      const url = await storageService.getSignedUrl(fileKey);
      if (url) item.attachment = { ...item.attachment, url };
    }
    if (item.attachment.thumbnailUrl && !item.attachment.thumbnailUrl.startsWith('http')) {
      const thumbnailUrl = await storageService.getSignedUrl(item.attachment.thumbnailUrl);
      if (thumbnailUrl) item.attachment = { ...item.attachment, thumbnailUrl };
    }
    return item;
  }));

  res.json(new ApiResponse(200, {
    items: signed,
    hasMore: messages.length === (Math.min(parseInt(limit as string) || 60, 100)),
  }, 'Attachments fetched'));
});

/** GET /api/supraspace/conversations/:id/pinned-messages
 *
 * Pins belong to the conversation, not to the device that created them. Keep
 * this separate from the paginated timeline so older pins remain discoverable
 * after a refresh or on another client.
 */
const getPinnedMessages = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const requestedLimit = Math.min(Math.max(parseInt(String(req.query.limit ?? '100'), 10) || 100, 1), 250);

  const conversation = await SupraSpaceConversation.findById(id).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!canReadConversationHistory(conversation, userId)) throw new ApiError(403, 'Not a member of this conversation');

  const filter: any = {
    conversationId: id,
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
    pinnedBy: { $exists: true, $ne: [] },
  };
  const createdAtFilter: any = {};
  const rawClearedAt = (conversation as any).clearedAt?.[userId.toString()];
  if (rawClearedAt) createdAtFilter.$gt = rawClearedAt instanceof Date ? rawClearedAt : new Date(rawClearedAt);
  const leftAt = getConversationLeftAt(conversation, userId);
  if (leftAt) createdAtFilter.$lte = leftAt;
  if (Object.keys(createdAtFilter).length > 0) filter.createdAt = createdAtFilter;

  const messages = await SupraSpaceMessage.find(filter)
    .populate('sender', 'fullName username avatar')
    .sort({ pinnedAt: -1, _id: -1 })
    .limit(requestedLimit)
    .lean();
  const fallbackSender = (message: any) => ({
    _id: message.metadata?.customerUserId || 'unknown',
    fullName: message.metadata?.customerName || 'Customer',
    username: message.metadata?.customerUserId || 'customer',
    avatar: message.metadata?.customerAvatar || null,
    isCustomer: true,
  });
  const signed = await Promise.all(messages.map((message: any) => signAttachments({
    ...message,
    sender: message.sender || fallbackSender(message),
  })));

  res.json(new ApiResponse(200, { items: signed }, 'Pinned messages fetched'));
});

const getConversationThreadReport = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const date = String(req.query.date || '');
  const limit = Math.min(Math.max(parseInt(String(req.query.limit || '1000'), 10) || 1000, 1), 1000);
  const range = getSupraSpaceReportRange(date);
  if (!range) throw new ApiError(400, 'Valid date is required');

  const conversation = await SupraSpaceConversation.findById(id).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!canReadConversationHistory(conversation, userId)) throw new ApiError(403, 'Not a member of this conversation');
  const leftAt = getConversationLeftAt(conversation, userId);

  const createdAtFilter: any = { $gte: range.start, $lt: range.end };
  const rawClearedAt = (conversation as any).clearedAt?.[userId.toString()];
  if (rawClearedAt) {
    const clearedDate = rawClearedAt instanceof Date ? rawClearedAt : new Date(rawClearedAt);
    if (clearedDate.getTime() > range.start.getTime()) createdAtFilter.$gt = clearedDate;
  }
  if (leftAt && leftAt.getTime() < createdAtFilter.$lt.getTime()) createdAtFilter.$lte = leftAt;

  const messages = await SupraSpaceMessage.find({
    conversationId: id,
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
    createdAt: createdAtFilter,
  })
    .populate('sender', 'fullName username avatar')
    .populate({ path: 'replyTo', populate: { path: 'sender', select: 'fullName username avatar' } })
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

  const fallbackSender = (m: any) => ({
    _id: m.metadata?.customerUserId || 'unknown',
    fullName: m.metadata?.customerName || 'Customer',
    username: m.metadata?.customerUserId || 'customer',
    avatar: m.metadata?.customerAvatar || null,
    isCustomer: true,
  });
  const safeMsgs = messages.map((m: any) => ({
    ...m,
    sender: m.sender || fallbackSender(m),
    replyTo: m.replyTo ? { ...m.replyTo, sender: m.replyTo.sender || fallbackSender(m.replyTo) } : m.replyTo,
  }));

  res.json(new ApiResponse(200, {
    conversation: {
      _id: (conversation as any)._id,
      type: (conversation as any).type,
      name: (conversation as any).name,
      emoji: (conversation as any).emoji,
    },
    date,
    timezone: SUPRA_SPACE_REPORT_TIME_ZONE,
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    truncated: messages.length === limit,
    messages: safeMsgs,
  }, 'Thread report fetched'));
});

const searchInConversation = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const q = (req.query.q as string) || '';

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!canReadConversationHistory(conversation, userId)) throw new ApiError(403, 'Not a member of this conversation');
  const leftAt = getConversationLeftAt(conversation, userId);
  if (!q.trim()) return res.json(new ApiResponse(200, [], 'No query'));

  const rx = new RegExp(escapeRegex(q.trim()), 'i');
  const messages = await SupraSpaceMessage.find({
    conversationId: id,
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
    content: rx,
    ...(leftAt ? { createdAt: { $lte: leftAt } } : {}),
  })
    .populate('sender', 'fullName username avatar')
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  res.json(new ApiResponse(200, messages, 'Search results'));
});

const searchMessages = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined;
  if (!q.trim() || q.trim().length < 2) return res.json(new ApiResponse(200, [], 'No query'));

  let convIds: any[];
  let readableConversations: any[];
  if (conversationId) {
    const conv = await SupraSpaceConversation.findOne({
      _id: conversationId,
      members: userId,
      isActive: true,
      deletedFor: { $ne: userId },
    }).select('_id clearedAt leftAt leftBy').lean();
    if (!conv) return res.json(new ApiResponse(200, [], 'No query'));
    convIds = [conv._id];
    readableConversations = [conv];
  } else {
    const convs = await SupraSpaceConversation.find({
      members: userId,
      isActive: true,
      deletedFor: { $ne: userId },
      'metadata.type': { $nin: ['customer_concern', 'customer_call'] },
    }).select('_id clearedAt leftAt leftBy').lean();
    convIds = convs.map((c: any) => c._id);
    readableConversations = convs;
  }

  const rx = new RegExp(escapeRegex(q.trim()), 'i');
  const pageSize = 30;
  const filter: any = {
    conversationId: { $in: convIds },
    isDeleted: false,
    scheduledStatus: { $ne: 'pending' },
    content: rx,
  };
  // A result must obey the same history boundaries as the destination loader.
  // Cleared history should never show up as an apparently clickable old result.
  filter.$and = [{ $or: readableConversations.map(conversation => {
    const scope: any = { conversationId: conversation._id };
    const clearedAt = conversation.clearedAt?.[userId.toString()];
    const leftAt = getConversationLeftAt(conversation, userId);
    if (clearedAt || leftAt) scope.createdAt = {
      ...(clearedAt ? { $gt: new Date(clearedAt) } : {}),
      ...(leftAt ? { $lte: leftAt } : {}),
    };
    return scope;
  }) }];
  if (convIds.length === 0) return res.json(new ApiResponse(200, [], 'Search results'));
  if (req.query.before) {
    const before = new Date(String(req.query.before));
    const beforeId = String(req.query.beforeId || '');
    if (Number.isNaN(before.getTime()) || !mongoose.isValidObjectId(beforeId)) throw new ApiError(400, 'Invalid search cursor');
    filter.$or = [
      { createdAt: { $lt: before } },
      { createdAt: before, _id: { $lt: new mongoose.Types.ObjectId(beforeId) } },
    ];
  }
  const messages = await SupraSpaceMessage.find(filter)
    .populate('sender', 'fullName username avatar')
    .populate('conversationId', 'name type members avatar')
    .sort({ createdAt: -1, _id: -1 })
    .limit(pageSize + 1)
    .lean();

  const page = messages.slice(0, pageSize);
  const last = page[page.length - 1];
  res.json({
    ...new ApiResponse(200, page, 'Search results'),
    nextCursor: messages.length > pageSize && last ? { before: last.createdAt, beforeId: last._id } : null,
  });
});

const searchGifs = asyncHandler(async (req: Request, res: Response) => {
  const apiKey = process.env.GIPHY_API_KEY;
  if (!apiKey) throw new ApiError(503, 'GIF search is temporarily unavailable. Please try again later.');

  if (Array.isArray(req.query.q) || Array.isArray(req.query.limit)) {
    throw new ApiError(400, 'Invalid GIF search request');
  }

  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (query.length > SUPRA_SPACE_GIPHY_MAX_QUERY_LENGTH) {
    throw new ApiError(400, 'GIF search is too long');
  }

  const rawLimit = typeof req.query.limit === 'string' ? req.query.limit : '';
  if (rawLimit && !/^\d+$/.test(rawLimit)) {
    throw new ApiError(400, 'Invalid GIF search request');
  }
  const requestedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 24;
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
    throw new ApiError(400, 'Invalid GIF search request');
  }
  const limit = Math.min(requestedLimit, SUPRA_SPACE_GIPHY_MAX_RESULTS);
  const endpoint = new URL(`https://api.giphy.com/v1/gifs/${query ? 'search' : 'trending'}`);
  endpoint.searchParams.set('api_key', apiKey);
  endpoint.searchParams.set('limit', String(limit));
  endpoint.searchParams.set('rating', 'pg-13');
  endpoint.searchParams.set('lang', 'en');
  if (query) endpoint.searchParams.set('q', query);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(endpoint, { signal: controller.signal });
    if (!response.ok) {
      logger.warn({ status: response.status }, '[SupraSpace] GIF search failed');
      throw new ApiError(503, 'GIF search is temporarily unavailable. Please try again later.');
    }

    const payload = await response.json() as { data?: unknown[] };
    const gifs = (Array.isArray(payload.data) ? payload.data : [])
      .map((item: any) => {
        const preview = item?.images?.fixed_width_small || item?.images?.fixed_height_small || item?.images?.fixed_width || item?.images?.fixed_height;
        const originalUrl = typeof item?.images?.original?.url === 'string' ? item.images.original.url : '';
        const previewUrl = typeof preview?.url === 'string' ? preview.url : '';
        const isGiphyMediaUrl = (value: string) => /^https:\/\/(?:media\d*\.giphy\.com|i\.giphy\.com)\//i.test(value);
        const url = isGiphyMediaUrl(originalUrl) ? originalUrl : isGiphyMediaUrl(previewUrl) ? previewUrl : '';
        if (!url) return null;

        const width = Number(preview?.width || item?.images?.original?.width);
        const height = Number(preview?.height || item?.images?.original?.height);
        return {
          url,
          width: Number.isFinite(width) && width > 0 ? width : undefined,
          height: Number.isFinite(height) && height > 0 ? height : undefined,
          title: typeof item?.title === 'string' ? item.title.slice(0, 280) : undefined,
        };
      })
      .filter(Boolean);

    res.json(new ApiResponse(200, gifs, 'GIFs loaded'));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.warn({ error }, '[SupraSpace] GIF search failed');
    throw new ApiError(503, 'GIF search is temporarily unavailable. Please try again later.');
  } finally {
    clearTimeout(timeout);
  }
});

/** POST /api/supraspace/conversations/:id/messages  — text / gif / pre-uploaded attachments */
const sendMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { content, replyTo, gif, scheduledAt } = req.body;
  if (content !== undefined && (typeof content !== 'string' || content.length > 10000)) throw new ApiError(400, 'Invalid message content');
  const clientMessageId = validateClientMessageId(req.body.clientMessageId);
  const attachments = await resolveSupraSpaceAttachments(req.body.attachments, userId);
  if (gif && (typeof gif.url !== 'string' || !/^https:\/\//i.test(gif.url))) throw new ApiError(400, 'Invalid GIF URL');

  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
  const hasGif = !!gif?.url;
  if (!content?.trim() && !hasAttachments && !hasGif) throw new ApiError(400, 'Message content is required');

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (conversation.type === 'direct') {
    const otherId = (conversation.members || []).map(String).find((memberId) => memberId !== String(userId));
    if (otherId) {
      const orgId = String(req.orgId || req.crmUser?.organizationId || '');
      await assertDirectMessageAllowed({
        organizationId: orgId,
        senderIds: await viewerIdsForCrm(String(userId), orgId, req.crmUser?.email),
        recipientIds: [otherId],
      });
    }
  }
  if (isDayPulseReportConversation(conversation)) {
    throw new ApiError(403, 'DayPulse Reports is read-only. Reports are posted automatically from DayPulse.');
  }
  if (isShiftAlertsConversation(conversation)) {
    throw new ApiError(403, 'Shift Alerts is read-only. Alerts are posted automatically by the system.');
  }

  await validateSupraSpaceReply(replyTo, id);

  const scheduledDate = scheduledAt ? new Date(scheduledAt) : null;
  const isScheduled = !!scheduledDate && !Number.isNaN(scheduledDate.getTime()) && scheduledDate.getTime() > Date.now() + 30_000;
  if (scheduledAt && !isScheduled) throw new ApiError(400, 'Schedule time must be at least 30 seconds in the future');
  if (isScheduled && hasAttachments) throw new ApiError(400, 'Scheduled send currently supports text and GIF messages only');

  let msgType: any = 'text';
  if (hasGif) msgType = 'gif';
  else if (hasAttachments) {
    const hasImage = attachments.some((a: any) => a.mimeType?.startsWith('image/'));
    msgType = hasImage && attachments.length === 1 ? 'image' : 'file';
  }

  const { message, created } = await createSupraSpaceMessageOnce({
    conversationId: id,
    sender: userId,
    content: content?.trim() || '',
    type: msgType,
    attachments: hasAttachments ? attachments : [],
    gif: hasGif ? gif : null,
    replyTo: replyTo || null,
    readBy: [userId],
    scheduledAt: isScheduled ? scheduledDate : null,
    scheduledStatus: isScheduled ? 'pending' : null,
    sentAt: isScheduled ? null : new Date(),
  }, clientMessageId);

  if (!created) return res.status(message.scheduledStatus === 'pending' ? 202 : 200).json(new ApiResponse(200, await serializeDeliveredMessage(message, req.crmUser, replyTo), 'Message already accepted'));

  if (isScheduled) {
    return res.status(202).json(new ApiResponse(202, message.toObject(), 'Message scheduled'));
  }

  const senderName = (req.crmUser as any)?.fullName || 'Someone';
  const messagePreview = content?.trim()
    ? truncateWithEllipsis(stripMessageFormatting(content.trim()), 120)
    : hasGif ? 'Sent a GIF' : 'Sent an attachment';
  const pushBody = replyTo ? `Replied: ${messagePreview}` : messagePreview;
  const convName = (conversation as any).name;
  const pushTitle = convName ? convName : senderName;
  const pushBodyFinal = convName ? `${senderName}: ${pushBody}` : pushBody;
  const messageForClient = await broadcastDeliveredSupraSpaceMessage({
    conversation,
    message,
    sender: req.crmUser,
    replyTo,
    organizationId: (req.crmUser!.organizationId as any)?.toString?.() || '',
    pushTitle,
    pushBody: pushBodyFinal,
    mentionText: content?.trim() || '',
  });

  res.status(201).json(new ApiResponse(201, messageForClient, 'Message sent'));
});

/** POST /api/supraspace/conversations/:id/upload  — files & voice notes */
const postDayPulseReport = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const orgId = (req.crmUser!.organizationId as any)?.toString();
  const { content, attachments, dayPulseReportId } = req.body || {};

  if (!orgId) throw new ApiError(403, 'Your account is not linked to an organization');

  if (dayPulseReportId) {
    if (!mongoose.Types.ObjectId.isValid(dayPulseReportId)) {
      throw new ApiError(400, 'Invalid DayPulse report id');
    }

    const report = await DayPulse.findOne({
      _id: dayPulseReportId,
      organizationId: req.crmUser!.organizationId,
      deletedAt: null,
    }).lean();
    if (!report) throw new ApiError(404, 'DayPulse report not found');

    const isOwner = report.userId.toString() === userId.toString();
    const isAdmin = (req.crmUser as any)?.role === 'admin';
    if (!isOwner && !isAdmin) {
      throw new ApiError(403, 'Only the report owner or an admin can retry report synchronization');
    }

    const synced = await syncDayPulseReportToSupraSpace(report);
    const message = await SupraSpaceMessage.findById(synced.messageId)
      .populate('sender', 'fullName username avatar')
      .lean();
    const messageForClient = message ? await signAttachments({ ...message } as any) : null;

    return res.status(synced.created ? 201 : 200).json(
      new ApiResponse(
        synced.created ? 201 : 200,
        { conversationId: synced.conversationId, message: messageForClient, created: synced.created },
        synced.created ? 'DayPulse report posted' : 'DayPulse report already synchronized',
      ),
    );
  }

  if (!content?.trim()) throw new ApiError(400, 'Report content is required');

  const conversation = await getOrCreateDayPulseReportConversation(orgId, userId);

  const recentBackendSync = await SupraSpaceMessage.findOne({
    conversationId: conversation._id,
    sender: userId,
    content: content.trim(),
    'metadata.source': 'daypulse',
    createdAt: { $gte: new Date(Date.now() - 10 * 60 * 1000) },
  }).populate('sender', 'fullName username avatar');

  if (recentBackendSync) {
    const existingForClient = await signAttachments(recentBackendSync.toObject() as any);
    return res.status(200).json(
      new ApiResponse(
        200,
        { conversationId: conversation._id, message: existingForClient, created: false },
        'DayPulse report already synchronized',
      ),
    );
  }

  const normalizedAttachments = Array.isArray(attachments) ? attachments : [];
  const hasImage = normalizedAttachments.some((a: any) => a.mimeType?.startsWith('image/'));
  const msgType: any = normalizedAttachments.length
    ? hasImage && normalizedAttachments.length === 1 ? 'image' : 'file'
    : 'system';

  const message = await SupraSpaceMessage.create({
    conversationId: conversation._id,
    sender: userId,
    content: content.trim(),
    type: msgType,
    attachments: normalizedAttachments,
    readBy: [userId],
  });

  await message.populate('sender', 'fullName username avatar');
  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  conversation.deletedFor = [];
  await conversation.save({ validateModifiedOnly: true });

  const messageForClient = await signAttachments(message.toObject() as any);
  emitToConversation(conversation, 'conversation:updated', {
    _id: conversation._id.toString(),
    name: DAYPULSE_REPORT_CHANNEL_NAME,
    lastMessage: messageForClient,
    lastMessageAt: message.createdAt,
  });
  emitToConversation(conversation, 'message:new', {
    conversationId: conversation._id.toString(),
    message: messageForClient,
  });

  const dpSenderName = (req.crmUser as any)?.fullName || 'Someone';
  const dpBody = content.trim() ? truncateWithEllipsis(stripMessageFormatting(content.trim()), 120) : 'Posted a report';
  pushToConversationMembers(
    conversation,
    userId.toString(),
    DAYPULSE_REPORT_CHANNEL_NAME,
    `${dpSenderName}: ${dpBody}`,
    '',
    message._id.toString()
  );

  res.status(201).json(new ApiResponse(201, { conversationId: conversation._id, message: messageForClient, created: true }, 'DayPulse report posted'));
});

const uploadAttachment = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { replyTo, content, duration } = req.body;
  if (content !== undefined && (typeof content !== 'string' || content.length > 10000)) throw new ApiError(400, 'Invalid message content');
  const clientMessageId = validateClientMessageId(req.body.clientMessageId);

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (isDayPulseReportConversation(conversation)) {
    throw new ApiError(403, 'DayPulse Reports is read-only. Reports are posted automatically from DayPulse.');
  }
  if (isShiftAlertsConversation(conversation)) {
    throw new ApiError(403, 'Shift Alerts is read-only. Alerts are posted automatically by the system.');
  }

  await validateSupraSpaceReply(replyTo, id);
  const files = getSupraSpaceUploadFiles(req.files);
  if (!files || files.length === 0) throw new ApiError(400, 'No files uploaded');
  const thumbnailsByIndex = mapSupraSpaceThumbnails(req.files, req.body);

  const attachments: any[] = [];
  let hasImage = false;
  let hasAudio = false;

  for (const [index, file] of files.entries()) {
    const mimeType = normalizeSupraSpaceMimeType(file);
    file.mimetype = mimeType;
    const isImage = isSupraSpaceImageUpload(file, mimeType);
    const isVideo = isSupraSpaceVideoUpload(file, mimeType);
    const isAudio = mimeType.startsWith('audio/');
    if (isImage) hasImage = true;
    if (isAudio) hasAudio = true;
    const dimensions = await getSupraSpaceImageDimensions(file, isImage);

    let fileUrl: string;
    let thumbnailUrl: string | undefined;
    const uploadedKeys: string[] = [];
    try {
      fileUrl = await storageService.upload(file, 'chat-attachments', BucketType.PRIVATE, { allowLocalFallback: false });
      uploadedKeys.push(storageService.getKeyFromUrl(fileUrl) || fileUrl);
      if (isImage) thumbnailUrl = fileUrl;
      else if (isVideo) {
        thumbnailUrl = await uploadSupraSpaceAttachmentThumbnail(thumbnailsByIndex.get(index));
        if (thumbnailUrl) uploadedKeys.push(storageService.getKeyFromUrl(thumbnailUrl) || thumbnailUrl);
      }
    } catch (err: any) {
      await Promise.all(uploadedKeys.map(key => storageService.delete(key).catch(() => undefined)));
      await Promise.all(attachments.map(a => deleteSupraSpaceAttachmentFiles(a)));
      logger.error({ err, conversationId: id, fileName: file.originalname }, '[SupraSpace] Attachment upload failed');
      throw new ApiError(503, 'Attachment upload is temporarily unavailable. Please try again.');
    }
    const fileKey = storageService.getKeyFromUrl(fileUrl) || fileUrl;

    attachments.push({
      url: fileUrl,
      fileKey,
      originalName: file.originalname,
      mimeType,
      size: file.size,
      thumbnailUrl,
      duration: isAudio && duration ? Number(duration) : undefined,
      ...dimensions,
    });
  }

  const type = hasAudio && files.length === 1 ? 'voice'
    : hasImage && files.length === 1 ? 'image'
    : 'file';

  const delivery = await createSupraSpaceMessageOnce({
    conversationId: id,
    sender: userId,
    content: content?.trim() || '',
    type,
    attachments,
    replyTo: replyTo || null,
    readBy: [userId],
  }, clientMessageId).catch(async error => {
    await Promise.all(attachments.map(attachment => deleteSupraSpaceAttachmentFiles(attachment)));
    throw error;
  });
  const { message, created } = delivery;
  if (!created) {
    await Promise.all(attachments.map(attachment => deleteSupraSpaceAttachmentFiles(attachment)));
    return res.json(new ApiResponse(200, await serializeDeliveredMessage(message, req.crmUser, replyTo), 'Message already accepted'));
  }

  const fileSenderName = (req.crmUser as any)?.fullName || 'Someone';
  const convNameFile = (conversation as any).name;
  const messageForClient = await broadcastDeliveredSupraSpaceMessage({
    conversation,
    message,
    sender: req.crmUser,
    replyTo,
    organizationId: (req.crmUser!.organizationId as any)?.toString?.() || '',
    pushTitle: convNameFile ?? fileSenderName,
    pushBody: convNameFile ? `${fileSenderName}: Sent a file` : 'Sent a file',
    mentionText: content?.trim() || '',
  });

  res.status(201).json(new ApiResponse(201, messageForClient, 'File sent'));
});

/** POST /api/supraspace/messages/:messageId/react  { emoji }  — toggle reaction */
const reactToMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;
  const { emoji } = req.body;
  const emojiValue = typeof emoji === 'string' ? emoji.trim() : '';
  if (!emojiValue) throw new ApiError(400, 'emoji is required');

  const message = await SupraSpaceMessage.findById(messageId);
  if (!message || message.isDeleted) throw new ApiError(404, 'Message not found');

  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  let reactionAdded = false;
  let reactionRemoved = false;
  const existing = message.reactions.find((reaction) => reaction.emoji === emojiValue);
  if (existing) {
    if (idIn(existing.users as any, userId)) {
      existing.users = existing.users.filter((reactionUserId) => reactionUserId.toString() !== userId.toString()) as any;
      if (existing.users.length === 0) message.reactions = message.reactions.filter((reaction) => reaction.emoji !== emojiValue) as any;
      reactionRemoved = true;
    } else {
      existing.users.push(userId as any);
      reactionAdded = true;
    }
  } else {
    message.reactions.push({ emoji: emojiValue, users: [userId] } as any);
    reactionAdded = true;
  }
  message.markModified('reactions');
  await message.save();

  const messageIdString = message._id.toString();
  const reactionCreatedAt = new Date();
  const targetUserId = message.sender.toString();
  const reactorName = (req.crmUser as any)?.fullName || 'Someone';
  let reactionActivity: any = undefined;
  let reactionActorId: string | undefined;
  let reactionTargetUserId: string | undefined;

  if (reactionAdded) {
    const dbReactionActivity = {
      messageId: message._id,
      userId,
      userName: reactorName,
      emoji: emojiValue,
      targetUserId: message.sender,
      createdAt: reactionCreatedAt,
    };
    await SupraSpaceConversation.updateOne(
      { _id: message.conversationId },
      { $set: { lastReaction: dbReactionActivity } }
    );
    (conversation as any).lastReaction = dbReactionActivity;
    reactionActivity = {
      messageId: messageIdString,
      userId: userId.toString(),
      userName: reactorName,
      emoji: emojiValue,
      targetUserId,
      createdAt: reactionCreatedAt.toISOString(),
    };
    notifyMessageReaction({
      conversation,
      targetUserId,
      reactorId: userId.toString(),
      reactorName,
      emoji: emojiValue,
      messageId: messageIdString,
      organizationId: (req.crmUser!.organizationId as any).toString(),
    });
  } else if (reactionRemoved) {
    void withdrawMessageReactionNotice({
      targetUserId,
      reactorId: userId.toString(),
      emoji: emojiValue,
      messageId: messageIdString,
    });
    const storedReaction = (conversation as any).lastReaction;
    const shouldClearLastReaction =
      storedReaction?.messageId?.toString?.() === messageIdString &&
      storedReaction?.userId?.toString?.() === userId.toString() &&
      storedReaction?.emoji === emojiValue;

    if (shouldClearLastReaction) {
      await SupraSpaceConversation.updateOne(
        {
          _id: message.conversationId,
          'lastReaction.messageId': message._id,
          'lastReaction.userId': userId,
          'lastReaction.emoji': emojiValue,
        },
        { $unset: { lastReaction: '' } },
      );
      reactionActivity = null;
      reactionActorId = userId.toString();
      reactionTargetUserId = targetUserId;
    }
  }

  const payload = {
    conversationId: message.conversationId.toString(),
    messageId: messageIdString,
    reactions: message.reactions,
    reactionActivity,
    reactionActorId,
    reactionTargetUserId,
  };
  emitToConversation(conversation, 'message:reaction', payload);
  res.json(new ApiResponse(200, payload, 'Reaction updated'));
});

const pinMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;
  const pinned = req.body?.pinned !== false;

  const message = await SupraSpaceMessage.findById(messageId);
  if (!message || message.isDeleted || message.scheduledStatus === 'pending') throw new ApiError(404, 'Message not found');

  const conversation = await SupraSpaceConversation.findById(message.conversationId);
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const alreadyPinned = (message.pinnedBy || []).length > 0;
  const changed = pinned !== alreadyPinned;
  if (pinned) {
    // A message pin is shared by the whole conversation. `pinnedBy` is the
    // actor audit field, not a collection of per-member pin votes.
    if (!alreadyPinned) {
      message.pinnedBy = [userId as any];
      message.pinnedAt = new Date();
    }
  } else {
    // Every member who can see the shared pin can remove it from the
    // conversation, matching the controls exposed by the clients.
    message.pinnedBy = [];
    message.pinnedAt = null;
  }
  await message.save();

  // Pin activity is a real conversation event, like membership activity—not a
  // client-only marker attached to the older message being pinned. Persisting
  // it makes the alert appear at the latest position after reloads and for
  // every connected member.
  const activityMessage = changed
    ? await createConversationActivityMessage(
      conversation,
      req.crmUser!,
      `${req.crmUser!.fullName || 'Someone'} ${pinned ? 'pinned' : 'unpinned'} a message.`,
      {
        activityType: pinned ? 'message_pinned' : 'message_unpinned',
        activityTargetMessageId: message._id,
      },
    )
    : null;

  const payload = {
    conversationId: message.conversationId.toString(),
    messageId,
    pinned: message.pinnedBy.length > 0,
    pinnedBy: message.pinnedBy.map(String),
    pinnedAt: message.pinnedAt,
  };
  emitToConversation(conversation, 'message:pinned', payload);
  if (activityMessage) {
    emitToConversation(conversation, 'message:new', {
      conversationId: message.conversationId.toString(),
      message: activityMessage,
    });
  }
  res.json(new ApiResponse(200, payload, payload.pinned ? 'Message pinned' : 'Message unpinned'));
});

/** DELETE /api/supraspace/messages/:messageId  — soft delete (sender only) */
const deleteMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;

  const message = await SupraSpaceMessage.findById(messageId).lean();
  if (!message) throw new ApiError(404, 'Message not found');
  if (message.sender.toString() !== userId.toString()) throw new ApiError(403, 'You can only delete your own messages');
  if (message.isDeleted) return res.json(new ApiResponse(200, null, 'Message already deleted'));

  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  await SupraSpaceMessage.findByIdAndUpdate(
    messageId,
    { $set: { isDeleted: true, deletedAt: new Date(), content: '', attachments: [], gif: null, poll: null, event: null } },
    { runValidators: false }
  );

  if (message.attachments && message.attachments.length > 0) {
    for (const a of message.attachments) {
      await deleteSupraSpaceAttachmentFiles(a, { messageId });
    }
  }

  if (conversation) {
    const summary = await recomputeConversationLastMessage(message.conversationId, message._id);
    const unreadUserIds = (conversation.members || [])
      .filter((member: any) => member.toString() !== message.sender.toString() && !idIn(message.readBy as any, member))
      .map((member: any) => member.toString());
    emitToConversation(conversation, 'message:deleted', {
      conversationId: message.conversationId.toString(),
      messageId,
      unreadUserIds,
    });
    if (summary) {
      emitToConversation(conversation, 'conversation:updated', {
        _id: summary._id.toString(),
        lastMessage: summary.lastMessage,
        lastMessageAt: summary.lastMessageAt,
        lastReaction: summary.lastReaction || null,
      });
    }
  }
  res.json(new ApiResponse(200, null, 'Message deleted'));
});

/** PATCH /api/supraspace/messages/:messageId  { content }  — edit own message text/caption */
const editMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;
  const { content } = req.body;

  const message = await SupraSpaceMessage.findById(messageId);
  if (!message || message.isDeleted) throw new ApiError(404, 'Message not found');
  if (message.sender.toString() !== userId.toString()) throw new ApiError(403, 'You can only edit your own messages');
  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (message.type === 'voice' || message.type === 'poll' || message.type === 'event') {
    throw new ApiError(400, 'This message type cannot be edited');
  }
  if (!content?.trim() && message.attachments.length === 0) throw new ApiError(400, 'Content is required');

  message.content = content?.trim() || '';
  message.isEdited = true;
  await message.save();

  if (conversation) {
    emitToConversation(conversation, 'message:edited', {
      conversationId: message.conversationId.toString(),
      messageId,
      content: message.content,
    });
  }

  res.json(new ApiResponse(200, { content: message.content, isEdited: true }, 'Message edited'));
});

/** PATCH /api/supraspace/messages/:messageId/attachments — replace/remove attachments and update caption */
const replaceMessageAttachments = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;
  const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  const replaceIndexRaw = req.body.replaceIndex;
  const replaceIndex = replaceIndexRaw === undefined || replaceIndexRaw === null || replaceIndexRaw === ''
    ? null
    : Number.parseInt(String(replaceIndexRaw), 10);
  const files = getSupraSpaceUploadFiles(req.files);
  const thumbnailsByIndex = mapSupraSpaceThumbnails(req.files, req.body);

  const message = await SupraSpaceMessage.findById(messageId);
  if (!message || message.isDeleted) throw new ApiError(404, 'Message not found');
  if (message.sender.toString() !== userId.toString()) throw new ApiError(403, 'You can only edit your own messages');
  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (message.type === 'voice' || message.type === 'poll' || message.type === 'event' || message.type === 'gif') {
    throw new ApiError(400, 'This message type cannot have its attachments replaced');
  }
  if (replaceIndex !== null && (!Number.isInteger(replaceIndex) || replaceIndex < 0)) {
    throw new ApiError(400, 'Invalid attachment replacement target');
  }
  if (replaceIndex !== null && files.length !== 1) {
    throw new ApiError(400, 'Choose one file to replace this attachment');
  }
  if (!content && files.length === 0) throw new ApiError(400, 'A message or attachment is required');

  const oldAttachments = [...(message.attachments || [])];
  if (replaceIndex !== null && replaceIndex >= oldAttachments.length) {
    throw new ApiError(400, 'Attachment replacement target was not found');
  }
  const replacements: any[] = [];
  try {
    for (const [index, file] of files.entries()) {
      const mimeType = normalizeSupraSpaceMimeType(file);
      file.mimetype = mimeType;
      const isImage = isSupraSpaceImageUpload(file, mimeType);
      const isVideo = isSupraSpaceVideoUpload(file, mimeType);
      const dimensions = await getSupraSpaceImageDimensions(file, isImage);
      const uploadedKeys: string[] = [];
      try {
        const fileUrl = await storageService.upload(file, 'chat-attachments', BucketType.PRIVATE, { allowLocalFallback: false });
        const fileKey = storageService.getKeyFromUrl(fileUrl) || fileUrl;
        uploadedKeys.push(fileKey);
        let thumbnailUrl: string | undefined = isImage ? fileUrl : undefined;
        if (isVideo) {
          thumbnailUrl = await uploadSupraSpaceAttachmentThumbnail(thumbnailsByIndex.get(index));
          if (thumbnailUrl) uploadedKeys.push(storageService.getKeyFromUrl(thumbnailUrl) || thumbnailUrl);
        }
        replacements.push({
          url: fileUrl,
          fileKey,
          originalName: file.originalname,
          mimeType,
          size: file.size,
          thumbnailUrl,
          ...dimensions,
        });
      } catch (err) {
        await Promise.all(uploadedKeys.map(key => storageService.delete(key).catch(() => undefined)));
        throw err;
      }
    }
  } catch (err) {
    await Promise.all(replacements.map(a => deleteSupraSpaceAttachmentFiles(a)));
    logger.error({ err, messageId }, '[SupraSpace] Attachment replacement failed');
    throw new ApiError(503, 'Attachment replacement is temporarily unavailable. Please try again.');
  }

  message.content = content;
  const nextAttachments = replaceIndex === null
    ? replacements
    : oldAttachments.map((attachment, index) => index === replaceIndex ? replacements[0] : attachment);
  const removedAttachments = replaceIndex === null
    ? oldAttachments
    : oldAttachments.filter((_, index) => index === replaceIndex);

  message.attachments = nextAttachments as any;
  message.type = nextAttachments.some((a: any) => a.mimeType.startsWith('image/')) && nextAttachments.length === 1
    ? 'image'
    : nextAttachments.length > 0 ? 'file' : 'text';
  message.isEdited = true;

  try {
    await message.save();
  } catch (err) {
    await Promise.all(replacements.map(a => deleteSupraSpaceAttachmentFiles(a)));
    throw err;
  }

  await Promise.all(removedAttachments.map(a => deleteSupraSpaceAttachmentFiles(a, { messageId })));

  const messageForClient = await signAttachments(message.toObject() as any);
  if (conversation) {
    emitToConversation(conversation, 'message:edited', {
      conversationId: message.conversationId.toString(),
      messageId,
      content: message.content,
      attachments: messageForClient.attachments,
      type: message.type,
    });
  }

  res.json(new ApiResponse(200, messageForClient, files.length ? 'Attachment replaced' : 'Attachment removed'));
});

// ─── Polls ───────────────────────────────────────────────────────────────────

/** POST /api/supraspace/conversations/:id/poll  { question, options[], allowMultiple } */
const createPoll = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { question, options, allowMultiple } = req.body;

  if (!question?.trim()) throw new ApiError(400, 'Poll question is required');
  const opts = (options || []).map((t: string) => t?.trim()).filter(Boolean);
  if (opts.length < 2) throw new ApiError(400, 'At least two options are required');

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (isDayPulseReportConversation(conversation)) {
    throw new ApiError(403, 'DayPulse Reports is read-only. Reports are posted automatically from DayPulse.');
  }
  if (isShiftAlertsConversation(conversation)) {
    throw new ApiError(403, 'Shift Alerts is read-only. Alerts are posted automatically by the system.');
  }

  const message = await SupraSpaceMessage.create({
    conversationId: id,
    sender: userId,
    type: 'poll',
    content: '',
    poll: {
      question: question.trim(),
      allowMultiple: !!allowMultiple,
      closed: false,
      options: opts.map((text: string, i: number) => ({ id: `opt_${i}_${Date.now()}`, text, votes: [] })),
    },
    readBy: [userId],
  });

  await message.populate('sender', 'fullName username avatar');
  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  await conversation.save();

  const messageForClient = message.toObject();
  emitToConversation(conversation, 'message:new', { conversationId: id, message: messageForClient });

  const pollSenderName = (req.crmUser as any)?.fullName || 'Someone';
  const convNamePoll = (conversation as any).name;
  pushToConversationMembers(
    conversation,
    userId.toString(),
    convNamePoll ?? pollSenderName,
    convNamePoll ? `${pollSenderName}: Started a poll — ${question.trim()}` : `Started a poll: ${question.trim()}`,
    '',
    message._id.toString()
  );

  res.status(201).json(new ApiResponse(201, messageForClient, 'Poll created'));
});

/** POST /api/supraspace/messages/:messageId/poll/vote  { optionId } */
const votePoll = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;
  const { optionId } = req.body;

  const message = await SupraSpaceMessage.findById(messageId);
  if (!message || !message.poll) throw new ApiError(404, 'Poll not found');
  if (message.poll.closed) throw new ApiError(400, 'This poll is closed');

  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const uid = userId.toString();
  message.poll.options = message.poll.options.map((o) => {
    const hasVoted = idIn(o.votes as any, userId);
    if (o.id === optionId) {
      o.votes = hasVoted ? (o.votes.filter((v) => v.toString() !== uid) as any) : ([...o.votes, userId] as any);
    } else if (!message.poll!.allowMultiple) {
      o.votes = o.votes.filter((v) => v.toString() !== uid) as any;
    }
    return o;
  }) as any;
  message.markModified('poll');
  await message.save();

  const payload = { conversationId: message.conversationId.toString(), messageId, poll: message.poll };
  emitToConversation(conversation, 'message:poll', payload);
  res.json(new ApiResponse(200, payload, 'Vote recorded'));
});

// ─── Events ──────────────────────────────────────────────────────────────────

/** POST /api/supraspace/conversations/:id/event */
const createEvent = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { title, description, location, startTime, endTime } = req.body;

  if (!title?.trim()) throw new ApiError(400, 'Event title is required');
  if (!startTime) throw new ApiError(400, 'Event start time is required');

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (isDayPulseReportConversation(conversation)) {
    throw new ApiError(403, 'DayPulse Reports is read-only. Reports are posted automatically from DayPulse.');
  }
  if (isShiftAlertsConversation(conversation)) {
    throw new ApiError(403, 'Shift Alerts is read-only. Alerts are posted automatically by the system.');
  }

  const message = await SupraSpaceMessage.create({
    conversationId: id,
    sender: userId,
    type: 'event',
    content: '',
    event: {
      title: title.trim(),
      description: description?.trim() || '',
      location: location?.trim() || '',
      startTime: new Date(startTime),
      endTime: endTime ? new Date(endTime) : null,
      going: [userId],
      maybe: [],
      declined: [],
    },
    readBy: [userId],
  });

  await message.populate('sender', 'fullName username avatar');
  conversation.lastMessage = message._id as any;
  conversation.lastMessageAt = message.createdAt;
  await conversation.save();

  const messageForClient = message.toObject();
  emitToConversation(conversation, 'message:new', { conversationId: id, message: messageForClient });

  const eventSenderName = (req.crmUser as any)?.fullName || 'Someone';
  const convNameEvent = (conversation as any).name;
  pushToConversationMembers(
    conversation,
    userId.toString(),
    convNameEvent ?? eventSenderName,
    convNameEvent ? `${eventSenderName}: Created an event — ${title.trim()}` : `New event: ${title.trim()}`,
    '',
    message._id.toString()
  );

  res.status(201).json(new ApiResponse(201, messageForClient, 'Event created'));
});

/** POST /api/supraspace/messages/:messageId/event/rsvp  { response: going|maybe|declined } */
const rsvpEvent = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { messageId } = req.params;
  const { response } = req.body;
  if (!['going', 'maybe', 'declined'].includes(response)) throw new ApiError(400, 'Invalid RSVP response');

  const message = await SupraSpaceMessage.findById(messageId);
  if (!message || !message.event) throw new ApiError(404, 'Event not found');

  const conversation = await SupraSpaceConversation.findById(message.conversationId).lean();
  if (!conversation || !idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);

  const uid = userId.toString();
  (['going', 'maybe', 'declined'] as const).forEach((key) => {
    message.event![key] = (message.event![key] as any).filter((u: any) => u.toString() !== uid);
  });
  (message.event as any)[response].push(userId);
  message.markModified('event');
  await message.save();

  const payload = { conversationId: message.conversationId.toString(), messageId, event: message.event };
  emitToConversation(conversation, 'message:event', payload);
  res.json(new ApiResponse(200, payload, 'RSVP recorded'));
});

// ─── Users / Presence ──────────────────────────────────────────────────────

/** GET /api/supraspace/users */
const getCrmUsers = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const organizationId = req.crmUser!.organizationId;
  const users = await CrmUser.find({
    _id: { $ne: userId },
    organizationId,
    isActive: true,
    isBot: { $ne: true },
  })
    .select('fullName username avatar role email')
    .sort({ fullName: 1 })
    .lean();
  const presenceMap = await resolvePresenceForCrmRoster(users);
  const withPresence = users.map((u: any) => ({ ...u, presence: presenceMap.get(u._id.toString()) }));
  res.json(new ApiResponse(200, withPresence, 'Users fetched'));
});

/** GET /api/supraspace/active  — all team users, real onlineStatus resolved via presenceBridge */
const getActiveUsers = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const organizationId = req.crmUser!.organizationId;
  const users = await CrmUser.find({
    _id: { $ne: userId },
    organizationId,
    isActive: true,
    isBot: { $ne: true },
  })
    .select('fullName username avatar role email')
    .sort({ fullName: 1 })
    .lean();
  const presenceMap = await resolvePresenceForCrmRoster(users);
  const withPresence = users.map((u: any) => ({ ...u, presence: presenceMap.get(u._id.toString()) }));
  res.json(new ApiResponse(200, withPresence, 'Team users fetched'));
});

const getSessionToken = asyncHandler(async (req: Request, res: Response) => {
  const mainUser = req.user as IUser;
  const organizationId =
    (req.orgId as string | undefined) ??
    mainUser.organizationId?.toString();

  if (!organizationId) {
    throw new ApiError(403, 'Your account is not linked to an organization.');
  }

  const crmUser = await ensureCrmIdentityForMainUser(
    mainUser as MainUserForCrmIdentity,
    organizationId,
  );

  const token = generateCrmToken(crmUser._id.toString(), '30d');

  res.json(new ApiResponse(200, { token }, 'Session token issued'));
});

const ONLINE_STATUS_VALUES = ['online', 'idle', 'away', 'busy', 'offline', 'do_not_disturb'] as const;

const updateMyStatus = asyncHandler(async (req: Request, res: Response) => {
  const crmUser = req.crmUser!;
  const orgId = req.orgId as string;
  const { status, customStatus } = req.body as { status?: string; customStatus?: string | null };

  if (!status || !ONLINE_STATUS_VALUES.includes(status as any)) {
    throw new ApiError(400, 'Invalid status value');
  }
  if (!crmUser.email) {
    throw new ApiError(400, 'No linked account email for this identity.');
  }

  const mainUser = await User.findOne({ email: crmUser.email.toLowerCase() }).select('_id');
  if (!mainUser) {
    throw new ApiError(404, 'No linked Suprah AI account found for this identity.');
  }

  const updated = await profileService.updateOnlineStatus(
    mainUser._id.toString(),
    status as any,
    customStatus ?? undefined,
    null,
  );

  if (orgId) {
    await emitPresenceUpdate(orgId, {
      userId: mainUser._id.toString(),
      email: crmUser.email,
      onlineStatus: status,
      customStatus: customStatus ?? null,
      lastActive: new Date().toISOString(),
    });
  }

  res.json(new ApiResponse(200, { onlineStatus: updated.onlineStatus, customStatus: updated.customStatus }, 'Status updated'));
});

// ─── Spaces ───────────────────────────────────────────────────────────────────

/** GET /api/supraspace/spaces */
const getSpaces = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;

  const spaces = await SupraSpaceSpace.find({ members: userId, isActive: true })
    .populate('members', 'fullName username avatar role')
    .sort({ createdAt: 1 })
    .lean();

  res.json(new ApiResponse(200, spaces, 'Spaces fetched'));
});

/** POST /api/supraspace/spaces  { name, emoji?, memberIds[] } */
const createSpace = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { name, emoji, memberIds = [] } = req.body;

  if (!name?.trim()) throw new ApiError(400, 'Space name is required');

  const validMembers = await validateSupraSpaceMembers(memberIds, req.crmUser!.organizationId);
  const uniqueMembers = [...new Set([userId.toString(), ...validMembers])];

  const space = await SupraSpaceSpace.create({
    name: name.trim(),
    emoji: emoji || null,
    members: uniqueMembers,
    admins: [userId],
    createdBy: userId,
  });

  await space.populate('members', 'fullName username avatar role');

  const io = getIO();
  uniqueMembers.forEach((mId: string) => {
    io.to(`user:${mId}`).emit('space:new', { space });
  });

  res.json(new ApiResponse(201, { space }, 'Space created'));
});

/** PATCH /api/supraspace/spaces/:id  { name?, emoji?, addMembers?, removeMembers? } */
const updateSpace = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { name, emoji, addMembers, removeMembers } = req.body;

  const space = await SupraSpaceSpace.findById(id);
  if (!space) throw new ApiError(404, 'Space not found');
  if (!idIn(space.admins as any, userId)) throw new ApiError(403, 'Only admins can update this space');

  if (name?.trim()) space.name = name.trim();
  if (emoji !== undefined) space.emoji = emoji;

  if (Array.isArray(addMembers) && addMembers.length) {
    addMembers.forEach((mId: string) => {
      if (!idIn(space.members as any, mId)) space.members.push(mId as any);
    });
  }
  if (Array.isArray(removeMembers) && removeMembers.length) {
    space.members = space.members.filter(m => !removeMembers.includes(m.toString())) as any;
  }

  await space.save();
  await space.populate('members', 'fullName username avatar role');

  const io = getIO();
  (space.members as any[]).forEach((m: any) => {
    io.to(`user:${m._id?.toString() || m.toString()}`).emit('space:updated', { space });
  });

  res.json(new ApiResponse(200, space, 'Space updated'));
});

/** DELETE /api/supraspace/spaces/:id */
const deleteSpace = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;

  const space = await SupraSpaceSpace.findById(id);
  if (!space) throw new ApiError(404, 'Space not found');
  if (!idIn(space.admins as any, userId)) throw new ApiError(403, 'Only admins can delete this space');

  // Unlink all conversations from this space (move them back to Channels)
  await SupraSpaceConversation.updateMany({ spaceId: id }, { $set: { spaceId: null } });

  space.isActive = false;
  await space.save();

  const io = getIO();
  (space.members as any[]).forEach((m: any) => {
    io.to(`user:${m.toString ? m.toString() : m}`).emit('space:deleted', { spaceId: id });
  });

  res.json(new ApiResponse(200, { spaceId: id }, 'Space deleted'));
});

/** PATCH /api/supraspace/conversations/:id/space  { spaceId: string | null } */
const moveConversationToSpace = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id } = req.params;
  const { spaceId } = req.body;

  const conversation = await SupraSpaceConversation.findById(id);
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member of this conversation');
  assertConversationWritable(conversation, userId);
  if (conversation.type !== 'group') throw new ApiError(400, 'Only group conversations can be moved to a space');

  if (spaceId) {
    const space = await SupraSpaceSpace.findById(spaceId);
    if (!space) throw new ApiError(404, 'Space not found');
    if (!idIn(space.members as any, userId)) throw new ApiError(403, 'You are not a member of that space');
    (conversation as any).spaceId = space._id;
  } else {
    (conversation as any).spaceId = null;
  }

  await conversation.save();

  emitToConversation(conversation, 'conversation:moved', { conversationId: id, spaceId: spaceId || null });

  res.json(new ApiResponse(200, { conversationId: id, spaceId: spaceId || null }, 'Conversation moved'));
});

/** GET /api/supraspace/conversations/:id/messages/:msgId/voice — proxy-streams private audio */
const streamVoiceMessage = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.crmUser!._id;
  const { id, msgId } = req.params;

  const conversation = await SupraSpaceConversation.findById(id).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found');
  if (!idIn(conversation.members as any, userId)) throw new ApiError(403, 'Not a member');

  const message = await SupraSpaceMessage.findOne({ _id: msgId, conversationId: id }).lean();
  if (!message || message.type !== 'voice') throw new ApiError(404, 'Voice message not found');

  const att = (message.attachments || []).find((a: any) => a.mimeType?.startsWith('audio/'));
  if (!att) throw new ApiError(404, 'No audio attachment');

  const key: string = att.fileKey || att.url;

  // Full http URL → redirect to it (presigned URL or public URL)
  if (key.startsWith('http')) {
    res.setHeader('Cache-Control', 'private, max-age=60');
    return res.redirect(302, key);
  }

  // R2 key or local path → generate fresh signed URL and redirect
  const signed = await storageService.getSignedUrl(key, 3600);
  if (signed) {
    res.setHeader('Cache-Control', 'private, max-age=60');
    return res.redirect(302, signed);
  }

  // Last resort: stream directly from local storage
  const result = await storageService.streamPrivateFile(key);
  if (!result) throw new ApiError(404, 'Audio file not found in storage');

  res.setHeader('Content-Type', att.mimeType || 'audio/webm');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=300');
  result.stream.pipe(res);
});

const supraSpaceController = {
  getSessionToken,
  updateMyStatus,
  getConversations,
  getOrCreateDirect,
  createGroup,
  updateConversation,
  setChannelGrok,
  updateAvatar,
  deleteConversation,
  archiveConversation,
  markConversationUnread,
  pinConversation,
  updateConversationNotifications,
  setTheme,
  updateMemberSettings,
  getMessages,
  getDeliveredMessage,
  getConversationAttachments,
  getPinnedMessages,
  getConversationThreadReport,
  searchInConversation,
  searchGifs,
  searchMessages,
  sendMessage,
  postDayPulseReport,
  uploadAttachment,
  reactToMessage,
  pinMessage,
  editMessage,
  replaceMessageAttachments,
  deleteMessage,
  createPoll,
  votePoll,
  createEvent,
  rsvpEvent,
  getCrmUsers,
  getActiveUsers,
  getSpaces,
  createSpace,
  updateSpace,
  deleteSpace,
  moveConversationToSpace,
  streamVoiceMessage,
};

export default supraSpaceController;
