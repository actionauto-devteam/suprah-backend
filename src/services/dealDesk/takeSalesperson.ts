/**
 * Salesperson claim for an unassigned Deal Desk deal.
 * Finance Manager claiming stays on POST /deals/:id/claim.
 */
import mongoose, { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Lead from '../../models/lead.model';
import { ApiError } from '../../utils/ApiError';
import { orgIdVariants, resolveCrmStaff } from '../../utils/crmStaff';
import { Actor, salespersonIdOf, unassignedSalespersonQuery } from './access';
import { logEvent, postSystemMessage } from './queue';
import { emitDealChanged } from './realtime';
import { financeManagerIfEmpty } from './signedFm';

const CLOSED_STAGES = ['funded', 'cancelled'];

export const TAKE_SALESPERSON_CLAIMED_MESSAGE = 'This deal has already been claimed by another salesperson';

async function syncUnassignedLead(actor: Actor, deal: any): Promise<void> {
  const leadId = deal?.customer?.leadId;
  if (!leadId || !mongoose.isValidObjectId(String(leadId))) return;
  const staff = await resolveCrmStaff(actor.orgId, {
    _id: actor.id,
    email: actor.email,
    role: actor.role,
    fullName: actor.name,
  }).catch(() => null);
  const assignee = staff?.userId && mongoose.isValidObjectId(staff.userId) ? staff.userId : actor.id;
  if (!mongoose.isValidObjectId(assignee)) return;
  await Lead.updateOne(
    {
      _id: leadId,
      organizationId: { $in: orgIdVariants(actor.orgId) },
      $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }],
    },
    { $set: { assignedTo: new Types.ObjectId(assignee), assignedAt: new Date() } },
  );
}

export async function takeDealSalesperson(actor: Actor, dealId: string) {
  if (!mongoose.isValidObjectId(dealId)) throw new ApiError(404, 'Deal not found');
  const organizationId = new Types.ObjectId(actor.orgId);
  const existing: any = await DealDeskDeal.findOne({ _id: dealId, organizationId });
  if (!existing) throw new ApiError(404, 'Deal not found');
  if (CLOSED_STAGES.includes(existing.stage)) throw new ApiError(400, 'This deal is closed.');

  const currentId = salespersonIdOf(existing);
  if (currentId === actor.id) return existing;
  if (currentId) throw new ApiError(409, TAKE_SALESPERSON_CLAIMED_MESSAGE);

  const person = { id: new Types.ObjectId(actor.id), name: actor.name };
  const autoFm = financeManagerIfEmpty(existing, actor);
  const updated = await DealDeskDeal.findOneAndUpdate(
    {
      _id: existing._id,
      organizationId,
      $or: unassignedSalespersonQuery(),
    },
    { $set: { salesperson: person, lastActivityAt: new Date(), ...(autoFm ? { financeManager: autoFm } : {}) } },
    { new: true },
  );

  if (!updated) {
    const raced: any = await DealDeskDeal.findOne({ _id: dealId, organizationId });
    if (!raced) throw new ApiError(404, 'Deal not found');
    if (salespersonIdOf(raced) === actor.id) return raced;
    throw new ApiError(409, TAKE_SALESPERSON_CLAIMED_MESSAGE);
  }

  await syncUnassignedLead(actor, updated);
  await logEvent(updated, actor, 'reassigned_salesperson', { to: actor.id, toName: actor.name, claimed: true });
  if (autoFm) {
    await logEvent(updated, actor, 'finance_manager_auto_assigned', { fmId: actor.id, fmName: actor.name, reason: 'claimed_salesperson' });
    await postSystemMessage(updated, `${actor.name} was assigned as Finance Manager when the deal was claimed.`);
  }
  emitDealChanged(updated, 'reassigned');
  return updated;
}
