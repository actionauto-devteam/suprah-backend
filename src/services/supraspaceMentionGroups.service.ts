import mongoose from 'mongoose';
import CrmUser from '../models/CrmUser.model';
import CrmLocation from '../models/CrmLocation.model';
import SupraSpaceConversation from '../models/SupraSpaceConversation.model';
import SupraSpaceMentionGroup from '../models/SupraSpaceMentionGroup.model';
import SupraSpaceMessage from '../models/SupraSpaceMessage.model';
import { ApiError } from '../utils/ApiError';

export const MENTION_GROUP_NAME_MIN = 2;
export const MENTION_GROUP_NAME_MAX = 80;
export const MENTION_GROUP_HANDLE_MIN = 2;
export const MENTION_GROUP_HANDLE_MAX = 40;
export const MENTION_GROUP_MEMBER_MAX = 200;
export const MENTION_GROUP_HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const RESERVED_MENTION_HANDLES = new Set(['all', 'everyone', 'here', 'channel']);

/** @[Display Name](group:24-hex-id) */
export const GROUP_MENTION_TOKEN_REGEX = /@\[([^\]\n]{1,80})\]\(group:([a-fA-F0-9]{24})\)/g;

export interface MentionGroupRecord {
  _id: mongoose.Types.ObjectId | string;
  organizationId?: mongoose.Types.ObjectId | string;
  name: string;
  handle: string;
  members: Array<mongoose.Types.ObjectId | string>;
  locationId?: mongoose.Types.ObjectId | string | null;
  createdBy?: mongoose.Types.ObjectId | string;
  updatedBy?: mongoose.Types.ObjectId | string;
  createdAt?: Date;
  updatedAt?: Date;
}

