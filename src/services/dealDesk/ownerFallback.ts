/**
 * Deal owner when a credit app or lead does not name a matching salesperson.
 *
 * Lead fields after the sales-rep / online-rep split:
 *   assignedTo  — the sales rep
 *   onlineRep   — the online rep
 * There is no `salesRep` field on the lead. `salesRepName` lives on the deal
 * worksheet and is a display string, not an owner id.
 */
import mongoose from 'mongoose';
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import { orgIdVariants } from '../../utils/crmStaff';

export interface DealOwner {
  id: string;
  name: string;
}

export interface StaffName {
  id: string;
  name: string;
  email?: string;
}

export interface LeadOwnerFields {
  assignedTo?: unknown;
  onlineRep?: unknown;
  salesRep?: unknown;
}

const idOf = (value: unknown): string => {
  if (!value) return '';
  if (typeof value === 'object' && value !== null && '_id' in (value as any)) return String((value as any)._id || '');
  return String(value);
};

/** Sales rep first (`assignedTo`, or `salesRep` if a caller stored that alias), then online rep. */
export function leadOwnerCandidateIds(lead: LeadOwnerFields | null | undefined): string[] {
  const ids: string[] = [];
  for (const value of [lead?.assignedTo, lead?.salesRep, lead?.onlineRep]) {
    const id = idOf(value);
    if (id && mongoose.isValidObjectId(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function staffById(organizationId: string, userId: string, staff: StaffName[]): Promise<DealOwner | null> {
  const byId = staff.find((person) => person.id === userId);
  if (byId) return { id: byId.id, name: byId.name };
  const user: any = await User.findOne({ _id: userId }).select('name email').lean();
  if (!user) return null;
  const email = String(user.email || '').trim().toLowerCase();
  const byEmail = email ? staff.find((person) => person.email === email) : undefined;
  if (byEmail) return { id: byEmail.id, name: byEmail.name };
  const name = String(user.name || '').trim();
  return name ? { id: userId, name } : null;
}

export async function loadOrgStaff(organizationId: string): Promise<StaffName[]> {
  const rows: any[] = await CrmUser.find({
    organizationId: { $in: orgIdVariants(organizationId) },
    isActive: { $ne: false },
    isOffboarded: { $ne: true },
    isSystem: { $ne: true },
  }).select('fullName email').limit(500).lean();
  return rows
    .map((row) => ({
      id: String(row._id),
      name: String(row.fullName || '').trim(),
      email: String(row.email || '').trim().toLowerCase(),
    }))
    .filter((row) => row.name);
}

/** Resolve a lead's sales rep, then its online rep, onto a Deal Desk owner. */
export async function ownerFromLead(
  organizationId: string,
  lead: LeadOwnerFields | null | undefined,
  staff?: StaffName[],
): Promise<DealOwner | null> {
  const roster = staff || (await loadOrgStaff(organizationId));
  for (const id of leadOwnerCandidateIds(lead)) {
    const owner = await staffById(organizationId, id, roster);
    if (owner) return owner;
  }
  return null;
}

/**
 * Owner for a deal started from a lead. The lead's sales rep, then online rep.
 * The person who clicked is used only when the lead has no rep and they are a salesperson.
 */
export async function ownerForLeadDeal(
  organizationId: string,
  lead: LeadOwnerFields | null | undefined,
  requester: { id: string; name: string; role?: string },
): Promise<DealOwner | null> {
  const fromLead = await ownerFromLead(organizationId, lead);
  if (fromLead) return fromLead;
  if (requester.role === 'employee' && requester.id) return { id: requester.id, name: requester.name };
  return null;
}

/** Map an Assign-dialog id (CRM user or staff User) onto the deal salesperson field. */
export async function resolveDealSalesperson(
  organizationId: string,
  userId: string,
): Promise<DealOwner | null> {
  if (!mongoose.isValidObjectId(userId)) return null;
  const staff = await loadOrgStaff(organizationId);
  return staffById(organizationId, userId, staff);
}
