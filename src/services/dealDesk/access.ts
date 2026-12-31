/**
 * Who can do what on the Deal Desk.
 *
 *  - Salesperson (any CRM user): creates deals, sees and edits their own.
 *  - Reviewer (online sales team, set in Deal Desk settings): picks up,
 *    runs the AI, requests info, approves to F&I.
 *  - Finance Manager (set in settings): receives 5-minute offers, works F&I.
 *  - Manager (CRM manager/admin role or listed in settings): everything,
 *    incl. overrides. Admins also edit settings and the lender matrix.
 *
 * Enforced here at the API — the UI only mirrors it.
 */
import { Request } from 'express';
import mongoose, { Types } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { DealDeskSettings, IDealDeskSettings } from '../../models/DealDeskSupport.model';
import Lead from '../../models/lead.model';
import { orgIdVariants, resolveCrmStaff } from '../../utils/crmStaff';
import { DEFAULT_SLA_MINUTES } from './constants';

export interface Actor {
  id: string;
  name: string;
  email?: string;
  role: 'employee' | 'manager' | 'admin';
  orgId: string;
}

export interface Roles {
  isAdmin: boolean;
  isManager: boolean;
  isReviewer: boolean;
  isFm: boolean;
  /** Reviewers, FMs and managers see the whole org queue. */
  isStaff: boolean;
  /** Desk owner setting is on. Off (default): the deal's Finance Manager also counts as the desk for that deal. */
  showDeskOwner?: boolean;
}

export function actorFromRequest(req: Request): Actor {
  const u = req.crmUser as any;
  if (!u || !req.orgId) throw new ApiError(401, 'Please sign in to use the Deal Desk.');
  return {
    id: String(u._id),
    name: u.fullName || u.username || u.email || 'User',
    email: u.email,
    role: (['employee', 'manager', 'admin'].includes(u.role) ? u.role : 'employee') as Actor['role'],
    orgId: String(req.orgId),
  };
}

/* Settings are read on nearly every request and every scheduler tick, so
   they get a short in-process cache. Saves invalidate it immediately. */
const settingsCache = new Map<string, { at: number; value: IDealDeskSettings }>();
const SETTINGS_TTL_MS = 10_000;

