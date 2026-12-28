import mongoose from 'mongoose';
import { repSlotForUser } from './leadRepSlot';
import { leadOwnSalesRepCondition, leadPersonIdOf, leadUnassignedSalesRepCondition, type LeadPersonMatch } from './leadAssignees';
import { LIFECYCLE_TERMINAL_STATUSES } from '../constants/leadStatus';
import { orgIdVariants } from './crmStaff';
import logger from './logger';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';

export const TAKE_OVER_WAIT_MINUTES = 60;
export const LEAD_INBOX_SCOPE = 'inbox';
export const TAKE_OVER_REFUSED_MESSAGE = 'This lead already has a sales rep. You can take it over once the customer has waited 1 hour with no reply.';

export type LeadViewer = { userId: string | null; canManage: boolean; role?: unknown; actorId?: string | null; name?: string | null; email?: string | null };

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

function addName(names: Set<string>, value: unknown) {
  const name = String(value ?? '').trim();
  if (name && !mongoose.isValidObjectId(name)) names.add(name);
}

function addEmailName(names: Set<string>, value: unknown) {
  const email = String(value ?? '').trim();
  if (email) names.add(email);
}

export async function resolveLeadViewerIdentity(orgId: string, viewer: Pick<LeadViewer, 'userId' | 'actorId' | 'name' | 'email'> | null): Promise<LeadPersonMatch> {
  const ids = new Set(viewerPersonIds(viewer?.userId ?? null, viewer?.actorId));
  const names = new Set<string>();
  addName(names, viewer?.name);
  addEmailName(names, viewer?.email);
  if (!viewer || mongoose.connection.readyState !== 1) return { ids: [...ids], names: [...names] };

  const orgFilter = { organizationId: { $in: orgIdVariants(orgId) } };
  try {
    const seedIds = [...ids];
    const users: any[] = seedIds.length
      ? await User.find({ _id: { $in: seedIds }, ...orgFilter }).select('name email').lean()
      : [];
    const crmUsers: any[] = seedIds.length
      ? await CrmUser.find({ _id: { $in: seedIds }, ...orgFilter }).select('fullName email').lean()
      : [];
    for (const user of users) {
      ids.add(String(user._id));
      addName(names, user.name);
      addEmailName(names, user.email);
    }
    for (const crmUser of crmUsers) {
      ids.add(String(crmUser._id));
      addName(names, crmUser.fullName);
      addEmailName(names, crmUser.email);
    }

    const emails = [...names].filter((value) => value.includes('@')).map((value) => value.toLowerCase());
    if (emails.length) {
      const emailMatch = { $in: emails.map((email) => new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) };
      const [emailUsers, emailCrmUsers] = await Promise.all([
        User.find({ ...orgFilter, email: emailMatch }).select('_id name email').lean(),
        CrmUser.find({ ...orgFilter, email: emailMatch }).select('_id fullName email').lean(),
      ]);
      for (const user of emailUsers as any[]) {
        ids.add(String(user._id));
        addName(names, user.name);
        addEmailName(names, user.email);
      }
      for (const crmUser of emailCrmUsers as any[]) {
        ids.add(String(crmUser._id));
        addName(names, crmUser.fullName);
        addEmailName(names, crmUser.email);
      }
    }
  } catch (err) {
    logger.warn({ err, orgId, userId: viewer.userId, actorId: viewer.actorId }, '[leadRepAccess] Could not expand sales rep identity; matching the known ids and names');
  }
  return { ids: [...ids], names: [...names] };
}

export async function resolveLeadPersonMatch(orgId: string, personId: unknown): Promise<LeadPersonMatch> {
  const id = leadPersonIdOf(personId);
  if (!id) return { ids: [], names: [] };
  return resolveLeadViewerIdentity(orgId, { userId: id, actorId: id });
}

export function plainSalesRepLeadCondition(
  userId: string | null,
  now: Date = new Date(),
  crmUserId?: string | null,
  identity?: LeadPersonMatch | null,
): Record<string, unknown> {
  const waited = customerWaitedCondition(now);
  const ids = identity?.ids?.length ? identity.ids : viewerPersonIds(userId, crmUserId);
  const names = identity?.names ?? [];
  if (!ids.length && !names.length) {
    logger.warn({ userId, crmUserId }, '[leadRepAccess] Sales rep staff id is unresolved; inbox still shows free and waiting leads');
    return { $or: [leadUnassignedSalesRepCondition(), waited] };
  }
  return { $or: [leadUnassignedSalesRepCondition(), ...leadOwnSalesRepCondition({ ids, names }), waited] };
}

export async function inboxScopeCondition(orgId: string, viewer: LeadViewer | null, now: Date = new Date()): Promise<Record<string, unknown> | null> {
  if (!viewer || !(await isPlainSalesRep(orgId, viewer))) return null;
  const identity = await resolveLeadViewerIdentity(orgId, viewer);
  return plainSalesRepLeadCondition(viewer.userId, now, viewer.actorId, identity);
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
