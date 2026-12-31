import { Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { sendMyAppointmentsToGoogle } from '../services/appointmentGoogleSend.service';

export const SEND_TO_GOOGLE_LIMIT_MESSAGE = "You've pressed Send many times in the last few minutes. Wait a few minutes, then try again.";

/**
 * Normal use is a few presses, and connecting sends them by itself; this only
 * stops runaway repeats (a stuck page, a script). Counted per signed-in person.
 */
export const sendToGoogleLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: 20,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req: any) => (req.crmUser?._id
    ? `appointments-to-google:${String(req.crmUser._id)}` : ipKeyGenerator(req.ip ?? 'unknown')),
  handler: (_req, _res, next) => next(new ApiError(429, SEND_TO_GOOGLE_LIMIT_MESSAGE)),
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * POST /api/crm/calendar/appointments/send-to-google (2026-12-28): sends the
 * signed-in staff member's own appointments from 3 months back on (all but
 * cancelled ones, 2026-12-29) to their own Google Calendar. Nothing is read
 * from the request: whose appointments, and whose calendar, both come from
 * the sign-in.
 */
export const sendAppointmentsToGoogle = asyncHandler(async (req: Request, res: Response) => {
  const crmUserId = String((req.crmUser as any)?._id || '');
  const orgId = String((req.crmUser as any)?.organizationId || '');
  if (!crmUserId || !orgId) throw new ApiError(401, 'Please sign in again.');
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await sendMyAppointmentsToGoogle(crmUserId, orgId) });
});
