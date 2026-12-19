/**
 * Public customer status page. No auth. A bad, expired, or revoked token
 * is the same 404 — the response does not say whether a deal exists.
 */
import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { customerStatusEnabled } from '../services/dealDesk/flags';
import { dealershipPublicContact, findDealByStatusToken, toPublicDealStatus } from '../services/dealDesk/customerStatus';

function redactToken(req: Request): string {
  const token = String(req.params?.token || '');
  if (req.params) req.params.token = 'redacted';
  const scrub = (value: string) => (token && value.includes(token) ? value.split(token).join('redacted') : value);
  if (typeof req.url === 'string') req.url = scrub(req.url);
  if (typeof req.originalUrl === 'string') req.originalUrl = scrub(req.originalUrl);
  return token;
}

export const getPublicDealStatus = asyncHandler(async (req: Request, res: Response) => {
  const token = redactToken(req);
  if (!customerStatusEnabled()) throw new ApiError(404, 'Not found');
  const deal = await findDealByStatusToken(token);
  if (!deal) throw new ApiError(404, 'Not found');
  const contact = await dealershipPublicContact((deal as any).organizationId);
  res.status(200).json(new ApiResponse(200, toPublicDealStatus(deal, contact), 'OK'));
});
