import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import * as checklists from '../services/employeeDocs/checklistService';

function actor(req: Request) {
  if (!req.crmUser) throw new ApiError(401, 'CRM authentication required. Please log in.');
  return req.crmUser;
}

export const listTemplates = asyncHandler(async (req: Request, res: Response) => {
  const data = await checklists.listChecklistTemplates(actor(req));
  res.json({ success: true, data });
});

export const upsertTemplate = asyncHandler(async (req: Request, res: Response) => {
  const template = await checklists.upsertChecklistTemplate(actor(req), req.body || {});
  res.json({ success: true, data: { template } });
});

export const listChecklists = asyncHandler(async (req: Request, res: Response) => {
  const checklistsOut = await checklists.listOnboardingChecklists(actor(req), req.query as Record<string, any>);
  res.json({ success: true, data: { checklists: checklistsOut } });
});

export const getChecklist = asyncHandler(async (req: Request, res: Response) => {
  const checklist = await checklists.getOnboardingChecklist(actor(req), req.params.id);
  res.json({ success: true, data: { checklist } });
});

export const updateChecklistItem = asyncHandler(async (req: Request, res: Response) => {
  const checklist = await checklists.updateChecklistItem(actor(req), req.params.id, req.params.itemId, req.body || {});
  res.json({ success: true, data: { checklist } });
});
