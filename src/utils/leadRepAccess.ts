import mongoose from 'mongoose';
import { repSlotForUser } from './leadRepSlot';
import { leadPersonIdOf } from './leadAssignees';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';

export const TAKE_OVER_WAIT_MINUTES = 60;
export const LEAD_INBOX_SCOPE = 'inbox';
export const TAKE_OVER_REFUSED_MESSAGE = 'This lead already has a sales rep. You can take it over once the customer has waited 1 hour with no reply.';

export type LeadViewer = { userId: string | null; canManage: boolean; role?: unknown };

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
  return (await repSlotForUser(orgId, viewer.userId)) === 'sales';
}

export function plainSalesRepLeadCondition(userId: string | null, now: Date = new Date()): Record<string, unknown> {
  const waited = customerWaitedCondition(now);
  const id = leadPersonIdOf(userId);
  if (!id) return { $or: [{ assignedTo: null }, waited] };
  const me = new mongoose.Types.ObjectId(id);
  return { $or: [{ assignedTo: null }, { assignedTo: me }, { 'splitRep.userId': me }, { onlineRep: me }, waited] };
}

export async function inboxScopeCondition(orgId: string, viewer: LeadViewer | null, now: Date = new Date()): Promise<Record<string, unknown> | null> {
  if (!viewer || !(await isPlainSalesRep(orgId, viewer))) return null;
  return plainSalesRepLeadCondition(viewer.userId, now);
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
