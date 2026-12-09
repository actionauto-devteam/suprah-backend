import { Request, Response } from 'express';
import mongoose from 'mongoose';
import CannedReply from '../models/cannedReply.model';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { canMergeLeads, isActiveCrmMember } from '../services/leadIntakeReview.service';
import { resolveCrmStaff } from '../utils/crmStaff';

const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key);

export async function cannedReplyOwnerIds(orgId: string, crmUser: any, user?: any): Promise<string[]> {
  const staff = crmUser?._id ? await resolveCrmStaff(orgId, crmUser).catch(() => null) : null;
  const ids = [crmUser?._id, user?._id, staff?.userId]
    .map((id) => (id ? String(id) : ''))
    .filter((id) => mongoose.isValidObjectId(id));
  return Array.from(new Set(ids));
}

export async function canShareWithTeam(req: Request): Promise<boolean> {
  const orgId = req.orgId;
  const actingUser: any = req.crmUser || req.user;
  if (!orgId || !actingUser) return false;
  return isActiveCrmMember(actingUser, orgId);
}

export async function canManageAllReplies(req: Request): Promise<boolean> {
  const orgId = req.orgId;
  const actingUser: any = req.crmUser || req.user;
  if (!orgId || !actingUser) return false;
  if (req.crmUser && (req.crmUser as any).isActive !== false && ['admin', 'manager'].includes(String((req.crmUser as any).role))) {
    return true;
  }
  return canMergeLeads(actingUser, orgId);
}

export function visibleFilter(orgId: string, ownerIds: string[]) {
  return {
    organizationId: orgId,
    $or: [{ createdBy: { $in: ownerIds } }, { sharedWithTeam: true }],
  };
}

async function requireContext(req: Request) {
  const orgId = req.orgId;
  if (!req.crmUser && !req.user) throw new ApiError(401, 'Please authenticate');
  if (!orgId) throw new ApiError(400, 'Organization context missing');
  return { orgId, ownerIds: await cannedReplyOwnerIds(orgId, req.crmUser, req.user) };
}

async function findEditable(req: Request) {
  const { orgId, ownerIds } = await requireContext(req);
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Canned reply not found');
  const reply = await CannedReply.findOne({ _id: id, organizationId: orgId });
  if (!reply) throw new ApiError(404, 'Canned reply not found');
  const mine = ownerIds.includes(String(reply.createdBy));
  const [canShare, canManage] = await Promise.all([canShareWithTeam(req), canManageAllReplies(req)]);
  if (!mine && !canManage && !(reply.sharedWithTeam === true && canShare)) {
    if (!reply.sharedWithTeam) throw new ApiError(404, 'Canned reply not found');
    throw new ApiError(403, 'Only the person who made this reply, a manager or an admin can change it');
  }
  return { reply, canShare, canManage, mine };
}

export const getCannedReplyAccess = asyncHandler(async (req: Request, res: Response) => {
  await requireContext(req);
  const [canShare, canManage] = await Promise.all([canShareWithTeam(req), canManageAllReplies(req)]);
  res.json(new ApiResponse(200, { canShareWithTeam: canShare, canSeeAllReplies: canManage }));
});

export const getCannedReplies = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, ownerIds } = await requireContext(req);
  const [canShare, canManage] = await Promise.all([canShareWithTeam(req), canManageAllReplies(req)]);
  const showAll = canManage && String(req.query.scope || '') === 'all';

  const replies = await CannedReply.find(showAll ? { organizationId: orgId } : visibleFilter(orgId, ownerIds))
    .sort({ sortOrder: 1, usageCount: -1, createdAt: -1 })
    .lean();

  const data = replies.map((reply: any) => {
    const mine = ownerIds.includes(String(reply.createdBy));
    return {
      ...reply,
      sharedWithTeam: reply.sharedWithTeam === true,
      mine,
      canEdit: mine || canManage || (reply.sharedWithTeam === true && canShare),
    };
  });

  res.json(new ApiResponse(200, data));
});

export const createCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { orgId } = await requireContext(req);
  const actingUser: any = req.user || req.crmUser;

  const { title, body, category, sharedWithTeam } = req.body || {};

  const trimmedTitle = String(title || '').trim();
  const trimmedBody = String(body || '').trim();

  if (!trimmedTitle) throw new ApiError(400, 'Title is required');
  if (!trimmedBody) throw new ApiError(400, 'Reply text is required');

  const shared = sharedWithTeam === true;
  if (shared && !(await canShareWithTeam(req))) {
    throw new ApiError(403, 'You need an active CRM account to share a reply with the team');
  }

  const reply = await CannedReply.create({
    organizationId: orgId,
    title: trimmedTitle,
    body: trimmedBody,
    category: category ? String(category).trim() : undefined,
    createdBy: actingUser._id,
    isShared: shared,
    sharedWithTeam: shared,
  });

  res.status(201).json(new ApiResponse(201, reply, 'Canned reply created'));
});

export const updateCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { reply, canShare, canManage, mine } = await findEditable(req);

  const body = req.body || {};

  if (has(body, 'title')) {
    const title = String(body.title || '').trim();
    if (!title) throw new ApiError(400, 'Title is required');
    reply.title = title;
  }
  if (has(body, 'body')) {
    const replyBody = String(body.body || '').trim();
    if (!replyBody) throw new ApiError(400, 'Reply text is required');
    reply.body = replyBody;
  }
  if (has(body, 'category')) {
    reply.category = String(body.category || '').trim() || undefined;
  }
  if (has(body, 'sharedWithTeam')) {
    const shared = body.sharedWithTeam === true;
    if (shared !== reply.sharedWithTeam && !canShare) {
      throw new ApiError(403, 'You need an active CRM account to share a reply with the team');
    }
    if (!shared && reply.sharedWithTeam === true && !mine && !canManage) {
      throw new ApiError(403, 'Only the person who made this reply, a manager or an admin can make it private');
    }
    reply.sharedWithTeam = shared;
    reply.isShared = shared;
  }
  if (has(body, 'sortOrder')) {
    reply.sortOrder = Number(body.sortOrder) || 0;
  }

  await reply.save();

  res.json(new ApiResponse(200, reply, 'Canned reply updated'));
});

export const deleteCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { reply } = await findEditable(req);
  await CannedReply.deleteOne({ _id: reply._id, organizationId: reply.organizationId });
  res.json(new ApiResponse(200, null, 'Canned reply deleted'));
});

export const useCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, ownerIds } = await requireContext(req);
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Canned reply not found');

  await CannedReply.updateOne(
    { _id: id, ...visibleFilter(orgId, ownerIds) },
    { $inc: { usageCount: 1 } },
  );

  res.json(new ApiResponse(200, null, 'Usage recorded'));
});
