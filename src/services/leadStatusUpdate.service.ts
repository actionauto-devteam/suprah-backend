/**
 * Shared lead-status writes for the CRM lead controller and Deal Desk.
 * Internal Suprah records only: no DealersCloud writes and no customer messages.
 */
import Lead from '../models/lead.model';
import activityService from './activity.service';
import { safeCreateNotification } from '../utils/safeNotification';
import { notificationTemplates } from '../utils/notificationTemplates';
import { getSocketIO } from '../utils/socketEmitter';
import { crmStaffRoom } from '../utils/crmStaffRoom';
import { clearLeadAwaitingReply } from '../utils/leadActivity';
import { orgIdVariants } from '../utils/crmStaff';
import logger from '../utils/logger';
import { entersSoldGroup, saveSoldCredit } from './leadSoldCredit.service';
import { isContactRestrictedStatus, isNonCustomerLeadStatus } from '../constants/leadStatus';

export function statusHistoryEntry(from: string, to: string, userId: any, reason?: string) {
  if (from === to) return null;
  return { from, to, changedAt: new Date(), changedBy: userId, reason: reason || undefined };
}

/** Optimistic write: fails without changing anything if the lead's status moved meanwhile. */
export async function writeLeadStatusChange(input: {
  filter: Record<string, unknown>;
  statusSet: Record<string, unknown>;
  historyEntry: Record<string, unknown> | null;
}): Promise<any> {
  const { filter, statusSet, historyEntry } = input;
  return Lead.findOneAndUpdate(
    filter,
    { $set: statusSet, ...(historyEntry ? { $push: { statusHistory: historyEntry } } : {}) },
    { new: true, runValidators: true },
  );
}

export async function notifyLeadStatusChange(input: {
  lead: any;
  status: string;
  userId: any;
  notificationOrgId: any;
}): Promise<void> {
  const { lead, status, userId, notificationOrgId } = input;
  const { title, message } = notificationTemplates.lead_status_changed({
    customerName: `${lead.firstName} ${lead.lastName || ''}`.trim(),
    status,
  });
  await safeCreateNotification({
    userId: userId.toString(),
    organizationId: notificationOrgId || 'global',
    type: 'lead_status_changed',
    title,
    message,
    metadata: {
      leadId: lead._id.toString(),
      customerName: `${lead.firstName} ${lead.lastName || ''}`.trim(),
      newStatus: status,
    },
  });
}

export async function recordLeadStatusActivity(input: {
  lead: any;
  status: string;
  userId: any;
  orgId: any;
  reason?: any;
  isRemovingDoNotContact?: boolean;
  fromStatus?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const { lead, status, userId, orgId, reason, isRemovingDoNotContact, fromStatus } = input;
  await activityService.createActivity({
    userId: userId.toString(),
    organizationId: orgId || 'global',
    type: 'other',
    title: isRemovingDoNotContact ? 'Do Not Contact Removed' : 'Lead Status Updated',
    description: input.description || `Lead ${lead.firstName} status changed to ${status}`,
    metadata: {
      leadId: lead._id.toString(),
      status,
      reason,
      ...(isRemovingDoNotContact ? { activityKind: 'do_not_contact_removed', fromStatus } : {}),
      ...(input.metadata || {}),
    },
  });
}

export function recordSoldPurchase(orgId: unknown, leadId: unknown, actor: { userId: string; name: string }): void {
  void import('./customerPurchase.service')
    .then(({ recordPurchaseFromSoldLeadSafely }) => recordPurchaseFromSoldLeadSafely(String(orgId), leadId, actor))
    .catch(() => undefined);
}

export type DealDeskLeadSoldResult =
  | 'changed'
  | 'already_sold'
  | 'do_not_contact'
  | 'not_a_lead'
  | 'missing'
  | 'conflict';

/** Mark one lead Sold because its Deal Desk deal was signed. Never sends customer messages. */
export async function markLeadSoldFromDealDesk(input: {
  organizationId: unknown;
  leadId: unknown;
  dealId: unknown;
  actorId?: unknown;
  actorName: string;
  note: string;
}): Promise<DealDeskLeadSoldResult> {
  const orgId = String(input.organizationId);
  const orgFilter = { $in: orgIdVariants(orgId) };
  const current: any = await Lead.findOne({ _id: input.leadId, organizationId: orgFilter })
    .select('_id status combinedInto firstName lastName organizationId')
    .lean();
  if (!current) return 'missing';
  const fromStatus: string = current.status;
  if (fromStatus === 'Sold') return 'already_sold';
  // Only an organization admin may remove Do Not Contact, with a reason.
  if (isContactRestrictedStatus(fromStatus)) return 'do_not_contact';
  if (isNonCustomerLeadStatus(fromStatus)) return 'not_a_lead';
  if (current.combinedInto?.leadId) return 'conflict';

  const actorId = input.actorId ? String(input.actorId) : '';
  const userId = /^[a-f0-9]{24}$/i.test(actorId) ? actorId : undefined;
  const historyEntry = {
    ...statusHistoryEntry(fromStatus, 'Sold', userId, input.note)!,
    // The automation engine ignores entries from Deal Desk, so this automatic
    // change cannot start a customer text, email, or review request.
    dealDeskDealId: String(input.dealId),
  };
  const lead = await writeLeadStatusChange({
    filter: {
      _id: current._id,
      organizationId: orgFilter,
      status: fromStatus ?? null,
      'combinedInto.leadId': { $exists: false },
    },
    statusSet: { status: 'Sold' },
    historyEntry,
  });
  if (!lead) return 'conflict';

  const step = async (name: string, fn: () => Promise<unknown> | unknown) => {
    try {
      await fn();
    } catch (err) {
      logger.error(
        { err: (err as any)?.message || String(err), leadId: String(lead._id), dealId: String(input.dealId), step: name },
        '[deal-desk] Lead was marked Sold, but a follow-up record failed',
      );
    }
  };

  if (entersSoldGroup(fromStatus, 'Sold')) await step('sold_credit', () => saveSoldCredit(orgId, lead._id));
  await step('awaiting_reply', () => clearLeadAwaitingReply(lead._id, orgId, new Date()));
  if (userId) {
    await step('notification', () => notifyLeadStatusChange({ lead, status: 'Sold', userId, notificationOrgId: orgId }));
    await step('activity', () =>
      recordLeadStatusActivity({
        lead,
        status: 'Sold',
        userId,
        orgId,
        reason: input.note,
        description: input.note,
        metadata: { dealDeskDealId: String(input.dealId) },
      }),
    );
  }
  await step('purchase', () =>
    recordSoldPurchase(orgId, lead._id, { userId: userId || 'deal-desk', name: input.actorName || 'Deal Desk' }),
  );
  await step('realtime', () => {
    const io = getSocketIO();
    if (io) io.to(crmStaffRoom(orgId)).emit('lead:update', lead);
  });
  return 'changed';
}
