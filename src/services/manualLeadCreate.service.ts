import mongoose from 'mongoose';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import { orgIdVariants, requireTeamMember, resolveCrmStaff, type CrmStaff } from '../utils/crmStaff';
import { repSlotForUser } from '../utils/leadRepSlot';

/** Exact CRM status value stored on leads. The UI label is "In Process". */
export const SALESMAN_MANUAL_LEAD_STATUS = 'In Process';
export const DEFAULT_MANUAL_LEAD_STATUS = 'New';

export type ManualLeadCreateAssignment = {
  status: string;
  creatorUserId: string | null;
  isSalesman: boolean;
  assignedTo?: mongoose.Types.ObjectId;
  assignedAt?: Date;
  assignmentUnseenBy?: null;
  assignmentHistory?: Array<{
    to: mongoose.Types.ObjectId;
    changedAt: Date;
    changedBy?: mongoose.Types.ObjectId;
  }>;
  onlineRep?: mongoose.Types.ObjectId;
  onlineRepHistory?: Array<{
    to: mongoose.Types.ObjectId;
    changedAt: Date;
    changedBy?: mongoose.Types.ObjectId;
    via: 'manual';
  }>;
};

const MANAGER_ORG_ROLES = new Set(['admin', 'manager', 'owner', 'super_admin']);
const ADMIN_USER_ROLES = new Set(['admin', 'super_admin']);

function objectId(value: unknown): mongoose.Types.ObjectId | undefined {
  const id = value ? String(value) : '';
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : undefined;
}

/**
 * A salesman is a CRM employee who is not a manager or admin.
 * User.role admin / super_admin and organizationRole manager / admin also
 * count as managers, so a staff account without a CRM role is not treated
 * as a salesman when the User record says otherwise.
 */
export function isSalesmanCreator(
  staff: Pick<CrmStaff, 'role' | 'userId'> | null,
  user: { role?: unknown; organizationRole?: unknown } | null,
): boolean {
  if (!staff?.userId) return false;
  if (staff.role === 'admin' || staff.role === 'manager') return false;
  if (ADMIN_USER_ROLES.has(String(user?.role || '').trim().toLowerCase())) return false;
  if (MANAGER_ORG_ROLES.has(String(user?.organizationRole || '').trim().toLowerCase())) return false;
  return staff.role === 'employee';
}

async function loadCreatorUser(orgId: string, userId: string | null) {
  if (!userId || !mongoose.isValidObjectId(userId)) return null;
  return User.findOne({ _id: userId, organizationId: { $in: orgIdVariants(orgId) } })
    .select('role organizationRole')
    .lean();
}

function salesAssignment(
  assignee: mongoose.Types.ObjectId,
  now: Date,
  changedBy?: mongoose.Types.ObjectId,
): Pick<ManualLeadCreateAssignment, 'assignedTo' | 'assignedAt' | 'assignmentUnseenBy' | 'assignmentHistory'> {
  return {
    assignedTo: assignee,
    assignedAt: now,
    assignmentUnseenBy: null,
    assignmentHistory: [{ to: assignee, changedAt: now, ...(changedBy ? { changedBy } : {}) }],
  };
}

function onlineAssignment(
  assignee: mongoose.Types.ObjectId,
  now: Date,
  changedBy?: mongoose.Types.ObjectId,
): Pick<ManualLeadCreateAssignment, 'onlineRep' | 'onlineRepHistory'> {
  return {
    onlineRep: assignee,
    onlineRepHistory: [{ to: assignee, changedAt: now, via: 'manual', ...(changedBy ? { changedBy } : {}) }],
  };
}

/**
 * Defaults for a lead added by hand in the CRM.
 * Salesmen are assigned to the lead they create and it starts In Process.
 * Managers and admins keep New / unassigned unless they pick a rep.
 * Explicit assignedTo always wins over auto-assign.
 */
export async function manualLeadCreateAssignment(input: {
  orgId: string;
  actor: any;
  assignedTo?: unknown;
  now?: Date;
}): Promise<ManualLeadCreateAssignment> {
  const now = input.now || new Date();
  if (!input.actor?._id) throw new ApiError(401, 'Please authenticate');

  const staff = await resolveCrmStaff(input.orgId, input.actor);
  const user = await loadCreatorUser(input.orgId, staff.userId);
  const isSalesman = isSalesmanCreator(staff, user);
  const changedBy = objectId(staff.userId) || objectId(input.actor._id);
  const result: ManualLeadCreateAssignment = {
    status: isSalesman ? SALESMAN_MANUAL_LEAD_STATUS : DEFAULT_MANUAL_LEAD_STATUS,
    creatorUserId: staff.userId,
    isSalesman,
  };

  const explicit = input.assignedTo !== undefined && input.assignedTo !== null && input.assignedTo !== '';
  if (explicit) {
    const member = await requireTeamMember(input.orgId, input.assignedTo);
    if (member) Object.assign(result, salesAssignment(member.id, now, changedBy));
    return result;
  }

  if (!isSalesman || !staff.userId) return result;

  const self = objectId(staff.userId);
  if (!self) return result;
  const slot = await repSlotForUser(input.orgId, self);
  Object.assign(result, slot === 'online' ? onlineAssignment(self, now, changedBy) : salesAssignment(self, now, changedBy));
  return result;
}
