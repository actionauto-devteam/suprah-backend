/**
 * Authed Deal Desk routes for the customer status link.
 * Same org and deal-view scope as the rest of the desk. The flag hides
 * every route with a 404 when it is off.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import DealDeskDeal from '../models/DealDeskDeal.model';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { assertCanView, contextFromRequest } from '../services/dealDesk/access';
import { customerStatusEnabled } from '../services/dealDesk/flags';
import {
  issueCustomerStatusLink,
  revokeCustomerStatusLink,
  scopedDealFilter,
} from '../services/dealDesk/customerStatus';
import { sendCustomerStatusText } from '../services/dealDesk/customerStatusText';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) =>
  res.status(status).json(new ApiResponse(status, data, message));

export async function loadCustomerStatusDeal(req: Request) {
  if (!customerStatusEnabled()) throw new ApiError(404, 'Not found');
  const ctx = await contextFromRequest(req);
  const id = String(req.params.id || '');
  if (!Types.ObjectId.isValid(id)) throw new ApiError(404, 'Deal not found');
  const deal = await DealDeskDeal.findOne(scopedDealFilter(ctx.actor.orgId, id));
  if (!deal) throw new ApiError(404, 'Deal not found');
  await assertCanView(ctx.actor, ctx.roles, deal);
  return { ...ctx, deal };
}

export const createCustomerStatusLink = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadCustomerStatusDeal(req);
  const issued = await issueCustomerStatusLink(deal, actor);
  ok(res, { url: issued.url, expiresAt: issued.expiresAt }, 'Customer status link ready');
});

export const revokeCustomerStatusLinkHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadCustomerStatusDeal(req);
  const result = await revokeCustomerStatusLink(deal, actor);
  ok(res, result, 'Customer status link revoked');
});

export const textCustomerStatus = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadCustomerStatusDeal(req);
  const result = await sendCustomerStatusText(deal, actor);
  ok(res, { url: result.url, expiresAt: result.expiresAt, sent: result.sent }, 'Status link texted');
});
