import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { buildLeadConversation, getEarlierConversation } from '../services/leadConversation.service';
import { canMergeLeads, isActiveCrmMember } from '../services/leadIntakeReview.service';
import { undoNeedsManager } from '../services/leadDuplicateCombine.service';

async function canUndoCombine(user: any, orgId: string, leadId: string): Promise<boolean> {
  if (!(await isActiveCrmMember(user, orgId).catch(() => false))) return false;
  if (await canMergeLeads(user, orgId).catch(() => false)) return true;
  return !(await undoNeedsManager(orgId, leadId).catch(() => true));
}

function orgOf(req: Request) {
  const user = (req as any).user || (req as any).crmUser;
  if (!user) throw new ApiError(401, 'Please sign in');
  const orgId = String((req as any).orgId || '');
  if (!orgId) throw new ApiError(400, 'Organization context missing');
  return orgId;
}

export const getLeadConversation = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const data: any = await buildLeadConversation(orgId, String(req.params.id), {
    before: req.query.before ? String(req.query.before) : null,
    limit: Number(req.query.limit) || undefined,
    includeCombined: true,
  });
  if (data.combine) {
    const user = (req as any).user || (req as any).crmUser;
    data.combine.canUndo = data.combine.combinedInto?.via === 'link' ? false : await canUndoCombine(user, orgId, String(req.params.id));
  }
  res.json(new ApiResponse(200, data, 'Conversation'));
});

export const getLeadEarlierConversation = asyncHandler(async (req: Request, res: Response) => {
  const orgId = orgOf(req);
  const data = await getEarlierConversation(orgId, String(req.params.id), String(req.params.earlierId));
  res.json(new ApiResponse(200, data, 'Earlier conversation'));
});
