import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import activityService from './activity.service';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { orgIdVariants, staffTeamQuery } from '../utils/crmStaff';
import { getSocketIO } from '../utils/socketEmitter';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import logger from '../utils/logger';

export type AutoAssignSender = { userId?: unknown; email?: unknown };

async function teamMemberForSender(orgId: string, sender: AutoAssignSender): Promise<{ id: mongoose.Types.ObjectId; name: string } | null> {
  const id = sender?.userId ? String(sender.userId) : '';
  const pick = (user: any) => (user ? { id: user._id as mongoose.Types.ObjectId, name: String(user.name || user.email || 'Team member') } : null);
  if (mongoose.isValidObjectId(id)) {
    const user = await User.findOne({ _id: id, ...staffTeamQuery(orgId) }).select('name email').lean();
    if (user) return pick(user);
  }
  let email = typeof sender?.email === 'string' ? sender.email.trim().toLowerCase() : '';
  if (!email && mongoose.isValidObjectId(id)) {
    const crmUser: any = await CrmUser.findOne({ _id: id, organizationId: { $in: orgIdVariants(orgId) }, isActive: { $ne: false } }).select('email').lean();
    email = crmUser?.email ? String(crmUser.email).trim().toLowerCase() : '';
  }
  if (!email) return null;
  return pick(await User.findOne({ email, ...staffTeamQuery(orgId) }).select('name email').lean());
}

export async function claimUnassignedLeadForSender(input: {
  orgId: unknown;
  leadId: unknown;
  sender: AutoAssignSender;
  channel: 'sms' | 'email';
  ipAddress?: string;
  emit?: boolean;
}): Promise<any | null> {
  const orgId = String(input.orgId || '');
  const leadId = input.leadId ? String(input.leadId) : '';
  if (!mongoose.isValidObjectId(orgId) || !mongoose.isValidObjectId(leadId)) return null;
  const member = await teamMemberForSender(orgId, input.sender);
  if (!member) return null;
  const now = new Date();
  const lead: any = await Lead.findOneAndUpdate(
    {
      _id: leadId,
      organizationId: orgId,
      assignedTo: null,
      status: { $nin: LIFECYCLE_TERMINAL_STATUSES },
      'combinedInto.leadId': { $exists: false },
    },
    {
      $set: { assignedTo: member.id, assignedAt: now, assignmentUnseenBy: null },
      $push: { assignmentHistory: { to: member.id, changedAt: now, changedBy: member.id } },
    },
    { new: true },
  );
  if (!lead) return null;
  const customerName = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'Customer';
  await activityService.createActivity({
    userId: String(member.id),
    organizationId: orgId,
    type: 'other',
    title: 'Lead assigned',
    description: `${customerName} assigned to ${member.name} after they sent the first ${input.channel === 'email' ? 'email' : 'text'}`,
    metadata: { leadId: String(lead._id), assignedTo: String(member.id), autoAssigned: true, channel: input.channel },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the automatic assignment'));
  const io = input.emit === false ? null : getSocketIO();
  if (io) io.to(crmStaffRoom(orgId)).emit('lead:update', lead);
  return lead;
}

export async function claimUnassignedLeadSafely(input: Parameters<typeof claimUnassignedLeadForSender>[0]): Promise<any | null> {
  try {
    return await claimUnassignedLeadForSender(input);
  } catch (err) {
    logger.warn({ err, leadId: String(input.leadId || '') }, 'Could not assign the lead to the person who sent the message');
    return null;
  }
}
