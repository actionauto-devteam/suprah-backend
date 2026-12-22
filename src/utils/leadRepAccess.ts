import mongoose from 'mongoose';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { DealDeskSettings } from '../models/DealDeskSupport.model';
import { orgIdVariants } from './crmStaff';
import { repSlotForUser } from './leadRepSlot';
import { leadPersonIdOf } from './leadAssignees';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import logger from './logger';

export const TAKE_OVER_WAIT_MINUTES = 60;
export const LEAD_INBOX_SCOPE = 'inbox';
export const TAKE_OVER_REFUSED_MESSAGE = 'This lead already has a sales rep. You can take it over once the customer has waited 1 hour with no reply.';

export type LeadViewer = { userId: string | null; canManage: boolean; role?: unknown; actorId?: string | null };

const MANAGER_ROLES = ['admin', 'manager'];

export function takeOverCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - TAKE_OVER_WAIT_MINUTES * 60_000);
}

function customerWaitedCondition(now: Date): Record<string, unknown> {
  return { 'followUp.awaitingReplySince': { $lte: takeOverCutoff(now) }, status: { $nin: LIFECYCLE_TERMINAL_STATUSES } };
}

export function customerWaitedForTakeOver(lead: any, now: Date = new Date()): boolean {
  if (LIFECYCLE_TERMINAL_STATUSES.includes(String(lead?.status ?? ''))) return false;
  const since = lead?.followUp?.awaitingReplySince ? new Date(lead.followUp.awaitingReplySince).getTime() : NaN;
  return Number.isFinite(since) && since <= takeOverCutoff(now).getTime();
}

export async function isPlainSalesRep(orgId: string, viewer: LeadViewer | null): Promise<boolean> {
  if (!viewer || viewer.canManage || MANAGER_ROLES.includes(String(viewer.role ?? ''))) return false;
  return (await repSlotForUser(orgId, viewer.userId || viewer.actorId)) === 'sales';
}

const ACCOUNT_ADMIN_ROLES = ['admin', 'super_admin'];
const ORG_SEES_ALL_ROLES = ['admin', 'manager', 'owner'];
const emailKey = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const idListHas = (list: unknown, ids: string[]) =>
  Array.isArray(list) && list.some((value) => ids.includes(String(value ?? '')));

/** Managers, admins and Deal Desk roles keep the full Lead Inbox. Sales reps stay on the limited list. */
export async function viewerSeesAllLeads(orgId: string, actor: any, userId: string | null, canManage: boolean): Promise<boolean> {
  if (canManage) return true;
  if (MANAGER_ROLES.includes(String(actor?.role ?? ''))) return true;
  if (!actor || !mongoose.isValidObjectId(String(orgId))) return false;
  try {
    const variants = orgIdVariants(String(orgId));
    const actorId = String(actor._id || actor.id || '');
    const email = emailKey(actor.email);
    const ids = [actorId, userId || ''].filter((id) => mongoose.isValidObjectId(id));
    const crm: any = mongoose.isValidObjectId(actorId)
      ? await CrmUser.findOne({ _id: actorId, organizationId: { $in: variants } }).select('role email').lean()
      : email
        ? await CrmUser.findOne({ email, organizationId: { $in: variants } }).select('role email _id').lean()
        : null;
    if (MANAGER_ROLES.includes(String(crm?.role ?? ''))) return true;
    if (crm?._id) ids.push(String(crm._id));

    const userQuery: Record<string, unknown>[] = [];
    if (userId && mongoose.isValidObjectId(userId)) userQuery.push({ _id: userId });
    if (mongoose.isValidObjectId(actorId)) userQuery.push({ _id: actorId });
    const linkedEmail = emailKey(crm?.email) || email;
    if (linkedEmail) userQuery.push({ email: linkedEmail });
    const main: any = userQuery.length
      ? await User.findOne({ organizationId: { $in: variants }, isActive: { $ne: false }, $or: userQuery }).select('role organizationRole').lean()
      : null;
    if (ACCOUNT_ADMIN_ROLES.includes(String(main?.role ?? ''))) return true;
    if (ORG_SEES_ALL_ROLES.includes(String(main?.organizationRole ?? ''))) return true;

    const settings: any = await DealDeskSettings.findOne({ organizationId: { $in: variants } })
      .select('managerIds reviewerIds financeManagerIds')
      .lean();
    const uniqueIds = [...new Set(ids)];
    return idListHas(settings?.managerIds, uniqueIds) || idListHas(settings?.reviewerIds, uniqueIds) || idListHas(settings?.financeManagerIds, uniqueIds);
  } catch (err) {
    logger.warn({ err, orgId }, '[LeadInbox] Full-inbox role lookup failed; keeping the current viewer role');
    return false;
  }
}

function viewerPersonIds(userId: string | null, crmUserId?: string | null): string[] {
  return [...new Set([leadPersonIdOf(userId), leadPersonIdOf(crmUserId)].filter(Boolean))];
}

function personIdMatch(ids: string[]): mongoose.Types.ObjectId | { $in: mongoose.Types.ObjectId[] } {
  const objectIds = ids.map((id) => new mongoose.Types.ObjectId(id));
  return objectIds.length === 1 ? objectIds[0] : { $in: objectIds };
}

export function plainSalesRepLeadCondition(userId: string | null, now: Date = new Date(), crmUserId?: string | null): Record<string, unknown> {
  const waited = customerWaitedCondition(now);
  const ids = viewerPersonIds(userId, crmUserId);
  if (!ids.length) {
    logger.warn({ userId, crmUserId }, '[leadRepAccess] Sales rep staff id is unresolved; inbox still shows free and waiting leads');
    return { $or: [{ assignedTo: null }, waited] };
  }
  const me = personIdMatch(ids);
  return { $or: [{ assignedTo: null }, { assignedTo: me }, { 'splitRep.userId': me }, { onlineRep: me }, waited] };
}

export async function inboxScopeCondition(orgId: string, viewer: LeadViewer | null, now: Date = new Date()): Promise<Record<string, unknown> | null> {
  if (!viewer || !(await isPlainSalesRep(orgId, viewer))) return null;
  return plainSalesRepLeadCondition(viewer.userId, now, viewer.actorId);
}

export function isSalesRepTakeOver(lead: any, nextUserId: unknown, actorUserId: string | null): boolean {
  const current = leadPersonIdOf(lead?.assignedTo);
  if (!current || current === leadPersonIdOf(nextUserId)) return false;
  return current !== leadPersonIdOf(actorUserId);
}

export async function salesRepTakeOverFilter(orgId: string, lead: any, nextUserId: unknown, viewer: LeadViewer | null, now: Date = new Date()): Promise<Record<string, unknown> | null> {
  if (!isSalesRepTakeOver(lead, nextUserId, viewer?.userId ?? null)) return {};
  if (!(await isPlainSalesRep(orgId, viewer))) return {};
  return customerWaitedForTakeOver(lead, now) ? customerWaitedCondition(now) : null;
}
