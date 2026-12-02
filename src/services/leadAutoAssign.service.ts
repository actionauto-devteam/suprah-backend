import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import activityService from './activity.service';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { orgIdVariants, staffTeamQuery } from '../utils/crmStaff';
import { getSocketIO } from '../utils/socketEmitter';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { safeCreateNotification } from '../utils/safeNotification';
import { crmNotificationRecipients } from '../utils/crmNotificationRecipients';
import { leadDisplayName } from './leadMessageNotice.service';
import logger from '../utils/logger';

export type AutoAssignSender = { userId?: unknown; email?: unknown };

export const MAX_LEAD_REPS = 2;

const LEAD_NOTICE_TYPES_BEFORE_REPLIED = ['new_lead', 'lead_new_inquiry', 'lead_inquiry_review', 'lead_assigned', 'lead_status_changed'];

type TeamMember = { id: mongoose.Types.ObjectId; name: string; email: string; role: string; organizationRole: string };

type RepReplyInput = {
  orgId: unknown;
  leadId: unknown;
  sender: AutoAssignSender;
  channel: 'sms' | 'email';
  ipAddress?: string;
  emit?: boolean;
};

const OPEN_LEAD = {
  status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
  'combinedInto.leadId': { $exists: false },
};

async function teamMemberForSender(orgId: string, sender: AutoAssignSender): Promise<TeamMember | null> {
  const id = sender?.userId ? String(sender.userId) : '';
  const fields = 'name email role organizationRole';
  const pick = (user: any): TeamMember | null => (user
    ? {
        id: user._id as mongoose.Types.ObjectId,
        name: String(user.name || user.email || 'Team member'),
        email: String(user.email || '').trim().toLowerCase(),
        role: String(user.role || ''),
        organizationRole: String(user.organizationRole || ''),
      }
    : null);
  if (mongoose.isValidObjectId(id)) {
    const user = await User.findOne({ _id: id, ...staffTeamQuery(orgId) }).select(fields).lean();
    if (user) return pick(user);
  }
  let email = typeof sender?.email === 'string' ? sender.email.trim().toLowerCase() : '';
  if (!email && mongoose.isValidObjectId(id)) {
    const crmUser: any = await CrmUser.findOne({ _id: id, organizationId: { $in: orgIdVariants(orgId) }, isActive: { $ne: false } }).select('email').lean();
    email = crmUser?.email ? String(crmUser.email).trim().toLowerCase() : '';
  }
  if (!email) return null;
  return pick(await User.findOne({ email, ...staffTeamQuery(orgId) }).select(fields).lean());
}

async function isManagerOrAdmin(orgId: string, member: TeamMember): Promise<boolean> {
  if (member.role === 'admin' || member.role === 'super_admin' || member.organizationRole === 'admin' || member.organizationRole === 'manager') return true;
  if (!member.email) return false;
  const crmUser: any = await CrmUser.findOne({
    email: member.email,
    organizationId: { $in: orgIdVariants(orgId) },
    isActive: { $ne: false },
  }).select('role').lean();
  return crmUser?.role === 'admin' || crmUser?.role === 'manager';
}

