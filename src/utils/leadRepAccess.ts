import mongoose from 'mongoose';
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
