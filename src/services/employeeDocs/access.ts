import { ICrmUser } from '../../models/CrmUser.model';
import { ApiError } from '../../utils/ApiError';

export const HR_DOCUMENT_MANAGER_ROLES = ['admin', 'manager'] as const;

export function isHrDocumentManager(user?: { role?: string | null } | null): boolean {
  return !!user?.role && (HR_DOCUMENT_MANAGER_ROLES as readonly string[]).includes(user.role);
}

export function requireCrmUser(user?: ICrmUser | null): ICrmUser {
  if (!user) throw new ApiError(401, 'CRM authentication required. Please log in.');
  if (!user.organizationId) throw new ApiError(403, 'Your account is not linked to any organization.');
  return user;
}

export function requireHrDocumentManager(user?: ICrmUser | null): ICrmUser {
  const actor = requireCrmUser(user);
  if (!isHrDocumentManager(actor)) {
    throw new ApiError(403, 'Only admins and managers can manage employee documents.');
  }
  return actor;
}

export function canAccessAssignment(
  user: ICrmUser,
  assignment: { employeeId: { toString(): string }; organizationId: { toString(): string } },
): boolean {
  if (String(assignment.organizationId) !== String(user.organizationId)) return false;
  if (isHrDocumentManager(user)) return true;
  return String(assignment.employeeId) === String(user._id);
}
