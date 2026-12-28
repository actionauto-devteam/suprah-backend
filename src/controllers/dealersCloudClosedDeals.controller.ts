import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  applyManualOverride,
  clearManualOverride,
  listClosedDeals,
} from '../services/dealersCloudClosedDeals/overrideService';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) =>
  res.status(status).json(new ApiResponse(status, data, message));

function context(req: Request) {
  const orgId = String((req as any).orgId || '');
  const user = (req as any).crmUser;
  if (!orgId || !user) throw new ApiError(401, 'Please authenticate');
  return {
    orgId,
    actor: {
      id: String(user._id),
      name: String(user.fullName || user.name || user.email || 'Staff'),
      role: String(user.role || ''),
    },
  };
}

const listQuery = z.object({
  payPeriod: z.string().trim().optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  store: z.enum(['lehi', 'orem']).optional(),
  missingOnly: z.enum(['true', 'false']).optional(),
  anomaliesOnly: z.enum(['true', 'false']).optional(),
  hasOverride: z.enum(['true', 'false']).optional(),
});

const overrideBody = z.object({
  reason: z.string().trim().min(1),
  sellerName: z.string().trim().nullable().optional(),
  secondSellerName: z.string().trim().nullable().optional(),
  signerName: z.string().trim().nullable().optional(),
  storeCode: z.enum(['lehi', 'orem']).nullable().optional(),
  soldAtId: z.string().trim().nullable().optional(),
  typeOfDeal: z.string().trim().nullable().optional(),
  dealTypeText: z.string().trim().nullable().optional(),
  salePrice: z.number().nullable().optional(),
  vgp: z.number().nullable().optional(),
  netPl: z.number().nullable().optional(),
  dealStatusText: z.string().trim().nullable().optional(),
  dealDate: z.string().trim().nullable().optional(),
  dealDateText: z.string().trim().nullable().optional(),
  sellerUserId: z.string().trim().nullable().optional(),
  sellerCrmUserId: z.string().trim().nullable().optional(),
  secondSellerUserId: z.string().trim().nullable().optional(),
  secondSellerCrmUserId: z.string().trim().nullable().optional(),
  signerUserId: z.string().trim().nullable().optional(),
  signerCrmUserId: z.string().trim().nullable().optional(),
}).strict();

const clearBody = z.object({
  reason: z.string().trim().min(1),
  fields: z.array(z.string().trim().min(1)).optional(),
}).strict();

export const listDealersCloudClosedDeals = asyncHandler(async (req: Request, res: Response) => {
  const { orgId } = context(req);
  const parsed = listQuery.safeParse(req.query);
  if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid query');
  const deals = await listClosedDeals(orgId, parsed.data);
  ok(res, { deals, count: deals.length });
});

export const patchDealersCloudClosedDealOverride = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, actor } = context(req);
  const parsed = overrideBody.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid override');
  const deal = await applyManualOverride(orgId, String(req.params.dealId || ''), parsed.data, actor);
  ok(res, { deal });
});

export const clearDealersCloudClosedDealOverride = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, actor } = context(req);
  const parsed = clearBody.safeParse(req.body || {});
  if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message || 'Invalid clear request');
  const deal = await clearManualOverride(orgId, String(req.params.dealId || ''), parsed.data, actor);
  ok(res, { deal });
});
