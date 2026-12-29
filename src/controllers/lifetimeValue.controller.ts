import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { buildCohortSummary } from '../services/lifetimeValue/cohorts';
import { getLifetimeValueSettings, updateLifetimeValueSettings } from '../services/lifetimeValue/settings';
import { recordClientActivityBatch } from '../services/lifetimeValue/activity';
import { backfillLifetimeValue } from '../services/lifetimeValue/backfill';

function requireAdmin(req: Request) {
  const crmUser = (req as any).crmUser;
  if (!crmUser || crmUser.role !== 'admin') throw new ApiError(403, 'Only admins can view lifetime value reports');
  const orgId = String((req as any).orgId || '');
  if (!orgId) throw new ApiError(403, 'Organization context required');
  return { crmUser, orgId };
}

function parseRange(req: Request) {
  const from = new Date(String(req.query.from || ''));
  const to = new Date(String(req.query.to || ''));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new ApiError(400, 'Query params "from" and "to" are required');
  }
  if (from.getTime() > to.getTime()) throw new ApiError(400, '"from" must not be after "to"');
  return { from, to };
}

export const getLifetimeValueSettingsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { orgId } = requireAdmin(req);
  res.json(new ApiResponse(200, await getLifetimeValueSettings(orgId), 'Lifetime value settings'));
});

export const patchLifetimeValueSettingsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { crmUser, orgId } = requireAdmin(req);
  const settings = await updateLifetimeValueSettings(orgId, req.body || {}, String(crmUser._id));
  res.json(new ApiResponse(200, settings, 'Lifetime value settings updated'));
});

export const getLifetimeValueCohortsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { orgId } = requireAdmin(req);
  const { from, to } = parseRange(req);
  res.json(new ApiResponse(200, await buildCohortSummary(orgId, from, to), 'Lifetime value cohort summary'));
});

export const postLifetimeValueBackfillHandler = asyncHandler(async (req: Request, res: Response) => {
  const { orgId } = requireAdmin(req);
  const dryRun = req.body?.dryRun === true || req.query.dryRun === '1';
  const result = await backfillLifetimeValue(orgId, { dryRun });
  res.json(new ApiResponse(200, result, dryRun ? 'Lifetime value backfill dry run' : 'Lifetime value backfill finished'));
});

export const postCustomerActivityHandler = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as { _id?: unknown; role?: unknown; organizationId?: unknown } | undefined;
  if (!user?._id) throw new ApiError(401, 'Please sign in to continue.');
  if (user.role !== 'customer') throw new ApiError(403, 'Only customer accounts can send these events.');
  const organizationId = user.organizationId ? String(user.organizationId) : '';
  if (!organizationId) throw new ApiError(403, 'Organization context required');
  const events = Array.isArray(req.body?.events) ? req.body.events : req.body?.type ? [req.body] : [];
  const result = await recordClientActivityBatch(organizationId, String(user._id), events);
  res.json(new ApiResponse(200, result, 'Customer activity recorded'));
});
