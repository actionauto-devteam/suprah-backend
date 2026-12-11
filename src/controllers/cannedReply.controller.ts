import { Request, Response } from 'express';
import mongoose from 'mongoose';
import CannedReply from '../models/cannedReply.model';
import CannedReplyPreference from '../models/cannedReplyPreference.model';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { canMergeLeads, isActiveCrmMember } from '../services/leadIntakeReview.service';
import { resolveCrmStaff } from '../utils/crmStaff';
import { crmUserHasFinanceAccess } from '../utils/financeAccess';

const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key);

/** How many templates one person can pin above the lead message box. */
export const MAX_PINNED_TEMPLATES = 5;
export const TEMPLATE_TITLE_MAX = 120;
export const TEMPLATE_BODY_MAX = 5000;
const NOT_FOUND = 'Template not found';
const CHANGE_DENIED = 'Only the person who made this template, a manager or an admin can change it';
const DELETE_DENIED = 'Only the person who made this template, a manager, an admin or staff with Finance access can delete it';

function checkLength(title: string | null, body: string | null) {
  if (title !== null && title.length > TEMPLATE_TITLE_MAX) {
    throw new ApiError(400, `Keep the title to ${TEMPLATE_TITLE_MAX} characters or fewer.`);
  }
  if (body !== null && body.length > TEMPLATE_BODY_MAX) {
    throw new ApiError(400, 'Keep the template text to 5,000 characters or fewer.');
  }
}

/**
 * Saves one person's setting for one template. Two taps at the same moment can
 * both try to create it; the second one then just updates the saved setting.
 */
async function savePreference(orgId: string, userId: string, replyId: string, change: Record<string, unknown>) {
  const filter = { userId, replyId };
  try {
    await CannedReplyPreference.updateOne(filter, { ...change, $setOnInsert: { organizationId: orgId } }, { upsert: true });
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
    await CannedReplyPreference.updateOne(filter, change);
  }
}

export interface PersonalSetting {
  pinned: boolean;
  pinnedAt: Date | null;
  uses: number;
}

/**
 * Puts the templates this person uses most first. Templates given a set place
 * (sortOrder) keep it, and ties keep the team order they came in.
 */
export function orderByPersonalUse<T extends { _id?: unknown; sortOrder?: number }>(
  replies: T[],
  settings: Map<string, PersonalSetting>,
): T[] {
  return replies
    .map((reply, index) => ({ reply, index, uses: settings.get(String(reply._id))?.uses || 0 }))
    .sort((a, b) =>
      (Number(a.reply.sortOrder) || 0) - (Number(b.reply.sortOrder) || 0)
      || b.uses - a.uses
      || a.index - b.index)
    .map((entry) => entry.reply);
}

/** This person's pins and use counts for the given templates (a linked account can hold more than one id). */
export async function personalSettings(orgId: string, ownerIds: string[], replyIds: unknown[]): Promise<Map<string, PersonalSetting>> {
  const settings = new Map<string, PersonalSetting>();
  if (!ownerIds.length || !replyIds.length) return settings;
  const rows: any[] = await CannedReplyPreference.find({
    organizationId: orgId,
    userId: { $in: ownerIds },
    replyId: { $in: replyIds },
  })
    .select('replyId pinned pinnedAt useCount')
    .lean();
  for (const row of rows) {
    const key = String(row.replyId);
    const current = settings.get(key) || { pinned: false, pinnedAt: null, uses: 0 };
    const pinnedAt = row.pinned && row.pinnedAt ? new Date(row.pinnedAt) : null;
    settings.set(key, {
      pinned: current.pinned || row.pinned === true,
      pinnedAt: current.pinnedAt && pinnedAt ? (current.pinnedAt < pinnedAt ? current.pinnedAt : pinnedAt) : current.pinnedAt || pinnedAt,
      uses: current.uses + (Number(row.useCount) || 0),
    });
  }
  return settings;
}

/** Pins that still count: templates this person can still see (a template made private again no longer counts). */
async function countVisiblePins(orgId: string, ownerIds: string[]): Promise<number> {
  const pinnedIds = await CannedReplyPreference.distinct('replyId', { organizationId: orgId, userId: { $in: ownerIds }, pinned: true });
  if (!pinnedIds.length) return 0;
  return CannedReply.countDocuments({ _id: { $in: pinnedIds }, ...visibleFilter(orgId, ownerIds) });
}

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

