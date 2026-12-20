import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import Organization from '../models/Organization.model';
import AiAgentCoachingRule from '../models/AiAgentCoachingRule.model';
import { userCanToggleGrok } from '../services/supraspaceAgentSettings.service';
import {
  invalidateSalesRepSettingsCache,
  isSalesRepMode,
  resolvedSalesRepFromMetadata,
  salesRepFromMetadata,
} from '../services/aiSalesRepSettings.service';
import { cleanAiAgentName, isValidAiAgentName } from '../utils/aiAgentIdentity';
import { strictInstructionIssues } from '../services/aiTrainingSafetyGate';
import { writeTrainingAudit, trainingActor } from '../services/aiTraining.service';

const actor = (req: Request) => (req as any).crmUser || (req as any).user;

async function requireToggleUser(req: Request): Promise<any> {
  const user = actor(req);
  if (!user) throw new ApiError(401, 'Please authenticate');
  if (!(await userCanToggleGrok(user))) throw new ApiError(403, 'You cannot change the sales rep settings');
  return user;
}

function payloadFromOrg(org: any) {
  const metadata = org?.metadata || {};
  const resolved = resolvedSalesRepFromMetadata(metadata);
  return {
    salesRep: {
      enabled: resolved.enabled,
      mode: resolved.mode,
      displayName: resolved.displayName,
    },
    envEnabled: resolved.envOn,
    active: resolved.active,
  };
}

export const getSalesRepSettings = asyncHandler(async (req: Request, res: Response) => {
  const orgId = String((req as any).orgId || '');
  const org = await Organization.findById(orgId).select('metadata').lean();
  if (!org) throw new ApiError(404, 'Organization not found');
  res.json(new ApiResponse(200, payloadFromOrg(org), 'Sales rep settings'));
});

export const patchSalesRepSettings = asyncHandler(async (req: Request, res: Response) => {
  const user = await requireToggleUser(req);
  const orgId = String((req as any).orgId || user.organizationId || '');
  const org = await Organization.findById(orgId).select('metadata').lean();
  if (!org) throw new ApiError(404, 'Organization not found');

  const current = salesRepFromMetadata((org as any).metadata || {});
  const next = { ...current };
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'enabled')) {
    if (typeof req.body.enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
    next.enabled = req.body.enabled;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'mode')) {
    if (!isSalesRepMode(req.body.mode)) throw new ApiError(400, "mode must be 'draft' or 'live'");
    next.mode = req.body.mode;
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'displayName')) {
    const displayName = cleanAiAgentName(req.body.displayName);
    if (!isValidAiAgentName(displayName)) throw new ApiError(400, 'displayName must include a letter');
    next.displayName = displayName;
  }

  await Organization.updateOne(
    { _id: orgId },
    { $set: { 'metadata.salesRep': next } },
  );
  invalidateSalesRepSettingsCache(orgId);
  const updated = await Organization.findById(orgId).select('metadata').lean();
  res.json(new ApiResponse(200, payloadFromOrg(updated), 'Sales rep settings saved'));
});

export const listSalesRepCoaching = asyncHandler(async (req: Request, res: Response) => {
  await requireToggleUser(req);
  const orgId = String((req as any).orgId || '');
  const rules = await AiAgentCoachingRule.find({ organizationId: orgId, status: { $ne: 'deleted' } })
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(100)
    .lean();
  res.json(new ApiResponse(200, { data: rules.map((rule: any) => ({ ...rule, id: String(rule._id) })) }, 'Sales rep coaching rules'));
});

export const createSalesRepCoaching = asyncHandler(async (req: Request, res: Response) => {
  const user = await requireToggleUser(req);
  const orgId = String((req as any).orgId || '');
  const instruction = String(req.body?.instruction || '').trim();
  if (!instruction) throw new ApiError(400, 'Coaching rule is required');
  if (instruction.length > 800) throw new ApiError(400, 'Coaching rule is too long');
  const blockers = strictInstructionIssues(instruction, { allowMoney: req.body?.allowAmounts === true });
  if (blockers.length) throw new ApiError(400, `This coaching can't be saved. ${blockers[0].message}`, blockers);

  const rule = await AiAgentCoachingRule.create({
    organizationId: orgId,
    scope: 'organization',
    channel: req.body?.channel === 'sms' || req.body?.channel === 'webchat' ? req.body.channel : 'all',
    instruction,
    status: 'active',
    originalAiMessageSnapshot: String(req.body?.example || instruction).slice(0, 1200),
    createdBy: user._id,
    createdByName: user.fullName || user.name || user.email || 'Team member',
  });
  await writeTrainingAudit({
    organizationId: orgId,
    action: 'legacy_coaching_created',
    actor: trainingActor(user),
    legacyCoachingRuleId: rule._id,
    toStatus: 'active',
  }).catch(() => undefined);

  const { invalidateAiCoachingCache } = await import('../services/aiAgentCoaching.service');
  invalidateAiCoachingCache(orgId);
  res.status(201).json(new ApiResponse(201, { ...rule.toObject(), id: String(rule._id) }, 'Sales rep coaching saved'));
});

export const deleteSalesRepCoaching = asyncHandler(async (req: Request, res: Response) => {
  const user = await requireToggleUser(req);
  const orgId = String((req as any).orgId || '');
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid coaching id');
  const rule = await AiAgentCoachingRule.findOneAndUpdate(
    { _id: req.params.id, organizationId: orgId, status: { $ne: 'deleted' } },
    { $set: { status: 'deleted', deletedAt: new Date(), deletedBy: user._id, updatedBy: user._id } },
    { new: true },
  ).lean();
  if (!rule) throw new ApiError(404, 'Coaching rule not found');
  await writeTrainingAudit({
    organizationId: orgId,
    action: 'legacy_coaching_deleted',
    actor: trainingActor(user),
    legacyCoachingRuleId: (rule as any)._id,
    toStatus: 'deleted',
  }).catch(() => undefined);
  const { invalidateAiCoachingCache } = await import('../services/aiAgentCoaching.service');
  invalidateAiCoachingCache(orgId);
  res.json(new ApiResponse(200, { ...(rule as any), id: String((rule as any)._id) }, 'Sales rep coaching deleted'));
});