const customerNameOf = (lead: any) => `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'Customer';
const messageWord = (channel: 'sms' | 'email') => (channel === 'email' ? 'email' : 'text');
const aMessage = (channel: 'sms' | 'email') => (channel === 'email' ? 'an email' : 'a text');

function emitLead(orgId: string, lead: any, emit?: boolean) {
  const io = emit === false ? null : getSocketIO();
  if (io) io.to(crmStaffRoom(orgId)).emit('lead:update', lead);
}

async function claimFor(orgId: string, leadId: string, member: TeamMember, input: RepReplyInput): Promise<any | null> {
  const now = new Date();
  const lead: any = await Lead.findOneAndUpdate(
    { _id: leadId, organizationId: orgId, assignedTo: null, ...OPEN_LEAD },
    {
      $set: { assignedTo: member.id, assignedAt: now, assignmentUnseenBy: null },
      $push: { assignmentHistory: { to: member.id, changedAt: now, changedBy: member.id } },
      $pull: { helperReps: { userId: member.id } },
    },
    { new: true },
  );
  if (!lead) return null;
  await activityService.createActivity({
    userId: String(member.id),
    organizationId: orgId,
    type: 'other',
    title: 'Lead assigned',
    description: `${customerNameOf(lead)} assigned to ${member.name} after they sent the first ${messageWord(input.channel)}`,
    metadata: { leadId: String(lead._id), assignedTo: String(member.id), autoAssigned: true, channel: input.channel },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the automatic assignment'));
  emitLead(orgId, lead, input.emit);
  return lead;
}

async function joinFor(orgId: string, leadId: string, member: TeamMember, input: RepReplyInput): Promise<any | null> {
  if (await isManagerOrAdmin(orgId, member)) return null;
  const lead: any = await Lead.findOneAndUpdate(
    {
      _id: leadId,
      organizationId: orgId,
      assignedTo: { $nin: [null, member.id] },
      'helperReps.userId': { $ne: member.id },
      [`helperReps.${MAX_LEAD_REPS - 2}`]: { $exists: false },
      ...OPEN_LEAD,
    },
    { $push: { helperReps: { userId: member.id, name: member.name, addedAt: new Date() } } },
    { new: true },
  );
  if (!lead) return null;
  await activityService.createActivity({
    userId: String(member.id),
    organizationId: orgId,
    type: 'other',
    title: 'Second rep added',
    description: `${member.name} was added as the second rep on ${customerNameOf(lead)} after they sent ${aMessage(input.channel)}`,
    metadata: { leadId: String(lead._id), helperRep: String(member.id), autoAdded: true, channel: input.channel },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the second rep'));
  emitLead(orgId, lead, input.emit);
  return lead;
}

export function leadRepIds(lead: any): string[] {
  const ids = [lead?.assignedTo, ...((lead?.helperReps || []) as any[]).map((rep) => rep?.userId)]
    .map((id) => (id ? String(id?._id ?? id) : ''))
    .filter((id) => mongoose.isValidObjectId(id));
  return [...new Set(ids)];
}

async function tellOtherReps(orgId: string, lead: any, member: TeamMember, channel: 'sms' | 'email') {
  if (!lead?.helperReps?.length) return;
  const reps = leadRepIds(lead);
  if (!reps.includes(String(member.id))) return;
  const others = reps.filter((id) => id !== String(member.id));
  if (!others.length) return;
  const active = await User.find({ _id: { $in: others }, isActive: { $ne: false } }).select('_id').lean();
  const recipients = await withoutMutedLeadNotices(await crmNotificationRecipients(orgId, (active as any[]).map((user) => String(user._id))));
  if (!recipients.length) return;
  const customer = leadDisplayName(lead);
  await Promise.all(recipients.map((userId) => safeCreateNotification({
    userId,
    organizationId: orgId,
    type: 'lead_rep_replied',
    title: `${member.name} replied to ${customer}`,
    message: `${member.name} sent ${aMessage(channel)} to ${customer}.`,
    metadata: { leadId: String(lead._id), route: `/crm/leads?leadId=${lead._id}`, repliedBy: member.name, channel, pushTag: `lead-rep-replied-${lead._id}` },
    dedupeKey: `lead-rep-replied:${lead._id}`,
    groupWindowMinutes: 30,
  })));
}

async function withoutMutedLeadNotices(ids: string[]): Promise<string[]> {
  const valid = ids.filter((id) => mongoose.isValidObjectId(id));
  if (!valid.length) return [];
  const [crmUsers, users] = await Promise.all([
    CrmUser.find({ _id: { $in: valid } }).select('notificationPreferences.mutedTypes').lean(),
    User.find({ _id: { $in: valid } }).select('notificationPreferences.mutedTypes').lean(),
  ]);
  const mutedAll = new Set([...(crmUsers as any[]), ...(users as any[])]
    .filter((person) => {
      const muted: unknown = person?.notificationPreferences?.mutedTypes;
      return Array.isArray(muted) && LEAD_NOTICE_TYPES_BEFORE_REPLIED.every((type) => muted.includes(type));
    })
    .map((person) => String(person._id)));
  return valid.filter((id) => !mutedAll.has(id));
}

export async function claimUnassignedLeadForSender(input: RepReplyInput): Promise<any | null> {
  const orgId = String(input.orgId || '');
  const leadId = input.leadId ? String(input.leadId) : '';
  if (!mongoose.isValidObjectId(orgId) || !mongoose.isValidObjectId(leadId)) return null;
  const member = await teamMemberForSender(orgId, input.sender);
  if (!member) return null;
  return claimFor(orgId, leadId, member, input);
}

export async function claimUnassignedLeadSafely(input: RepReplyInput): Promise<any | null> {
  try {
    return await claimUnassignedLeadForSender(input);
  } catch (err) {
    logger.warn({ err, leadId: String(input.leadId || '') }, 'Could not assign the lead to the person who sent the message');
    return null;
  }
}

export async function recordRepReply(input: RepReplyInput): Promise<any | null> {
  const orgId = String(input.orgId || '');
  const leadId = input.leadId ? String(input.leadId) : '';
  if (!mongoose.isValidObjectId(orgId) || !mongoose.isValidObjectId(leadId)) return null;
  const member = await teamMemberForSender(orgId, input.sender);
  if (!member) return null;
  const claimed = await claimFor(orgId, leadId, member, input);
  if (claimed) return claimed;
  const joined = await joinFor(orgId, leadId, member, input);
  const lead = joined || await Lead.findOne({ _id: leadId, organizationId: orgId }).select('firstName lastName phone email assignedTo helperReps').lean();
  await tellOtherReps(orgId, lead, member, input.channel)
    .catch((err: unknown) => logger.warn({ err, leadId }, 'Could not tell the other rep about the reply'));
  return joined;
}

export async function recordRepReplySafely(input: RepReplyInput): Promise<any | null> {
  try {
    return await recordRepReply(input);
  } catch (err) {
    logger.warn({ err, leadId: String(input.leadId || '') }, 'Could not update the reps after the message');
    return null;
  }
}

export async function removeHelperRep(input: { orgId: string; leadId: string; userId: string; actorId?: string; ipAddress?: string }): Promise<any | null> {
  const { orgId, leadId, userId } = input;
  if (!mongoose.isValidObjectId(leadId) || !mongoose.isValidObjectId(userId)) return null;
  const lead: any = await Lead.findOneAndUpdate(
    { _id: leadId, organizationId: orgId, 'helperReps.userId': userId },
    { $pull: { helperReps: { userId: new mongoose.Types.ObjectId(userId) } } },
    { new: true },
  );
  if (!lead) return null;
  await activityService.createActivity({
    userId: String(input.actorId || userId),
    organizationId: orgId,
    type: 'other',
    title: 'Second rep removed',
    description: `The second rep was removed from ${customerNameOf(lead)}`,
    metadata: { leadId: String(lead._id), helperRep: userId },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the removed second rep'));
  emitLead(orgId, lead);
  return lead;
}
