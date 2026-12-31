import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  canManageMentionGroups,
  createMentionGroup,
  deleteMentionGroup,
  getMentionGroup,
  listMentionGroups,
  searchMentionTargets,
  updateMentionGroup,
} from '../services/supraspaceMentionGroups.service';

function actor(req: Request) {
  const user = req.crmUser;
  if (!user) throw new ApiError(401, 'Please authenticate');
  const organizationId = user.organizationId;
  if (!organizationId) throw new ApiError(403, 'Your account is not linked to an organization');
  return { user, organizationId };
}

function requireManager(req: Request) {
  const ctx = actor(req);
  if (!canManageMentionGroups(ctx.user)) {
    throw new ApiError(403, 'Only managers and admins can manage mention groups');
  }
  return ctx;
}

const listGroups = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = actor(req);
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const groups = await listMentionGroups(organizationId, q);
  res.json(new ApiResponse(200, groups, 'Mention groups fetched'));
});

const getGroup = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = actor(req);
  const group = await getMentionGroup(organizationId, String(req.params.id || ''));
  res.json(new ApiResponse(200, group, 'Mention group fetched'));
});

const createGroup = asyncHandler(async (req: Request, res: Response) => {
  const { user, organizationId } = requireManager(req);
  const group = await createMentionGroup({
    organizationId,
    actorId: user._id,
    body: req.body || {},
  });
  res.status(201).json(new ApiResponse(201, group, 'Mention group created'));
});

const updateGroup = asyncHandler(async (req: Request, res: Response) => {
  const { user, organizationId } = requireManager(req);
  const group = await updateMentionGroup({
    organizationId,
    actorId: user._id,
    id: String(req.params.id || ''),
    body: req.body || {},
  });
  res.json(new ApiResponse(200, group, 'Mention group updated'));
});

const removeGroup = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireManager(req);
  const result = await deleteMentionGroup(organizationId, String(req.params.id || ''));
  res.json(new ApiResponse(200, result, 'Mention group deleted'));
});

const searchMentions = asyncHandler(async (req: Request, res: Response) => {
  const { user, organizationId } = actor(req);
  const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : undefined;
  const data = await searchMentionTargets({
    organizationId,
    actorId: user._id,
    query: typeof req.query.q === 'string' ? req.query.q : '',
    conversationId: typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined,
    limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
  });
  res.json(new ApiResponse(200, data, 'Mention targets fetched'));
});

export default {
  listGroups,
  getGroup,
  createGroup,
  updateGroup,
  removeGroup,
  searchMentions,
};
