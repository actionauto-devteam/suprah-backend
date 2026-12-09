import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { createFollowUp, deleteFollowUp, listFollowUps, setFollowUpDone } from '../services/leadFollowUp.service';

function context(req: Request) {
  const crmUser = (req as any).crmUser;
  if (!crmUser) throw new ApiError(401, 'Please authenticate');
  if (!req.orgId) throw new ApiError(400, 'Organization context missing');
  return { orgId: String(req.orgId), crmUser };
}

export const listLeadFollowUps = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, crmUser } = context(req);
  res.json({ data: await listFollowUps(orgId, crmUser, req.query as Record<string, unknown>) });
});

export const createLeadFollowUp = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, crmUser } = context(req);
  res.status(201).json({ data: await createFollowUp(orgId, crmUser, req.body || {}) });
});

export const markLeadFollowUpDone = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, crmUser } = context(req);
  res.json({ data: await setFollowUpDone(orgId, crmUser, String(req.params.id), req.body?.done !== false) });
});

export const removeLeadFollowUp = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, crmUser } = context(req);
  await deleteFollowUp(orgId, crmUser, String(req.params.id));
  res.json({ data: { deleted: true } });
});
