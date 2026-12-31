import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  acceptHandoffInvite,
  getHandoffStatus,
  issueHandoffInvite,
  resendHandoffInvite,
  revokeHandoffInvite,
} from '../services/financeOfficeHandoff.service';
import type { HandoffDelivery } from '../services/financeOfficeHandoff.rules';

const deliveryOf = (raw: unknown, fallback: HandoffDelivery): HandoffDelivery => {
  if (raw === 'email' || raw === 'sms' || raw === 'link') return raw;
  return fallback;
};

export const getDealHandoff = asyncHandler(async (req: Request, res: Response) => {
  const data = await getHandoffStatus(req, String(req.params.dealId || ''));
  res.json(new ApiResponse(200, data, 'Handoff status'));
});

export const inviteBuyer = asyncHandler(async (req: Request, res: Response) => {
  const data = await issueHandoffInvite(req, String(req.params.dealId || ''), deliveryOf(req.body?.delivery, 'link'));
  res.status(201).json(new ApiResponse(201, data, 'Buyer invite ready'));
});

export const resendBuyerInvite = asyncHandler(async (req: Request, res: Response) => {
  const data = await resendHandoffInvite(req, String(req.params.dealId || ''), deliveryOf(req.body?.delivery, 'email'));
  res.json(new ApiResponse(200, data, 'Buyer invite resent'));
});

export const revokeBuyerInvite = asyncHandler(async (req: Request, res: Response) => {
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim().slice(0, 200) : 'staff_revoked';
  const data = await revokeHandoffInvite(req, String(req.params.dealId || ''), reason);
  res.json(new ApiResponse(200, data, 'Buyer invite revoked'));
});

export const acceptInvite = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user;
  if (!user) throw new ApiError(401, 'Please sign in to continue.');
  const data = await acceptHandoffInvite(user, String(req.params.shortCode || ''));
  res.json(new ApiResponse(200, data, 'Invite accepted. Your vehicle is in My Garage.'));
});
