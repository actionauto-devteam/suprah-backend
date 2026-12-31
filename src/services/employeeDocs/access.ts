import Organization from '../../models/Organization.model';
import User from '../../models/User.model';
import { ICrmUser } from '../../models/CrmUser.model';
import { ApiError } from '../../utils/ApiError';
import { hasPayrollAccess } from '../../utils/payrollAccess.util';

export const HR_DOCUMENT_MANAGER_ROLES = ['admin', 'manager'] as const;

type AccessUser = {
  _id?: { toString(): string } | string;
  organizationId?: { toString(): string } | string | null;
  email?: string | null;
  role?: string | null;
  department?: string | null;
  payrollAccess?: boolean | null;
  isSystem?: boolean | null;
};

type AssignmentAccessRecord = {
  employeeId?: { toString(): string } | null;
  organizationId?: { toString(): string } | null;
  dealershipId?: { toString(): string } | null;
  assignedBy?: { toString(): string } | null;
  authorizedReviewerIds?: Array<{ toString(): string } | string> | null;
};

function idOf(value: { toString(): string } | string | null | undefined): string {
  return value == null ? '' : String(value);
}

function sameDealership(
  user: AccessUser,
  record: { organizationId?: { toString(): string } | null; dealershipId?: { toString(): string } | null },
): boolean {
  const userOrg = idOf(user.organizationId);
  if (!userOrg) return false;
  const recordOrg = idOf(record.organizationId);
  const recordDealership = idOf(record.dealershipId);
  if (!recordOrg && !recordDealership) return true;
  return recordOrg === userOrg || recordDealership === userOrg;
}

export function isHrDepartment(department?: string | null): boolean {
  const normalized = String(department || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (!normalized) return false;
  return normalized === 'hr'
    || normalized === 'human resources'
    || normalized === 'humanresources'
    || normalized === 'hr department'
    || normalized.includes('human resource');
}

export function isHrStaff(user?: AccessUser | null): boolean {
  if (!user) return false;
  if (isHrDepartment(user.department)) return true;
  if (user.payrollAccess === true) return true;
  return hasPayrollAccess(user);
}

export function isHrDocumentManager(user?: AccessUser | null): boolean {
  if (!user) return false;
  if (user.role && (HR_DOCUMENT_MANAGER_ROLES as readonly string[]).includes(user.role)) return true;
  return isHrStaff(user);
}

/** Admin, dealership owner, or a manager in HR. Regular managers cannot assign approvers or view licenses. */
export function isHrManagerOrAdmin(user?: AccessUser | null): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'manager' && isHrStaff(user)) return true;
  return false;
}

export async function requireHrManagerOrAdmin(user?: ICrmUser | null): Promise<ICrmUser> {
  const actor = requireCrmUser(user);
  if (isHrManagerOrAdmin(actor) || await isDealershipOwnerOrAdmin(actor)) return actor;
  throw new ApiError(403, 'Only HR managers and admins can do this.');
}

export async function isDealershipOwnerOrAdmin(user?: AccessUser | null): Promise<boolean> {
  if (!user?.organizationId) return false;
  if (user.role === 'admin') return true;

  const org = await Organization.findById(user.organizationId).select('ownerId').lean();
  if (org?.ownerId) {
    if (user._id && String(org.ownerId) === String(user._id)) return true;
    if (user.email) {
      const owner = await User.findById(org.ownerId).select('email').lean();
      if (owner?.email && owner.email.toLowerCase() === String(user.email).toLowerCase()) return true;
    }
  }

  if (user.email) {
    const mainUser = await User.findOne({
      email: String(user.email).toLowerCase(),
      organizationId: user.organizationId,
    }).select('role organizationRole').lean();
    if (mainUser) {
      if (['admin', 'super_admin'].includes(String(mainUser.role))) return true;
      if (['owner', 'admin'].includes(String(mainUser.organizationRole || ''))) return true;
    }
  }

  return false;
}

export async function hasFullDealershipDocumentAccess(user?: AccessUser | null): Promise<boolean> {
  if (!user?.organizationId) return false;
  if (user.role === 'manager') return true;
  if (isHrStaff(user)) return true;
  return isDealershipOwnerOrAdmin(user);
}

export function requireCrmUser(user?: ICrmUser | null): ICrmUser {
  if (!user) throw new ApiError(401, 'CRM authentication required. Please log in.');
  if (!user.organizationId) throw new ApiError(403, 'Your account is not linked to any organization.');
  return user;
}

export function requireHrDocumentManager(user?: ICrmUser | null): ICrmUser {
  const actor = requireCrmUser(user);
  if (!isHrDocumentManager(actor)) {
    throw new ApiError(403, 'Only dealership owners, admins, HR, and managers can manage employee documents.');
  }
  return actor;
}

export async function requireFullDealershipDocumentAccess(user?: ICrmUser | null): Promise<ICrmUser> {
  const actor = requireCrmUser(user);
  if (!(await hasFullDealershipDocumentAccess(actor))) {
    throw new ApiError(403, 'Only dealership owners, admins, HR, and managers can manage employee documents.');
  }
  return actor;
}

export async function requireDealershipOwnerOrAdmin(user?: ICrmUser | null): Promise<ICrmUser> {
  const actor = requireCrmUser(user);
  if (!(await isDealershipOwnerOrAdmin(actor))) {
    throw new ApiError(403, 'Only dealership owners and admins can change document access.');
  }
  return actor;
}

export function assignmentReviewerIds(
  assignment: AssignmentAccessRecord,
  templateDefaultReviewerIds: Array<{ toString(): string } | string> = [],
): string[] {
  const ids = new Set<string>();
  if (assignment.assignedBy) ids.add(idOf(assignment.assignedBy));
  for (const id of assignment.authorizedReviewerIds || []) ids.add(idOf(id));
  for (const id of templateDefaultReviewerIds || []) ids.add(idOf(id));
  ids.delete('');
  return [...ids];
}

export function isAssignedReviewer(
  user: AccessUser,
  assignment: AssignmentAccessRecord,
  templateDefaultReviewerIds: Array<{ toString(): string } | string> = [],
): boolean {
  const viewerId = idOf(user._id);
  if (!viewerId) return false;
  return assignmentReviewerIds(assignment, templateDefaultReviewerIds).includes(viewerId);
}

export function canAccessAssignment(
  user: ICrmUser | AccessUser,
  assignment: AssignmentAccessRecord,
  options: {
    fullDealershipAccess?: boolean;
    templateDefaultReviewerIds?: Array<{ toString(): string } | string>;
  } = {},
): boolean {
  if (!sameDealership(user, assignment)) return false;
  if (options.fullDealershipAccess || isHrDocumentManager(user)) return true;
  if (idOf(assignment.employeeId) === idOf(user._id)) return true;
  return isAssignedReviewer(user, assignment, options.templateDefaultReviewerIds || []);
}

export function canManageAssignment(
  user: ICrmUser | AccessUser,
  assignment: AssignmentAccessRecord,
  options: {
    fullDealershipAccess?: boolean;
    templateDefaultReviewerIds?: Array<{ toString(): string } | string>;
  } = {},
): boolean {
  if (!sameDealership(user, assignment)) return false;
  if (options.fullDealershipAccess || isHrDocumentManager(user)) return true;
  return isAssignedReviewer(user, assignment, options.templateDefaultReviewerIds || []);
}