export function canManageMentionGroups(user: { role?: string | null } | null | undefined): boolean {
  return user?.role === 'admin' || user?.role === 'manager';
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function slugifyMentionHandle(name: string): string {
  return String(name || '')
    .normalize('NFKD')
    .replace(/['’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MENTION_GROUP_HANDLE_MAX)
    .replace(/-+$/g, '');
}

export function normalizeMentionHandle(value: unknown, fallbackName?: string): string {
  const raw = typeof value === 'string' && value.trim() ? value : fallbackName || '';
  const handle = slugifyMentionHandle(raw);
  if (handle.length < MENTION_GROUP_HANDLE_MIN || handle.length > MENTION_GROUP_HANDLE_MAX) {
    throw new ApiError(400, 'Handle must be 2–40 letters, numbers, or hyphens');
  }
  if (!MENTION_GROUP_HANDLE_PATTERN.test(handle)) {
    throw new ApiError(400, 'Handle must be 2–40 letters, numbers, or hyphens');
  }
  if (RESERVED_MENTION_HANDLES.has(handle)) {
    throw new ApiError(400, 'That handle is reserved');
  }
  return handle;
}

export function normalizeMentionGroupName(value: unknown): string {
  if (typeof value !== 'string') throw new ApiError(400, 'Group name is required');
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < MENTION_GROUP_NAME_MIN || name.length > MENTION_GROUP_NAME_MAX) {
    throw new ApiError(400, 'Group name must be 2–80 characters');
  }
  return name;
}

export function mentionGroupAliases(group: { name?: string | null; handle?: string | null }): string[] {
  const aliases = new Set<string>();
  const name = String(group.name || '').trim().replace(/\s+/g, ' ');
  const handle = String(group.handle || '').trim().toLowerCase();
  if (name) aliases.add(name);
  if (handle) {
    aliases.add(handle);
    aliases.add(handle.replace(/-/g, ' '));
  }
  if (name) {
    aliases.add(name.replace(/['’]/g, ''));
    aliases.add(slugifyMentionHandle(name).replace(/-/g, ' '));
  }
  return [...aliases].filter((alias) => alias.trim().length >= 2);
}

export function mentionBoundaryRegex(alias: string): RegExp | null {
  const normalized = alias.trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  return new RegExp(
    `(^|[^\\p{L}\\p{N}_@])@\\s*${escapeRegex(normalized).replace(/\\ /g, '\\s+')}(?=$|[^\\p{L}\\p{N}_-])`,
    'iu',
  );
}

export function extractGroupMentionIds(content: string): string[] {
  const ids = new Set<string>();
  const re = new RegExp(GROUP_MENTION_TOKEN_REGEX.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(content || '')) !== null) {
    ids.add(match[2].toLowerCase());
  }
  return [...ids];
}

export function stripGroupMentionTokens(content: string): string {
  return (content || '').replace(
    new RegExp(GROUP_MENTION_TOKEN_REGEX.source, 'g'),
    (_full, name: string) => `@${name}`,
  );
}

function normalizeMentionText(value: string): string {
  return stripGroupMentionTokens(value || '')
    .normalize('NFKC')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ');
}

function stripApostrophes(value: string): string {
  return value.replace(/['’]/g, '');
}

export function matchMentionedGroups(text: string, groups: MentionGroupRecord[]): MentionGroupRecord[] {
  if (!groups.length) return [];
  const tokenIds = new Set(extractGroupMentionIds(text));
  const mentionText = stripApostrophes(normalizeMentionText(text));
  const matched = new Map<string, MentionGroupRecord>();
  const hits: Array<{ id: string; start: number; end: number }> = [];

  for (const group of groups) {
    const id = String(group._id);
    if (tokenIds.has(id.toLowerCase())) matched.set(id, group);
    for (const alias of mentionGroupAliases(group)) {
      const rx = mentionBoundaryRegex(stripApostrophes(alias));
      if (!rx) continue;
      const global = new RegExp(rx.source, 'giu');
      let found: RegExpExecArray | null;
      while ((found = global.exec(mentionText)) !== null) {
        const start = found.index + found[1].length;
        hits.push({ id, start, end: start + found[0].length - found[1].length });
      }
    }
  }

  hits.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const kept: Array<{ start: number; end: number }> = [];
  for (const hit of hits) {
    if (kept.some((range) => hit.start < range.end && hit.end > range.start)) continue;
    kept.push({ start: hit.start, end: hit.end });
    const group = groups.find((item) => String(item._id) === hit.id);
    if (group) matched.set(hit.id, group);
  }
  return [...matched.values()];
}

export function expandMentionedGroupMemberIds(
  text: string,
  groups: MentionGroupRecord[],
  conversationMemberIds?: Iterable<string>,
): Set<string> {
  const allowed = conversationMemberIds
    ? new Set([...conversationMemberIds].map(String))
    : null;
  const ids = new Set<string>();
  for (const group of matchMentionedGroups(text, groups)) {
    for (const member of group.members || []) {
      const memberId = String(member);
      if (!allowed || allowed.has(memberId)) ids.add(memberId);
    }
  }
  return ids;
}

const READ_ONLY_CHANNEL_NAMES = /^(DayPulse Reports|Shift Alerts)$/i;

export function conversationAllowsGroupMentionAccess(conversation: {
  type?: string | null;
  name?: string | null;
  metadata?: { type?: string | null } | null;
} | null | undefined): boolean {
  if (!conversation) return false;
  const metadataType = conversation.metadata?.type;
  if (metadataType === 'customer_concern' || metadataType === 'customer_call') return false;
  if (READ_ONLY_CHANNEL_NAMES.test(String(conversation.name || ''))) return false;
  return conversation.type === 'group' || conversation.type === 'direct';
}

function memberIdOf(member: unknown): string {
  if (!member) return '';
  if (typeof member === 'string') return member;
  if (typeof member === 'object' && member && '_id' in member && (member as any)._id) {
    return String((member as any)._id);
  }
  return String(member);
}

export interface GroupMentionAccessResult {
  addedMemberIds: string[];
  convertedFromDirect: boolean;
  conversation: any | null;
}

/**
 * Give every mentioned group member a way to open and reply.
 * Group/channel chats: add anyone who is not already a member.
 * 1:1 DMs: keep the same conversation id, convert it to a group chat, then add them.
 * A later DM between the original two people creates a new direct conversation.
 */
export async function grantGroupMentionAccess(params: {
  text: string;
  conversation: any;
  senderId: unknown;
  organizationId: unknown;
}): Promise<GroupMentionAccessResult> {
  const empty: GroupMentionAccessResult = { addedMemberIds: [], convertedFromDirect: false, conversation: params.conversation || null };
  const conversationId = params.conversation?._id;
  if (!conversationId || !params.text?.trim()) return empty;
  if (!conversationAllowsGroupMentionAccess(params.conversation)) return empty;

  const groups = await loadActiveMentionGroups(params.organizationId);
  const mentionedIds = [...expandMentionedGroupMemberIds(params.text, groups)];
  if (!mentionedIds.length) return empty;

  const senderId = String(params.senderId || '');
  const organizationId = String(params.organizationId || '');
  if (!mongoose.isValidObjectId(organizationId)) return empty;

  const activeMembers = await CrmUser.find({
    _id: { $in: mentionedIds },
    organizationId,
    isActive: true,
    isBot: { $ne: true },
  }).select('_id').lean();
  const eligible = new Set(activeMembers.map((user: any) => String(user._id)));

  const conversation = await SupraSpaceConversation.findById(conversationId);
  if (!conversation || !conversationAllowsGroupMentionAccess(conversation)) return empty;

  const currentIds = new Set((conversation.members || []).map(memberIdOf).filter(Boolean));
  const leftIds = new Set((conversation.leftBy || []).map(memberIdOf).filter(Boolean));
  const toAdd = [...eligible].filter((memberId) => memberId !== senderId && (!currentIds.has(memberId) || leftIds.has(memberId)));
  if (!toAdd.length) return { addedMemberIds: [], convertedFromDirect: false, conversation };

  const convertedFromDirect = conversation.type === 'direct';
  if (convertedFromDirect) {
    const originalIds = [...currentIds];
    const names = await CrmUser.find({ _id: { $in: originalIds } }).select('fullName').lean();
    const label = originalIds
      .map((id) => names.find((user: any) => String(user._id) === id)?.fullName || '')
      .filter(Boolean)
      .join(', ')
      .slice(0, 80);
    conversation.type = 'group';
    conversation.name = conversation.name || label || 'Group chat';
    conversation.admins = originalIds.map((id) => new mongoose.Types.ObjectId(id)) as any;
  }

  for (const memberId of toAdd) {
    if (!currentIds.has(memberId)) conversation.members.push(new mongoose.Types.ObjectId(memberId) as any);
  }
  conversation.archivedBy = (conversation.archivedBy || []).filter((member: any) => !toAdd.includes(memberIdOf(member))) as any;
  conversation.leftBy = (conversation.leftBy || []).filter((member: any) => !toAdd.includes(memberIdOf(member))) as any;
  const leftAt = { ...((conversation.leftAt as any) || {}) };
  toAdd.forEach((memberId) => delete leftAt[memberId]);
  conversation.leftAt = leftAt;
  conversation.markModified?.('leftAt');
  await conversation.save();

  const addedNames = await CrmUser.find({ _id: { $in: toAdd } }).select('fullName').lean();
  const nameById = new Map(addedNames.map((user: any) => [String(user._id), user.fullName || 'Someone']));
  const sender = senderId && mongoose.isValidObjectId(senderId)
    ? await CrmUser.findById(senderId).select('fullName').lean()
    : null;
  const senderName = (sender as any)?.fullName || 'Someone';
  const addedLabel = toAdd.map((id) => nameById.get(id) || 'Someone').join(', ');
  const activity = await SupraSpaceMessage.create({
    conversationId: conversation._id,
    sender: senderId || conversation.createdBy,
    content: convertedFromDirect
      ? `${senderName} added ${addedLabel} after a group mention. This chat is now a group.`
      : `${senderName} added ${addedLabel} after a group mention.`,
    type: 'system',
    readBy: senderId ? [senderId] : [],
  });
  conversation.lastMessage = activity._id as any;
  conversation.lastMessageAt = activity.createdAt;
  await conversation.save();

  if (params.conversation && typeof params.conversation === 'object') {
    params.conversation.type = conversation.type;
    params.conversation.name = conversation.name;
    params.conversation.members = conversation.members;
    params.conversation.admins = conversation.admins;
    params.conversation.archivedBy = conversation.archivedBy;
    params.conversation.leftBy = conversation.leftBy;
    params.conversation.leftAt = conversation.leftAt;
    params.conversation.lastMessage = conversation.lastMessage;
    params.conversation.lastMessageAt = conversation.lastMessageAt;
  }

  return { addedMemberIds: toAdd, convertedFromDirect, conversation };
}

export function mentionGroupContentQueries(groups: Array<{ name?: string | null; handle?: string | null; _id?: unknown }>): Array<{ content: RegExp }> {
  const queries: Array<{ content: RegExp }> = [];
  for (const group of groups) {
    const id = group._id ? String(group._id) : '';
    if (/^[a-fA-F0-9]{24}$/.test(id)) {
      queries.push({ content: new RegExp(`\\(group:${id}\\)`, 'i') });
    }
    for (const alias of mentionGroupAliases(group)) {
      const rx = mentionBoundaryRegex(alias);
      if (rx) queries.push({ content: rx });
    }
  }
  return queries;
}

function orgObjectId(organizationId: unknown): mongoose.Types.ObjectId {
  const value = String(organizationId || '');
  if (!mongoose.isValidObjectId(value)) throw new ApiError(403, 'Your account is not linked to an organization');
  return new mongoose.Types.ObjectId(value);
}

export async function loadActiveMentionGroups(organizationId: unknown): Promise<MentionGroupRecord[]> {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) return [];
  return SupraSpaceMentionGroup.find({
    organizationId: orgObjectId(organizationId),
    isActive: true,
  })
    .select('_id organizationId name handle members locationId createdBy updatedBy createdAt updatedAt')
    .lean() as Promise<MentionGroupRecord[]>;
}

export async function loadMentionGroupsForMember(organizationId: unknown, userId: unknown): Promise<MentionGroupRecord[]> {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) return [];
  if (!userId || !mongoose.isValidObjectId(String(userId))) return [];
  return SupraSpaceMentionGroup.find({
    organizationId: orgObjectId(organizationId),
    isActive: true,
    members: userId,
  })
    .select('_id name handle members')
    .lean() as Promise<MentionGroupRecord[]>;
}

export async function resolveGroupMentionedMemberIds(params: {
  text: string;
  organizationId: unknown;
  conversationMemberIds?: Iterable<string>;
}): Promise<Set<string>> {
  const groups = await loadActiveMentionGroups(params.organizationId);
  return expandMentionedGroupMemberIds(params.text, groups, params.conversationMemberIds);
}

async function validateMemberIds(memberIds: unknown, organizationId: mongoose.Types.ObjectId): Promise<mongoose.Types.ObjectId[]> {
  if (!Array.isArray(memberIds) || memberIds.length < 1) {
    throw new ApiError(400, 'At least one group member is required');
  }
  if (memberIds.length > MENTION_GROUP_MEMBER_MAX) {
    throw new ApiError(400, `A group can have at most ${MENTION_GROUP_MEMBER_MAX} members`);
  }
  if (memberIds.some((id) => typeof id !== 'string' || !mongoose.isValidObjectId(id))) {
    throw new ApiError(400, 'Invalid group members');
  }
  const unique = [...new Set(memberIds as string[])];
  const users = await CrmUser.find({
    _id: { $in: unique },
    organizationId,
    isActive: true,
    isBot: { $ne: true },
  }).select('_id').lean();
  if (users.length !== unique.length) {
    throw new ApiError(403, 'Members must be active people in your organization');
  }
  return unique.map((id) => new mongoose.Types.ObjectId(id));
}

async function validateLocationId(locationId: unknown, organizationId: mongoose.Types.ObjectId): Promise<mongoose.Types.ObjectId | null> {
  if (locationId === undefined || locationId === null || locationId === '') return null;
  if (typeof locationId !== 'string' || !mongoose.isValidObjectId(locationId)) {
    throw new ApiError(400, 'Invalid location');
  }
  const location = await CrmLocation.findOne({
    _id: locationId,
    organizationId: String(organizationId),
    status: 'active',
  }).select('_id').lean();
  if (!location) throw new ApiError(400, 'Location must belong to your organization');
  return new mongoose.Types.ObjectId(locationId);
}

async function assertHandleAvailable(organizationId: mongoose.Types.ObjectId, handle: string, excludeId?: string) {
  const existing = await SupraSpaceMentionGroup.findOne({
    organizationId,
    handle,
    isActive: true,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  }).select('_id').lean();
  if (existing) throw new ApiError(409, 'A group with that handle already exists');
}

export async function serializeMentionGroup(group: any) {
  const memberIds = (group.members || []).map((id: any) => String(id._id || id));
  const members = memberIds.length
    ? await CrmUser.find({ _id: { $in: memberIds } }).select('fullName username avatar role').lean()
    : [];
  const byId = new Map(members.map((user: any) => [String(user._id), user]));
  const id = String(group._id);
  return {
    id,
    organizationId: String(group.organizationId),
    name: group.name,
    handle: group.handle,
    mentionText: `@${group.name}`,
    token: `@[${group.name}](group:${id})`,
    memberIds,
    members: memberIds.map((memberId: string) => {
      const user = byId.get(memberId);
      return {
        id: memberId,
        fullName: user?.fullName || '',
        username: user?.username || '',
        avatar: user?.avatar || null,
        role: user?.role || null,
      };
    }),
    memberCount: memberIds.length,
    locationId: group.locationId ? String(group.locationId) : null,
    createdBy: group.createdBy ? String(group.createdBy) : null,
    updatedBy: group.updatedBy ? String(group.updatedBy) : null,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

export async function listMentionGroups(organizationId: unknown, query?: string) {
  const orgId = orgObjectId(organizationId);
  const filter: any = { organizationId: orgId, isActive: true };
  const q = typeof query === 'string' ? query.trim() : '';
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ name: rx }, { handle: rx }];
  }
  const groups = await SupraSpaceMentionGroup.find(filter).sort({ name: 1 }).lean();
  return Promise.all(groups.map((group) => serializeMentionGroup(group)));
}

export async function getMentionGroup(organizationId: unknown, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid group id');
  const group = await SupraSpaceMentionGroup.findOne({
    _id: id,
    organizationId: orgObjectId(organizationId),
    isActive: true,
  }).lean();
  if (!group) throw new ApiError(404, 'Group not found');
  return serializeMentionGroup(group);
}

export async function createMentionGroup(params: {
  organizationId: unknown;
  actorId: unknown;
  body: any;
}) {
  const organizationId = orgObjectId(params.organizationId);
  const name = normalizeMentionGroupName(params.body?.name);
  const handle = normalizeMentionHandle(params.body?.handle, name);
  const members = await validateMemberIds(params.body?.memberIds, organizationId);
  const locationId = await validateLocationId(params.body?.locationId, organizationId);
  await assertHandleAvailable(organizationId, handle);
  const actorId = new mongoose.Types.ObjectId(String(params.actorId));
  const group = await SupraSpaceMentionGroup.create({
    organizationId,
    name,
    handle,
    members,
    locationId,
    createdBy: actorId,
    updatedBy: actorId,
    isActive: true,
  });
  return serializeMentionGroup(group.toObject());
}

export async function updateMentionGroup(params: {
  organizationId: unknown;
  actorId: unknown;
  id: string;
  body: any;
}) {
  if (!mongoose.isValidObjectId(params.id)) throw new ApiError(400, 'Invalid group id');
  const organizationId = orgObjectId(params.organizationId);
  const group = await SupraSpaceMentionGroup.findOne({
    _id: params.id,
    organizationId,
    isActive: true,
  });
  if (!group) throw new ApiError(404, 'Group not found');

  if (params.body?.name !== undefined) group.name = normalizeMentionGroupName(params.body.name);
  if (params.body?.handle !== undefined || params.body?.name !== undefined) {
    const nextHandle = params.body?.handle !== undefined
      ? normalizeMentionHandle(params.body.handle, group.name)
      : group.handle;
    if (nextHandle !== group.handle) await assertHandleAvailable(organizationId, nextHandle, params.id);
    group.handle = nextHandle;
  }
  if (params.body?.memberIds !== undefined) {
    group.members = await validateMemberIds(params.body.memberIds, organizationId);
  }
  if (params.body?.locationId !== undefined) {
    group.locationId = await validateLocationId(params.body.locationId, organizationId);
  }
  group.updatedBy = new mongoose.Types.ObjectId(String(params.actorId));
  await group.save();
  return serializeMentionGroup(group.toObject());
}

export async function deleteMentionGroup(organizationId: unknown, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid group id');
  const group = await SupraSpaceMentionGroup.findOne({
    _id: id,
    organizationId: orgObjectId(organizationId),
    isActive: true,
  });
  if (!group) throw new ApiError(404, 'Group not found');
  group.isActive = false;
  group.deletedAt = new Date();
  await group.save();
  return { id: String(group._id) };
}

function matchesQuery(value: string, query: string): boolean {
  if (!query) return true;
  return value.toLowerCase().includes(query.toLowerCase());
}

export async function searchMentionTargets(params: {
  organizationId: unknown;
  actorId: unknown;
  query?: string;
  conversationId?: string;
  limit?: number;
}) {
  const organizationId = orgObjectId(params.organizationId);
  const actorId = String(params.actorId);
  const query = typeof params.query === 'string' ? params.query.trim() : '';
  const limit = Math.min(Math.max(Number(params.limit) || 20, 1), 50);

  const groups = await listMentionGroups(organizationId, query);
  const groupHits = groups.slice(0, limit).map((group) => ({
    type: 'group' as const,
    id: group.id,
    name: group.name,
    handle: group.handle,
    memberCount: group.memberCount,
    mentionText: group.mentionText,
    token: group.token,
  }));

  let memberFilter: any = {
    organizationId,
    isActive: true,
    isBot: { $ne: true },
    _id: { $ne: actorId },
  };

  if (params.conversationId) {
    if (!mongoose.isValidObjectId(params.conversationId)) throw new ApiError(400, 'Invalid conversation id');
    const conversation = await SupraSpaceConversation.findOne({
      _id: params.conversationId,
      members: actorId,
      isActive: true,
    }).select('members').lean();
    if (!conversation) throw new ApiError(404, 'Conversation not found');
    memberFilter = {
      ...memberFilter,
      _id: { $in: (conversation.members || []).map(String).filter((id) => id !== actorId) },
    };
  }

  const people = await CrmUser.find(memberFilter)
    .select('fullName username avatar role')
    .sort({ fullName: 1 })
    .lean();

  const peopleHits = people
    .filter((user: any) => matchesQuery(`${user.fullName || ''} ${user.username || ''}`, query))
    .slice(0, limit)
    .map((user: any) => ({
      type: 'person' as const,
      id: String(user._id),
      fullName: user.fullName || '',
      username: user.username || '',
      avatar: user.avatar || null,
      role: user.role || null,
      mentionText: `@${user.fullName || user.username || 'Someone'}`,
      token: `@[${user.fullName || user.username || 'Someone'}](${String(user._id)})`,
    }));

  return { query, groups: groupHits, people: peopleHits };
}