/**
 * Staff with Finance access can delete team templates other people made
 * (2026-12-11), so ones nobody needs are easy to clear out. Changing them is
 * still only for the person who made them, a manager or an admin.
 */
export async function canDeleteTeamTemplates(req: Request): Promise<boolean> {
  const crmUser: any = req.crmUser;
  if (!crmUser || crmUser.isActive === false) return false;
  return crmUserHasFinanceAccess(crmUser).catch(() => false);
}

/**
 * The names of the people who added or last edited these templates
 * (2026-12-11), so the list can show them. CRM accounts first, then website
 * accounts; two reads however many templates there are.
 */
export async function templatePeopleNames(orgId: string, makerIds: unknown[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const ids = Array.from(new Set(makerIds.map((id) => String(id ?? '')))).filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) return names;
  const crmUsers: any[] = await CrmUser.find({ _id: { $in: ids }, organizationId: orgId }).select('fullName').lean();
  for (const person of crmUsers) {
    const name = String(person.fullName || '').trim();
    if (name) names.set(String(person._id), name);
  }
  const missing = ids.filter((id) => !names.has(id));
  if (missing.length) {
    const users: any[] = await User.find({ _id: { $in: missing } }).select('name').lean();
    for (const person of users) {
      const name = String(person.name || '').trim();
      if (name) names.set(String(person._id), name);
    }
  }
  return names;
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

async function findEditable(req: Request, action: 'change' | 'delete' = 'change') {
  const { orgId, ownerIds } = await requireContext(req);
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, NOT_FOUND);
  const reply = await CannedReply.findOne({ _id: id, organizationId: orgId });
  if (!reply) throw new ApiError(404, NOT_FOUND);
  const mine = ownerIds.includes(String(reply.createdBy));
  const [canShare, canManage] = await Promise.all([canShareWithTeam(req), canManageAllReplies(req)]);
  // Everyone can use a team template; only the person who made it, a manager or an admin can change it.
  // Staff with Finance access can also delete it (2026-12-11).
  if (!mine && !canManage) {
    if (!reply.sharedWithTeam) throw new ApiError(404, NOT_FOUND);
    if (action === 'delete' && (await canDeleteTeamTemplates(req))) return { reply, canShare, canManage, mine };
    throw new ApiError(403, action === 'delete' ? DELETE_DENIED : CHANGE_DENIED);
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
  const canManage = await canManageAllReplies(req);
  const showAll = canManage && String(req.query.scope || '') === 'all';

  const replies = await CannedReply.find(showAll ? { organizationId: orgId } : visibleFilter(orgId, ownerIds))
    .sort({ sortOrder: 1, usageCount: -1, createdAt: -1 })
    .lean();
  const [settings, names, financeDelete] = await Promise.all([
    personalSettings(orgId, ownerIds, replies.map((reply: any) => reply._id)),
    templatePeopleNames(orgId, replies.flatMap((reply: any) => [reply.createdBy, reply.lastEditedBy])),
    canManage ? Promise.resolve(false) : canDeleteTeamTemplates(req),
  ]);

  const data = orderByPersonalUse(replies as any[], settings).map((reply: any) => {
    const mine = ownerIds.includes(String(reply.createdBy));
    const visibleToMe = mine || reply.sharedWithTeam === true;
    const personal = visibleToMe ? settings.get(String(reply._id)) : undefined;
    return {
      ...reply,
      sharedWithTeam: reply.sharedWithTeam === true,
      mine,
      canEdit: mine || canManage,
      canDelete: mine || canManage || (financeDelete && reply.sharedWithTeam === true),
      /** Who added it (2026-12-11); null when that account is gone. */
      createdByName: names.get(String(reply.createdBy)) || null,
      /** Who last changed it and when (2026-12-11); empty until someone edits it. */
      lastEditedAt: reply.lastEditedAt ? new Date(reply.lastEditedAt).toISOString() : null,
      lastEditedByName: reply.lastEditedBy ? names.get(String(reply.lastEditedBy)) || null : null,
      lastEditedByYou: reply.lastEditedBy ? ownerIds.includes(String(reply.lastEditedBy)) : false,
      pinned: personal?.pinned === true,
      pinnedAt: personal?.pinned && personal.pinnedAt ? personal.pinnedAt.toISOString() : null,
      myUsageCount: personal?.uses || 0,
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
  checkLength(trimmedTitle, trimmedBody);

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
  const actingUser: any = req.user || req.crmUser;
  const before = { title: reply.title, body: reply.body, category: reply.category, shared: reply.sharedWithTeam === true };

  const body = req.body || {};

  if (has(body, 'title')) {
    const title = String(body.title || '').trim();
    if (!title) throw new ApiError(400, 'Title is required');
    checkLength(title, null);
    reply.title = title;
  }
  if (has(body, 'body')) {
    const replyBody = String(body.body || '').trim();
    if (!replyBody) throw new ApiError(400, 'Reply text is required');
    checkLength(null, replyBody);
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
      throw new ApiError(403, 'Only the person who made this template, a manager or an admin can make it private');
    }
    reply.sharedWithTeam = shared;
    reply.isShared = shared;
  }
  if (has(body, 'sortOrder')) {
    reply.sortOrder = Number(body.sortOrder) || 0;
  }

  // Who last changed it (2026-12-11). Moving it in the list, or saving with
  // nothing changed, isn't an edit.
  const changed = reply.title !== before.title
    || reply.body !== before.body
    || reply.category !== before.category
    || (reply.sharedWithTeam === true) !== before.shared;
  if (changed && actingUser?._id) {
    reply.lastEditedBy = actingUser._id;
    reply.lastEditedAt = new Date();
  }

  await reply.save();

  res.json(new ApiResponse(200, reply, 'Canned reply updated'));
});

export const deleteCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { reply } = await findEditable(req, 'delete');
  await CannedReply.deleteOne({ _id: reply._id, organizationId: reply.organizationId });
  await CannedReplyPreference.deleteMany({ replyId: reply._id });
  res.json(new ApiResponse(200, null, 'Canned reply deleted'));
});

