import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import activityService from './activity.service';
import { requireTeamMember } from '../utils/crmStaff';
import { crmNotificationRecipients } from '../utils/crmNotificationRecipients';
import { safeCreateNotification } from '../utils/safeNotification';
import { leadDisplayName } from './leadMessageNotice.service';
import { emitToUser, getSocketIO } from '../utils/socketEmitter';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { isSoldStatus } from './leadSplit.service';
import { leadPersonIdOf } from '../utils/leadAssignees';

export type OnlineRepActor = { userId: string | null; actorId: string; name: string; canManage: boolean };

const LEAD_FIELDS = 'firstName lastName phone email status assignedTo splitRep onlineRep combinedInto';
const CHANGED_MESSAGE = 'This lead just changed. Refresh and try again.';

const objectIdOrUndefined = (id: string | null | undefined) => (id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined);

export function leadOnlineRepPayload(lead: any) {
  return {
    _id: String(lead._id),
    status: lead.status,
    assignedTo: lead.assignedTo ? String(lead.assignedTo) : null,
    splitRep: lead.splitRep || null,
    onlineRep: lead.onlineRep ? String(lead.onlineRep) : null,
  };
}

async function tellNewOnlineRep(orgId: string, lead: any, personId: string, actor: OnlineRepActor) {
  if (actor.userId && actor.userId === personId) return;
  const customer = leadDisplayName(lead);
  const [recipient] = await crmNotificationRecipients(orgId, [personId]).catch(() => [personId]);
  await safeCreateNotification({
    userId: recipient || personId,
    organizationId: orgId,
    type: 'lead_assigned',
    title: `Online rep on ${customer}`,
    message: `${actor.name || 'A teammate'} made you the online rep on this lead.`,
    metadata: { leadId: String(lead._id), customerName: customer, route: `/crm/leads?leadId=${lead._id}` },
  });
}

export async function setLeadOnlineRep(input: {
  orgId: string;
  leadId: string;
  userId: unknown;
  expectedUserId?: unknown;
  hasExpected: boolean;
  actor: OnlineRepActor;
  ipAddress?: string;
}): Promise<{ lead: any; changed: boolean }> {
  const { orgId, leadId, actor } = input;
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId }).select(LEAD_FIELDS).lean();
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.combinedInto?.leadId) {
    throw new ApiError(409, 'This card was combined into another lead. Change the online rep on the main lead instead.');
  }
  if (!actor.canManage && isSoldStatus(lead.status)) {
    throw new ApiError(403, 'This lead is sold, so only a manager or an admin can change its online rep.');
  }
  const currentId = leadPersonIdOf(lead.onlineRep);
  if (input.hasExpected && String(input.expectedUserId || '') !== currentId) throw new ApiError(409, CHANGED_MESSAGE);

  const removing = input.userId === null || input.userId === undefined || input.userId === '';
  let person: { id: mongoose.Types.ObjectId; name: string } | null = null;
  if (removing) {
    if (!currentId) return { lead, changed: false };
  } else {
    person = await requireTeamMember(orgId, input.userId);
    if (!person) throw new ApiError(400, 'Pick a team member from the list');
    const personId = String(person.id);
    if (personId === currentId) return { lead, changed: false };
    if (personId === leadPersonIdOf(lead.assignedTo) || personId === leadPersonIdOf(lead.splitRep?.userId)) {
      throw new ApiError(400, 'That person is already a sales rep on this lead.');
    }
  }

  const now = new Date();
  const entry = {
    from: currentId ? new mongoose.Types.ObjectId(currentId) : null,
    to: person ? person.id : null,
    changedAt: now,
    changedBy: objectIdOrUndefined(actor.userId),
    changedByName: actor.name || undefined,
    via: 'manual' as const,
  };
  const filter: Record<string, unknown> = {
    _id: lead._id,
    organizationId: orgId,
    'combinedInto.leadId': { $exists: false },
    status: lead.status,
    onlineRep: currentId ? lead.onlineRep : null,
    ...(person ? { assignedTo: { $ne: person.id }, 'splitRep.userId': { $ne: person.id } } : {}),
  };
  const update = person
    ? { $set: { onlineRep: person.id }, $push: { onlineRepHistory: entry } }
    : { $unset: { onlineRep: '' }, $push: { onlineRepHistory: entry } };
  const saved: any = await Lead.findOneAndUpdate(filter, update, { new: true }).lean();
  if (!saved) throw new ApiError(409, CHANGED_MESSAGE);

  const customer = leadDisplayName(saved);
  await activityService.createActivity({
    userId: actor.actorId,
    organizationId: orgId,
    type: 'other',
    title: person ? 'Online rep set' : 'Online rep removed',
    description: person ? `${customer}: online rep is now ${person.name}` : `${customer}: online rep removed`,
    metadata: { leadId: String(saved._id), onlineRep: person ? String(person.id) : null, previousOnlineRep: currentId || null },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the online rep change'));

  if (person) {
    await tellNewOnlineRep(orgId, saved, String(person.id), actor)
      .catch((err: unknown) => logger.warn({ err, leadId }, 'Could not tell the new online rep'));
  }

  const io = getSocketIO();
  if (io) io.to(crmStaffRoom(orgId)).emit('lead:update', saved);
  if (person) emitToUser(String(person.id), 'lead:assigned', { leadId: String(saved._id), leadName: customer, assignedBy: actor.name });
  return { lead: saved, changed: true };
}
