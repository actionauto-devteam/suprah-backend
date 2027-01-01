import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import activityService from './activity.service';
import { LEAD_STATUS_CATEGORIES, isNonCustomerLeadStatus } from '../constants/leadStatus';
import { orgIdVariants, requireTeamMember, staffName } from '../utils/crmStaff';
import { crmNotificationRecipients } from '../utils/crmNotificationRecipients';
import { safeCreateNotification } from '../utils/safeNotification';
import { leadDisplayName } from './leadMessageNotice.service';
import { getSocketIO } from '../utils/socketEmitter';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { ensureSoldCreditSaved, setSoldCreditPartner } from './leadSoldCredit.service';

export type SplitActor = { userId: string | null; actorId: string; name: string; canManage: boolean };

type SplitEntry = {
  from: mongoose.Types.ObjectId | null;
  fromName?: string;
  to: mongoose.Types.ObjectId | null;
  toName?: string;
  changedAt: Date;
  changedBy?: mongoose.Types.ObjectId;
  changedByName?: string;
  reason?: 'reassigned' | 'unassigned';
};

const LEAD_FIELDS = 'firstName lastName phone email status assignedTo combinedInto splitRep onlineRep';

export const SOLD_STATUSES: string[] = LEAD_STATUS_CATEGORIES.Sold;

export const isSoldStatus = (status: unknown): boolean => SOLD_STATUSES.includes(String(status || ''));

const idOf = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

const objectIdOrUndefined = (id: string | null | undefined) => (id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined);

async function nameOfUser(id: string): Promise<string> {
  if (!id) return '';
  const user: any = await User.findById(id).select('name email').lean();
  return user ? staffName(user) : '';
}

export function splitEntryForOwnerChange(
  lead: any,
  newOwnerId: string | null,
  actor: { userId?: string | null; name?: string },
  now = new Date(),
): SplitEntry | null {
  const partnerId = idOf(lead?.splitRep?.userId);
  if (!partnerId) return null;
  if (newOwnerId && newOwnerId !== partnerId) return null;
  return {
    from: new mongoose.Types.ObjectId(partnerId),
    fromName: lead.splitRep?.name || undefined,
    to: null,
    changedAt: now,
    changedBy: objectIdOrUndefined(actor.userId),
    changedByName: actor.name || undefined,
    reason: newOwnerId ? 'reassigned' : 'unassigned',
  };
}

export async function clearSplitAfterOwnerChange(
  orgId: string,
  leadId: unknown,
  newOwnerId: string | null,
  actor: { userId?: string | null; name?: string },
  now = new Date(),
): Promise<SplitEntry | null> {
  const ownerId = idOf(newOwnerId);
  const before: any = await Lead.findOneAndUpdate(
    ownerId
      ? { _id: leadId, organizationId: { $in: orgIdVariants(orgId) }, assignedTo: ownerId, 'splitRep.userId': ownerId }
      : { _id: leadId, organizationId: { $in: orgIdVariants(orgId) }, assignedTo: null, 'splitRep.userId': { $exists: true } },
    { $unset: { splitRep: '' } },
    { new: false, projection: { splitRep: 1 } },
  ).lean();
  const entry = before ? splitEntryForOwnerChange(before, ownerId || null, actor, now) : null;
  if (entry) await Lead.updateOne({ _id: leadId }, { $push: { splitHistory: entry } });
  return entry;
}

async function notify(orgId: string, userId: string, lead: any, title: string, message: string) {
  const [recipient] = await crmNotificationRecipients(orgId, [userId]).catch(() => [userId]);
  await safeCreateNotification({
    userId: recipient || userId,
    organizationId: orgId,
    type: 'lead_split_deal',
    title,
    message,
    metadata: { leadId: String(lead._id), route: `/crm/leads?leadId=${lead._id}`, pushTag: `lead-split-${lead._id}` },
  });
}

async function tellPeople(orgId: string, lead: any, actor: SplitActor, ownerId: string, previous: { id: string; name: string }, next: { id: string; name: string } | null) {
  const customer = leadDisplayName(lead);
  const ownerName = (await nameOfUser(ownerId)) || 'the main rep';
  const by = actor.name || 'A manager';
  const sends: Array<Promise<void>> = [];
  const skip = (id: string) => !id || id === actor.userId;
  if (next && !skip(next.id)) {
    sends.push(notify(orgId, next.id, lead, 'Split deal with you', `${by} split ${customer} with you. You and ${ownerName} each get half a sale.`));
  }
  if (previous.id && previous.id !== next?.id && !skip(previous.id)) {
    sends.push(next
      ? notify(orgId, previous.id, lead, 'Split deal changed', `${by} split ${customer} with ${next.name} instead of you.`)
      : notify(orgId, previous.id, lead, 'Split deal removed', `${by} removed the split on ${customer}. ${ownerName} gets the full sale.`));
  }
  if (ownerId && !skip(ownerId)) {
    sends.push(next
      ? notify(orgId, ownerId, lead, `Split deal on ${customer}`, `${by} split ${customer} between you and ${next.name}. You each get half a sale.`)
      : notify(orgId, ownerId, lead, 'Split deal removed', `${by} removed the split on ${customer}. You get the full sale.`));
  }
  await Promise.all(sends);
}

