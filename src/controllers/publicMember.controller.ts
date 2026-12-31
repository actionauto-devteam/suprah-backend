import { Request, Response } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { verifyMemberToken } from '../services/memberVerification.service';
import { customerPortalReadiness } from '../services/customerPortalReadiness.service';

export const memberVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
  message: { success: false, message: 'Too many membership checks. Please wait and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const verifyPublicMember = asyncHandler(async (req: Request, res: Response) => {
  const result = await verifyMemberToken(String(req.params.token || ''));
  if (!result.valid) {
    res.status(200).json(new ApiResponse(200, { valid: false }, 'Membership not verified'));
    return;
  }
  res.json(new ApiResponse(200, {
    valid: true,
    firstName: result.firstName,
    dealership: result.dealership,
    offer: result.offer,
  }, 'Membership verified'));
});

export const getPortalSections = asyncHandler(async (_req: Request, res: Response) => {
  res.json(new ApiResponse(200, customerPortalReadiness(), 'Customer portal sections'));
});
