import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { loadSettings } from '../services/shopping/settings';
import { listAssistantJobs, submitAssistantValuation } from '../services/shopping/valuation';

function requireKey(req: Request) {
  if (!req.shoppingValuationKey) throw new ApiError(401, 'Unauthorized');
  return req.shoppingValuationKey;
}

export const listValuationJobs = asyncHandler(async (req: Request, res: Response) => {
  const key = requireKey(req);
  const jobs = await listAssistantJobs(key.organizationId);
  res.json(new ApiResponse(200, { jobs }, 'Valuation jobs'));
});

export const submitValuationJob = asyncHandler(async (req: Request, res: Response) => {
  const key = requireKey(req);
  const settings = await loadSettings(key.organizationId);
  if (!settings) throw new ApiError(409, 'Shopping settings are not configured.');
  const result = await submitAssistantValuation({
    organizationId: key.organizationId,
    keyId: key.id,
    lookupId: req.params.lookupId,
    source: req.body?.source,
    grade: req.body?.grade,
    value: req.body?.value,
    asOf: req.body?.asOf,
    settings,
  });
  res.json(new ApiResponse(200, result, 'Valuation submission recorded'));
});
