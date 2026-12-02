import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { locationAccess } from '../services/crmLocation.service';
import {
  bookFromLink,
  bookingSettingsView,
  cancelFromLink,
  createBookingLink,
  publicBookingView,
  rescheduleFromLink,
  saveBookingSettings,
} from '../services/onlineBooking.service';

function staffContext(req: Request) {
  const crmUser: any = (req as any).crmUser;
  const organizationId = String((req as any).orgId || crmUser?.organizationId || '');
  if (!crmUser || !organizationId) throw new ApiError(401, 'Please sign in again.');
  return { crmUser, organizationId };
}

export const getBookingSettingsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { crmUser, organizationId } = staffContext(req);
  const view = await bookingSettingsView(organizationId);
  res.json(new ApiResponse(200, { ...view, canEdit: locationAccess(crmUser) !== 'none' }, 'OK'));
});

export const saveBookingSettingsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { crmUser, organizationId } = staffContext(req);
  if (locationAccess(crmUser) === 'none') throw new ApiError(403, 'Only an admin or a manager can change online booking.');
  const name = String(crmUser.fullName || crmUser.name || crmUser.email || 'Team member');
  const view = await saveBookingSettings(organizationId, { id: String(crmUser._id), name }, req.body);
  res.json(new ApiResponse(200, { ...view, canEdit: true }, 'Online booking saved'));
});

export const createBookingLinkHandler = asyncHandler(async (req: Request, res: Response) => {
  const { crmUser, organizationId } = staffContext(req);
  const link = await createBookingLink({
    organizationId,
    crmUser,
    leadId: String(req.body?.leadId || ''),
    storeCode: req.body?.storeCode ? String(req.body.storeCode) : undefined,
  });
  res.status(201).json(new ApiResponse(201, link, 'Booking link ready'));
});

export const getPublicBookingHandler = asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const store = typeof req.query.store === 'string' ? req.query.store : undefined;
  res.json(new ApiResponse(200, await publicBookingView(String(req.params.token || ''), new Date(), { change: req.query.change === '1', store }), 'OK'));
});

export const changePublicHandler = asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(new ApiResponse(200, await rescheduleFromLink(String(req.params.token || ''), req.body?.start), 'Moved'));
});

export const cancelPublicHandler = asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(new ApiResponse(200, await cancelFromLink(String(req.params.token || '')), 'Cancelled'));
});

export const bookPublicHandler = asyncHandler(async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(new ApiResponse(200, await bookFromLink(String(req.params.token || ''), req.body?.start, new Date(), req.body?.store), 'Booked'));
});
