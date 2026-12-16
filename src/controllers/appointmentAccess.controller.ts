import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { appointmentAccess, appointmentStaff } from '../services/appointmentAccess.service';

const organizationOf = (req: Request): string => {
  const orgId = String((req.crmUser as any)?.organizationId || '');
  if (!orgId) throw new ApiError(401, 'Please sign in again.');
  return orgId;
};

/**
 * GET /api/crm/calendar/appointments/:id/access (2026-12-15): whether the
 * signed-in staff member can change or remove this appointment, so its window
 * shows Edit, Cancel and Delete only where they're allowed. The server checks
 * the same rule again on every change.
 */
export const getAppointmentAccess = asyncHandler(async (req: Request, res: Response) => {
  const orgId = organizationOf(req);
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await appointmentAccess(req.crmUser, orgId, req.params.id) });
});

/** GET /api/crm/calendar/appointment-staff (2026-12-15): the team, for the "Show appointments for" picker. */
export const getAppointmentStaff = asyncHandler(async (req: Request, res: Response) => {
  const orgId = organizationOf(req);
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await appointmentStaff(req.crmUser, orgId) });
});
