import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { sendMyAppointmentsToGoogle } from '../services/appointmentGoogleSend.service';

/**
 * POST /api/crm/calendar/appointments/send-to-google (2026-12-28): sends the
 * signed-in staff member's own appointments from today on to their own Google
 * Calendar. Nothing is read from the request: whose appointments, and whose
 * calendar, both come from the sign-in.
 */
export const sendAppointmentsToGoogle = asyncHandler(async (req: Request, res: Response) => {
  const crmUserId = String((req.crmUser as any)?._id || '');
  const orgId = String((req.crmUser as any)?.organizationId || '');
  if (!crmUserId || !orgId) throw new ApiError(401, 'Please sign in again.');
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await sendMyAppointmentsToGoogle(crmUserId, orgId) });
});
