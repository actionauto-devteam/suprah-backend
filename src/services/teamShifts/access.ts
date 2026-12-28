import { ICrmUser } from '../../models/CrmUser.model';
import { ApiError } from '../../utils/ApiError';
import {
  isDealershipOwnerOrAdmin,
  isHrStaff,
  requireCrmUser,
} from '../employeeDocs/access';

export function dealershipIdOf(user: ICrmUser): string {
  return String(user.organizationId);
}

export async function canManageTeamShifts(user?: ICrmUser | null): Promise<boolean> {
  if (!user?.organizationId) return false;
  if (user.role === 'admin' || user.role === 'manager') return true;
  if (isHrStaff(user)) return true;
  return isDealershipOwnerOrAdmin(user);
}

export async function requireTeamShiftManager(user?: ICrmUser | null): Promise<ICrmUser> {
  const actor = requireCrmUser(user);
  if (!(await canManageTeamShifts(actor))) {
    throw new ApiError(403, 'Only dealership owners, admins, HR, and managers can manage team shifts and time off.');
  }
  return actor;
}

export function requireDealershipMember(user?: ICrmUser | null): ICrmUser {
  return requireCrmUser(user);
}