export async function getSettings(orgId: string): Promise<IDealDeskSettings> {
  const hit = settingsCache.get(orgId);
  if (hit && Date.now() - hit.at < SETTINGS_TTL_MS) return hit.value;
  const value = (await DealDeskSettings.findOneAndUpdate(
    { organizationId: new Types.ObjectId(orgId) },
    { $setOnInsert: { organizationId: new Types.ObjectId(orgId) } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  )) as IDealDeskSettings;
  settingsCache.set(orgId, { at: Date.now(), value });
  return value;
}

export function invalidateSettings(orgId: string) {
  settingsCache.delete(orgId);
}

export function slaFor(settings: IDealDeskSettings): Record<string, number> {
  return { ...DEFAULT_SLA_MINUTES, ...(settings.slaMinutes || {}) } as Record<string, number>;
}

const inList = (list: unknown[] | undefined, id: string) => !!list?.some((x) => String(x) === id);

export function rolesFor(actor: Actor, settings: IDealDeskSettings): Roles {
  const isAdmin = actor.role === 'admin';
  const isManager = isAdmin || actor.role === 'manager' || inList(settings.managerIds, actor.id);
  const isReviewer = isManager || inList(settings.reviewerIds, actor.id);
  const isFm = inList(settings.financeManagerIds, actor.id);
  return { isAdmin, isManager, isReviewer, isFm, isStaff: isReviewer || isFm || isManager, showDeskOwner: settings.showDeskOwner === true };
}

type PersonLike = { id?: unknown } | undefined;
type DealPeople = { salesperson?: PersonLike; salespersonId?: unknown; createdBy?: PersonLike; reviewer?: PersonLike; financeManager?: PersonLike };
export type DealOpenContext = {
  lead?: { assignedTo?: unknown } | null;
  staffUserId?: string | null;
};

export function salespersonIdOf(deal: { salesperson?: PersonLike; salespersonId?: unknown } | null | undefined): string {
  const raw = deal?.salesperson?.id ?? deal?.salespersonId;
  const id = raw ? String((raw as any)?._id ?? raw) : '';
  return id && id !== 'undefined' && id !== 'null' ? id : '';
}

export function isUnassignedSalesperson(deal: { salesperson?: PersonLike; salespersonId?: unknown } | null | undefined): boolean {
  return !salespersonIdOf(deal);
}

/** Mongo clauses that match a deal with no salesperson on record. */
export function unassignedSalespersonQuery(): Record<string, unknown>[] {
  return [
    { salesperson: { $exists: false } },
    { salesperson: null },
    { 'salesperson.id': { $exists: false } },
    { 'salesperson.id': null },
  ];
}

function leadAssignedId(lead: { assignedTo?: unknown } | null | undefined): string {
  const raw = lead?.assignedTo;
  return raw ? String((raw as any)?._id ?? raw) : '';
}

function leadOpenToSalesperson(actor: Actor, lead: { assignedTo?: unknown } | null | undefined, staffUserId?: string | null): boolean {
  if (!lead) return false;
  const assigned = leadAssignedId(lead);
  if (!assigned) return true;
  return assigned === actor.id || (!!staffUserId && assigned === staffUserId);
}

/**
 * Shared rule — who may see a deal's details ANYWHERE in the CRM (customer chats,
 * notifications, other features). Deal Desk staff, or someone on the deal.
 * Other features rely on this staying strict; don't loosen it for the Deal Desk.
 */
export function canViewDeal(actor: Actor, roles: Roles, deal: DealPeople): boolean {
  if (roles.isStaff) return true;
  // Anyone the deal is assigned to can see it, even if they aren't in a Deal Desk role list.
  return [deal.salesperson?.id, deal.salespersonId, deal.createdBy?.id, deal.reviewer?.id, deal.financeManager?.id].some((id) => String(id || '') === actor.id);
}

/**
 * Deal Desk only — on the Deal Desk pages everyone can open any deal (the member filter
 * and "All open" need it), except someone else's unfinished draft. Editing is still limited
 * by permissionsFor() in the controller.
 *
 * Salespeople may also open a draft when it has no salesperson yet, or when the linked
 * lead is unassigned or assigned to them.
 */
export function canOpenOnDealDesk(actor: Actor, roles: Roles, deal: DealPeople & { stage?: string }, ctx?: DealOpenContext): boolean {
  if (deal.stage !== 'draft') return true;
  if (canViewDeal(actor, roles, deal)) return true;
  if (isUnassignedSalesperson(deal)) return true;
  return leadOpenToSalesperson(actor, ctx?.lead, ctx?.staffUserId);
}

/** Drafts a salesperson may see: their own, plus unassigned drafts and drafts on leads they own or that are free. */
export function salespersonDraftListOr(actorId: string, leadIds: unknown[] = []): Record<string, unknown>[] {
  const me = mongoose.isValidObjectId(actorId) ? new Types.ObjectId(actorId) : actorId;
  const ors: Record<string, unknown>[] = [
    { 'salesperson.id': me },
    { 'createdBy.id': me },
    { 'reviewer.id': me },
    { 'financeManager.id': me },
    ...unassignedSalespersonQuery(),
  ];
  if (leadIds.length) ors.push({ 'customer.leadId': { $in: leadIds } });
  return ors;
}

export async function leadIdsVisibleToSalesperson(actor: Actor): Promise<unknown[]> {
  const staff = await resolveCrmStaff(actor.orgId, { _id: actor.id, email: actor.email, role: actor.role, fullName: actor.name }).catch(() => null);
  const assigneeIds = [...new Set([staff?.userId, actor.id].filter((id): id is string => !!id && mongoose.isValidObjectId(id)))].map((id) => new Types.ObjectId(id));
  const rows: any[] = await Lead.find({
    organizationId: { $in: orgIdVariants(actor.orgId) },
    $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }, ...(assigneeIds.length ? [{ assignedTo: { $in: assigneeIds } }] : [])],
  }).select('_id').limit(5000).lean();
  return rows.map((row) => row._id);
}

async function openContextForDeal(actor: Actor, deal: any): Promise<DealOpenContext> {
  const leadId = deal?.customer?.leadId;
  const [staff, lead] = await Promise.all([
    resolveCrmStaff(actor.orgId, { _id: actor.id, email: actor.email, role: actor.role, fullName: actor.name }).catch(() => null),
    leadId && mongoose.isValidObjectId(String(leadId))
      ? Lead.findOne({ _id: leadId, organizationId: { $in: orgIdVariants(actor.orgId) } }).select('assignedTo').lean()
      : null,
  ]);
  return { lead: lead as DealOpenContext['lead'], staffUserId: staff?.userId ?? null };
}

export async function assertCanView(actor: Actor, roles: Roles, deal: any) {
  if (deal?.stage !== 'draft' || canOpenOnDealDesk(actor, roles, deal)) return;
  const ctx = await openContextForDeal(actor, deal);
  if (!canOpenOnDealDesk(actor, roles, deal, ctx)) throw new ApiError(404, 'Deal not found');
}

export function assertReviewer(roles: Roles) {
  if (!roles.isReviewer) throw new ApiError(403, 'Only the online sales team can do this.');
}

export function assertManager(roles: Roles) {
  if (!roles.isManager) throw new ApiError(403, 'Only a manager can do this.');
}

export function assertAdmin(roles: Roles) {
  if (!roles.isAdmin) throw new ApiError(403, 'Only an admin can change Deal Desk settings.');
}

export async function contextFromRequest(req: Request) {
  const actor = actorFromRequest(req);
  const settings = await getSettings(actor.orgId);
  const roles = rolesFor(actor, settings);
  return { actor, settings, roles };
}