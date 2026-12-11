import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { appointmentStoreOptions } from '../services/appointmentPlace.service';
import { feedbackPageBase } from '../services/customerFeedback.service';

/**
 * GET /api/crm/calendar/appointment-locations (2026-12-11): the stores staff
 * can pick in the Schedule form, with the address the customer will be sent,
 * and whether Suprah Meet rooms can be made (they need the website address).
 */
export const getAppointmentLocations = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req.crmUser as any)?.organizationId || '');
  if (!orgId) throw new ApiError(401, 'Please sign in again.');
  const stores = await appointmentStoreOptions(orgId);
  res.json({ success: true, data: { stores, meetRooms: Boolean(feedbackPageBase()) } });
});
