import { Request, Response, NextFunction } from 'express';
import { ApiError } from '../utils/ApiError';

const ALLOWED = new Set(['admin', 'manager', 'owner', 'super_admin']);

export function requireCrmAdminManagerOwner(req: Request, _res: Response, next: NextFunction): void {
  const user = (req as any).crmUser;
  const role = String(user?.role || user?.organizationRole || '').trim().toLowerCase();
  if (!user) {
    next(new ApiError(401, 'Please authenticate'));
    return;
  }
  if (!ALLOWED.has(role)) {
    next(new ApiError(403, 'Only admins, managers, and owners can do this.'));
    return;
  }
  next();
}