export async function setLeadSplit(input: { orgId: string; leadId: string; partnerId: unknown; actor: SplitActor; ipAddress?: string }) {
  const { orgId, leadId, actor } = input;
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const lead: any = await Lead.findOne({ _id: leadId, organizationId: orgId }).select(`${LEAD_FIELDS} soldCredit`).lean();
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.combinedInto?.leadId) throw new ApiError(409, 'This card was combined into another lead. Split the main lead instead.');
  if (isNonCustomerLeadStatus(lead.status)) throw new ApiError(400, "A lead marked Not a Lead or Test Lead can't be split.");
  const ownerId = idOf(lead.assignedTo);
  const isOwner = Boolean(actor.userId) && actor.userId === ownerId;
  if (!actor.canManage && !isOwner) throw new ApiError(403, "Only the lead's main rep, a manager or an admin can split this deal.");
  if (!actor.canManage && isSoldStatus(lead.status)) throw new ApiError(403, 'This lead is sold, so only a manager or an admin can change the split.');
  const sellerId = isSoldStatus(lead.status) ? idOf(lead.soldCredit?.sellerId) : '';

  const currentId = idOf(lead.splitRep?.userId);
  const removing = input.partnerId === null || input.partnerId === undefined || input.partnerId === '';
  let partner: { id: mongoose.Types.ObjectId; name: string } | null = null;
  if (removing) {
    if (!currentId) return { lead, changed: false };
  } else {
    if (!ownerId) throw new ApiError(400, 'Assign the lead to its main rep first, then split it.');
    partner = await requireTeamMember(orgId, input.partnerId);
    if (!partner) throw new ApiError(400, 'Pick a team member from the list');
    if (String(partner.id) === ownerId) throw new ApiError(400, 'Pick a different rep. The main rep already gets the other half.');
    if (sellerId && String(partner.id) === sellerId) throw new ApiError(400, 'Pick a different rep. The person who sold this lead already gets the other half.');
    if (String(partner.id) === currentId) return { lead, changed: false };
    if (String(partner.id) === idOf(lead.onlineRep)) throw new ApiError(400, 'That person is the online rep on this lead. Pick a different rep.');
  }

  const now = new Date();
  const entry: SplitEntry = {
    from: currentId ? new mongoose.Types.ObjectId(currentId) : null,
    fromName: lead.splitRep?.name || undefined,
    to: partner ? partner.id : null,
    toName: partner?.name,
    changedAt: now,
    changedBy: objectIdOrUndefined(actor.userId),
    changedByName: actor.name || undefined,
  };
  const filter: Record<string, unknown> = {
    _id: lead._id,
    organizationId: orgId,
    'combinedInto.leadId': { $exists: false },
    assignedTo: lead.assignedTo ?? null,
    status: lead.status,
    ...(currentId ? { 'splitRep.userId': lead.splitRep.userId } : { 'splitRep.userId': { $exists: false } }),
    ...(partner ? { onlineRep: { $ne: partner.id } } : {}),
  };
  const update = partner
    ? {
        $set: {
          splitRep: {
            userId: partner.id,
            name: partner.name,
            markedAt: now,
            markedBy: { userId: objectIdOrUndefined(actor.userId), name: actor.name || undefined },
          },
        },
        $push: { splitHistory: entry },
      }
    : { $unset: { splitRep: '' }, $push: { splitHistory: entry } };
  await ensureSoldCreditSaved(orgId, lead._id, now);
  const saved: any = await Lead.findOneAndUpdate(filter, update, { new: true }).select(LEAD_FIELDS).lean();
  if (!saved) throw new ApiError(409, 'This lead just changed. Refresh and try again.');
  if (isSoldStatus(saved.status)) await setSoldCreditPartner(orgId, saved._id, partner ? partner.id : null);

  const customer = leadDisplayName(saved);
  const title = !partner ? 'Split deal removed' : currentId ? 'Split deal changed' : 'Split deal marked';
  const description = !partner
    ? `The split deal on ${customer} was removed`
    : `${customer} was split between the main rep and ${partner.name}`;
  await activityService.createActivity({
    userId: actor.actorId,
    organizationId: orgId,
    type: 'other',
    title,
    description,
    metadata: { leadId: String(saved._id), splitRep: partner ? String(partner.id) : null, previousSplitRep: currentId || null },
    ipAddress: input.ipAddress,
  }).catch((err: unknown) => logger.warn({ err, leadId }, 'Could not record the split deal change'));

  await tellPeople(orgId, saved, actor, sellerId || ownerId, { id: currentId, name: lead.splitRep?.name || '' }, partner ? { id: String(partner.id), name: partner.name } : null)
    .catch((err: unknown) => logger.warn({ err, leadId }, 'Could not send the split deal notices'));

  const io = getSocketIO();
  if (io) io.to(crmStaffRoom(orgId)).emit('lead:update', saved);
  return { lead: saved, changed: true };
}