export const useCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, ownerIds } = await requireContext(req);
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, NOT_FOUND);

  const counted = await CannedReply.updateOne(
    { _id: id, ...visibleFilter(orgId, ownerIds) },
    { $inc: { usageCount: 1 } },
  );
  if (counted.matchedCount && ownerIds[0]) {
    await savePreference(orgId, ownerIds[0], id, { $inc: { useCount: 1 }, $set: { lastUsedAt: new Date() } });
  }

  res.json(new ApiResponse(200, null, 'Usage recorded'));
});

/** Pins a template above this person's lead message box, or unpins it. Only for templates they can see. */
export const pinCannedReply = asyncHandler(async (req: Request, res: Response) => {
  const { orgId, ownerIds } = await requireContext(req);
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, NOT_FOUND);
  const pinned = req.body?.pinned;
  if (typeof pinned !== 'boolean') throw new ApiError(400, 'Choose whether to pin this template.');
  const owner = ownerIds[0];
  if (!owner) throw new ApiError(401, 'Please authenticate');

  const reply = await CannedReply.findOne({ _id: id, ...visibleFilter(orgId, ownerIds) }).select('_id').lean();
  if (!reply) throw new ApiError(404, NOT_FOUND);

  const mineFilter = { organizationId: orgId, userId: { $in: ownerIds }, replyId: id };
  if (!pinned) {
    await CannedReplyPreference.updateMany(mineFilter, { $set: { pinned: false, pinnedAt: null } });
    res.json(new ApiResponse(200, { pinned: false }, 'Template unpinned'));
    return;
  }

  if (!(await CannedReplyPreference.exists({ ...mineFilter, pinned: true }))) {
    const tooMany = `You can pin up to ${MAX_PINNED_TEMPLATES} templates. Unpin one first.`;
    if ((await countVisiblePins(orgId, ownerIds)) >= MAX_PINNED_TEMPLATES) throw new ApiError(400, tooMany);
    await savePreference(orgId, owner, id, { $set: { pinned: true, pinnedAt: new Date() } });
    // Two pins tapped at the same moment could both pass the check above; the later one is taken back.
    if ((await countVisiblePins(orgId, ownerIds)) > MAX_PINNED_TEMPLATES) {
      await CannedReplyPreference.updateMany(mineFilter, { $set: { pinned: false, pinnedAt: null } });
      throw new ApiError(400, tooMany);
    }
  }

  res.json(new ApiResponse(200, { pinned: true }, 'Template pinned'));
});
