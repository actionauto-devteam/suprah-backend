import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import activityService from './activity.service';
import { LEAD_STATUS_CATEGORIES, LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { orgIdVariants, staffTeamQuery } from '../utils/crmStaff';
import { isAssistantEmail } from '../utils/assistantAccounts';
import { getSocketIO } from '../utils/socketEmitter';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { repSlotForUser } from '../utils/leadRepSlot';
import { saveEmptySoldCreditIfSoldBefore } from './leadSoldCredit.service';
import logger from '../utils/logger';

export type AutoAssignSender = { userId?: unknown; email?: unknown };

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
  status: { $nin: [...LIFECYCLE_TERMINAL_STATUSES, ...LEAD_STATUS_CATEGORIES.Sold] },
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

const customerNameOf = (lead: any) => `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'Customer';
const messageWord = (channel: 'sms' | 'email') => (channel === 'email' ? 'email' : 'text');

function emitLead(orgId: string, lead: any, emit?: boolean) {
  const io = emit === false ? null : getSocketIO();
  if (io) io.to(crmStaffRoom(orgId)).emit('lead:update', lead);
}

async function claimSalesSpot(orgId: string, leadId: string, member: TeamMember, input: RepReplyInput, now: Date): Promise<any | null> {
  const lead: any = await Lead.findOneAndUpdate(
    { _id: leadId, organizationId: orgId, assignedTo: null, onlineRep: { $ne: member.id }, ...OPEN_LEAD },
    {
      $set: { assignedTo: member.id, assignedAt: now, assignmentUnseenBy: null },
      $push: { assignmentHistory: { to: member.id, changedAt: now, changedBy: member.id } },
    },
    { new: true },
  );
  if (!lead) return null;
  await saveEmptySoldCreditIfSoldBefore(orgId, lead, now)
    .catch((err: unknown) => logger.warn({ err, leadId }, 'Could not save the sale credit after the automatic assignment'));
  await activityService.createActivity({
    userId: String(member.id),
    organizationId: orgId,
    type: 'other',
    title: 'Lead assigned',
    description: `${customerNameOf(lead)} assigned to ${member.name} after they sent the first ${messageWord(input.channel)}`,
    metadata: { leadId: String(lead._id), assignedTo: String(member.id), autoAssigned: true, channel: input.channel },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the automatic assignment'));
  return lead;
}

async function claimOnlineSpot(orgId: string, leadId: string, member: TeamMember, input: RepReplyInput, now: Date): Promise<any | null> {
  const lead: any = await Lead.findOneAndUpdate(
    { _id: leadId, organizationId: orgId, onlineRep: null, assignedTo: { $ne: member.id }, 'splitRep.userId': { $ne: member.id }, ...OPEN_LEAD },
    {
      $set: { onlineRep: member.id },
      $push: { onlineRepHistory: { to: member.id, changedAt: now, changedBy: member.id, via: 'first_text' } },
    },
    { new: true },
  );
  if (!lead) return null;
  await activityService.createActivity({
    userId: String(member.id),
    organizationId: orgId,
    type: 'other',
    title: 'Online rep added',
    description: `${customerNameOf(lead)}: ${member.name} added as online rep after they sent the first ${messageWord(input.channel)}`,
    metadata: { leadId: String(lead._id), onlineRep: String(member.id), autoAssigned: true, channel: input.channel },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the automatic online rep'));
  return lead;
}

async function claimFor(orgId: string, leadId: string, member: TeamMember, input: RepReplyInput): Promise<any | null> {
  const now = new Date();
  const slot = await repSlotForUser(orgId, member.id);
  const lead = slot === 'online'
    ? await claimOnlineSpot(orgId, leadId, member, input, now)
    : await claimSalesSpot(orgId, leadId, member, input, now);
  if (!lead) return null;
  emitLead(orgId, lead, input.emit);
  return lead;
}

export async function claimUnassignedLeadForSender(input: RepReplyInput): Promise<any | null> {
  const orgId = String(input.orgId || '');
  const leadId = input.leadId ? String(input.leadId) : '';
  if (!mongoose.isValidObjectId(orgId) || !mongoose.isValidObjectId(leadId)) return null;
  const member = await teamMemberForSender(orgId, input.sender);
  if (!member || (await isAssistantEmail(orgId, member.email))) return null;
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
