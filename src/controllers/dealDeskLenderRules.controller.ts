/**
 * Admin CRUD for Deal Desk lender eligibility rules.
 * Mounted under /api/crm/deal-desk/lender-rules (crmAuth on the router).
 * Every query is scoped to the signed-in organization.
 */
import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { DealDeskLender, DealDeskLenderRule } from '../models/DealDeskSupport.model';
import { contextFromRequest } from '../services/dealDesk/access';
import {
  lenderRuleCreateSchema,
  lenderRulePatchSchema,
  expandRuleSet,
  lenderRuleWrite,
  toLenderRuleDTO,
} from '../services/dealDesk/lenderEligibility';
import { seedFmLenderRules } from '../services/dealDesk/lenderRuleLookup';
import {
  approveProposedRule,
  expireRule,
  isLenderRuleApprover,
  proposeRuleChange,
  rejectProposedRule,
  verifyRule,
} from '../services/dealDesk/lenderRuleGovernance';
import { approvalTrackingEnabled } from '../services/dealDesk/flags';
import { lenderRuleListFields, reviewedRuleAfterVerify } from '../services/dealDesk/approvalAccuracy';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

async function lenderNames(orgId: string, lenderIds: unknown[]) {
  const lenders = await DealDeskLender.find({ organizationId: orgId, _id: { $in: lenderIds } }).select('name').lean();
  return new Map(lenders.map((l) => [String(l._id), l.name]));
}

function assertApprover(actor: { id: string; role: string }, settings: { lenderRuleApproverRoles?: string[] | null; lenderRuleApproverIds?: unknown[] | null }) {
  if (!isLenderRuleApprover(actor, settings)) throw new ApiError(403, 'Only a lender-rule approver can do this.');
}

function assertProposer(actor: { id: string; role: string }, roles: { isFm: boolean }, settings: { lenderRuleApproverRoles?: string[] | null; lenderRuleApproverIds?: unknown[] | null }) {
  if (roles.isFm || isLenderRuleApprover(actor, settings)) return;
  throw new ApiError(403, 'Only a finance manager can propose a lender rule.');
}

const reasonSchema = z.object({ reason: z.string().trim().min(3).max(500) });

export const listLenderRules = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  if (!roles.isStaff && !isLenderRuleApprover(actor, settings)) throw new ApiError(403, 'Not allowed');
  await seedFmLenderRules(actor.orgId);
  const filter: Record<string, unknown> = { organizationId: actor.orgId };
  if (approvalTrackingEnabled() && ['1', 'true', 'yes'].includes(String(req.query.needsReview || '').toLowerCase())) filter.needsReview = true;
  const rules = await DealDeskLenderRule.find(filter).sort({ updatedAt: -1 }).lean();
  const names = await lenderNames(actor.orgId, rules.map((r) => r.lenderId));
  ok(res, { rules: rules.map((r) => ({ ...toLenderRuleDTO(r, names.get(String(r.lenderId))), ...lenderRuleListFields(r) })) });
});

export const getLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  if (!roles.isStaff && !isLenderRuleApprover(actor, settings)) throw new ApiError(403, 'Not allowed');
  const ruleId = String(req.params.ruleId || '');
  if (!mongoose.isValidObjectId(ruleId)) throw new ApiError(404, 'Lender rule not found');
  const rule = await DealDeskLenderRule.findOne({ _id: ruleId, organizationId: actor.orgId }).lean();
  if (!rule) throw new ApiError(404, 'Lender rule not found');
  const names = await lenderNames(actor.orgId, [rule.lenderId]);
  ok(res, { rule: { ...toLenderRuleDTO(rule, names.get(String(rule.lenderId))), ...lenderRuleListFields(rule) } });
});

async function openProposal(lenderId: unknown) {
  return DealDeskLenderRule.findOne({ lenderId, status: 'proposed' }).lean();
}

export const proposeLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  assertProposer(actor, roles, settings);
  const body = lenderRuleCreateSchema
    .partial()
    .extend({
      reason: z.string().trim().min(3).max(500),
      effectiveFrom: z.string().datetime().optional(),
      baseRuleId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
    })
    .parse(req.body ?? {});
  const base = body.baseRuleId
    ? await DealDeskLenderRule.findOne({ _id: body.baseRuleId, organizationId: actor.orgId }).lean()
    : body.lenderId
      ? await DealDeskLenderRule.findOne({ lenderId: body.lenderId, organizationId: actor.orgId, status: 'active' }).sort({ effectiveFrom: -1 }).lean()
      : null;
  if (body.baseRuleId && !base) throw new ApiError(404, 'Lender rule not found');
  const lenderId = String(base?.lenderId || body.lenderId || '');
  if (!mongoose.isValidObjectId(lenderId)) throw new ApiError(400, 'Pick a lender');
  const lender = await DealDeskLender.findOne({ _id: lenderId, organizationId: actor.orgId }).select('name').lean();
  if (!lender) throw new ApiError(404, 'Lender not found');
  if (await openProposal(lender._id)) throw new ApiError(409, 'This lender already has a proposal waiting for approval.');
  const { lenderId: _omit, baseRuleId: _base, reason, effectiveFrom, ...fields } = body;
  const write = lenderRuleWrite(fields);
  if (write.error) throw new ApiError(400, write.error);
  const latest = await DealDeskLenderRule.findOne({ lenderId: lender._id, organizationId: actor.orgId }).sort({ version: -1 }).select('version').lean();
  const proposed = proposeRuleChange({
    current: base as any,
    patch: expandRuleSet(write.set),
    unset: write.unset,
    actor: { id: actor.id, name: actor.name },
    reason,
    effectiveFrom,
    nextVersion: (latest?.version || 0) + 1,
    supersedes: base?._id ? String(base._id) : null,
  });
  const saved = await DealDeskLenderRule.create({
    ...proposed,
    organizationId: new Types.ObjectId(actor.orgId),
    lenderId: lender._id,
    owner: new Types.ObjectId(actor.id),
    supersedes: base?._id,
    updatedBy: new Types.ObjectId(actor.id),
  });
  ok(res, { rule: toLenderRuleDTO(saved.toObject(), lender.name) }, 'Proposal submitted', 201);
});

export const createLenderRule = proposeLenderRule;

export const updateLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  assertProposer(actor, roles, settings);
  const ruleId = String(req.params.ruleId || '');
  if (!mongoose.isValidObjectId(ruleId)) throw new ApiError(404, 'Lender rule not found');
  const existing = await DealDeskLenderRule.findOne({ _id: ruleId, organizationId: actor.orgId }).lean();
  if (!existing) throw new ApiError(404, 'Lender rule not found');
  const body = lenderRulePatchSchema.extend({ reason: z.string().trim().min(3).max(500), effectiveFrom: z.string().datetime().optional() }).parse(req.body ?? {});
  const { reason, effectiveFrom, ...fields } = body;
  const write = lenderRuleWrite(fields);
  if (write.error) throw new ApiError(400, write.error);
  if (!Object.keys(write.set).length && !write.unset.length) throw new ApiError(400, 'No changes');
  if (existing.status === 'active' || !existing.status) {
    if (await openProposal(existing.lenderId)) throw new ApiError(409, 'This lender already has a proposal waiting for approval.');
    const latest = await DealDeskLenderRule.findOne({ lenderId: existing.lenderId, organizationId: actor.orgId }).sort({ version: -1 }).select('version').lean();
    const proposed = proposeRuleChange({
      current: existing as any,
      patch: expandRuleSet(write.set),
      unset: write.unset,
      actor: { id: actor.id, name: actor.name },
      reason,
      effectiveFrom,
      nextVersion: (latest?.version || existing.version || 1) + 1,
      supersedes: String(existing._id),
    });
    const saved = await DealDeskLenderRule.create({
      ...proposed,
      organizationId: existing.organizationId,
      lenderId: existing.lenderId,
      owner: new Types.ObjectId(actor.id),
      supersedes: existing._id,
      updatedBy: new Types.ObjectId(actor.id),
    });
    const names = await lenderNames(actor.orgId, [saved.lenderId]);
    return ok(res, { rule: toLenderRuleDTO(saved.toObject(), names.get(String(saved.lenderId))) }, 'Proposal submitted', 201);
  }
  if (existing.status !== 'proposed') throw new ApiError(409, 'Only an active rule or an open proposal can be edited.');
  if (!roles.isAdmin && !isLenderRuleApprover(actor, settings) && String(existing.owner || '') !== actor.id) throw new ApiError(403, 'You can only edit your own proposal.');
  const edited = proposeRuleChange({
    current: existing as any,
    patch: expandRuleSet(write.set),
    unset: write.unset,
    actor: { id: actor.id, name: actor.name },
    reason,
    effectiveFrom: effectiveFrom || existing.effectiveFrom,
    nextVersion: existing.version || 1,
    supersedes: existing.supersedes ? String(existing.supersedes) : null,
  });
  edited.history = [...((existing.history || []) as any[]), ...(edited.history || [])];
  const saved = await DealDeskLenderRule.findOneAndUpdate(
    { _id: existing._id, organizationId: actor.orgId, status: 'proposed' },
    { $set: { ...edited, version: existing.version, updatedBy: new Types.ObjectId(actor.id) } },
    { new: true },
  ).lean();
  if (!saved) throw new ApiError(409, 'The proposal changed. Refresh and try again.');
  const names = await lenderNames(actor.orgId, [saved.lenderId]);
  ok(res, { rule: toLenderRuleDTO(saved, names.get(String(saved.lenderId))) }, 'Proposal updated');
});

async function loadRule(orgId: string, ruleId: string) {
  if (!mongoose.isValidObjectId(ruleId)) throw new ApiError(404, 'Lender rule not found');
  const rule = await DealDeskLenderRule.findOne({ _id: ruleId, organizationId: orgId });
  if (!rule) throw new ApiError(404, 'Lender rule not found');
  return rule;
}

export const approveLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings } = await contextFromRequest(req);
  assertApprover(actor, settings);
  const rule = await loadRule(actor.orgId, String(req.params.ruleId || ''));
  if (rule.status !== 'proposed') throw new ApiError(409, 'Only a proposal can be approved.');
  const reason = reasonSchema.partial().parse(req.body ?? {}).reason;
  const current = await DealDeskLenderRule.findOne({ _id: { $ne: rule._id }, lenderId: rule.lenderId, organizationId: actor.orgId, status: 'active' }).sort({ effectiveFrom: -1 });
  const result = approveProposedRule({ current: current?.toObject() as any, proposed: rule.toObject() as any, actor: { id: actor.id, name: actor.name }, reason, now: new Date() });
  rule.set(result.proposed);
  await rule.save();
  if (current && result.current) {
    current.set(result.current);
    await current.save();
  }
  const names = await lenderNames(actor.orgId, [rule.lenderId]);
  ok(res, { rule: toLenderRuleDTO(rule.toObject(), names.get(String(rule.lenderId))), previous: current ? toLenderRuleDTO(current.toObject(), names.get(String(rule.lenderId))) : null }, 'Proposal approved');
});

export const rejectLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings } = await contextFromRequest(req);
  assertApprover(actor, settings);
  const rule = await loadRule(actor.orgId, String(req.params.ruleId || ''));
  if (rule.status !== 'proposed') throw new ApiError(409, 'Only a proposal can be rejected.');
  const { reason } = reasonSchema.parse(req.body ?? {});
  rule.set(rejectProposedRule({ proposed: rule.toObject() as any, actor: { id: actor.id, name: actor.name }, reason }));
  await rule.save();
  ok(res, { rule: toLenderRuleDTO(rule.toObject()) }, 'Proposal rejected');
});

export const expireLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings } = await contextFromRequest(req);
  assertApprover(actor, settings);
  const rule = await loadRule(actor.orgId, String(req.params.ruleId || ''));
  if (rule.status !== 'active') throw new ApiError(409, 'Only an active rule can be expired.');
  const body = reasonSchema.extend({ effectiveTo: z.string().datetime().optional() }).parse(req.body ?? {});
  rule.set(expireRule({ rule: rule.toObject() as any, actor: { id: actor.id, name: actor.name }, reason: body.reason, effectiveTo: body.effectiveTo }));
  await rule.save();
  ok(res, { rule: toLenderRuleDTO(rule.toObject()) }, 'Rule expired');
});

export const verifyLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings } = await contextFromRequest(req);
  assertApprover(actor, settings);
  const rule = await loadRule(actor.orgId, String(req.params.ruleId || ''));
  if (rule.status !== 'active') throw new ApiError(409, 'Only an active rule can be verified.');
  const reason = reasonSchema.partial().parse(req.body ?? {}).reason;
  const before = rule.toObject();
  const verified = reviewedRuleAfterVerify(verifyRule({ rule: before as any, actor: { id: actor.id, name: actor.name }, reason }) as any, { id: actor.id, name: actor.name }, reason);
  rule.set(verified);
  await rule.save();
  ok(res, { rule: { ...toLenderRuleDTO(rule.toObject()), ...lenderRuleListFields(rule.toObject()) } }, 'Rule verified');
});

export const lenderRuleHistory = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  if (!roles.isStaff && !isLenderRuleApprover(actor, settings)) throw new ApiError(403, 'Not allowed');
  const rule = await loadRule(actor.orgId, String(req.params.ruleId || ''));
  ok(res, { history: rule.history || [] });
});

export const deleteLenderRule = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  const rule = await loadRule(actor.orgId, String(req.params.ruleId || ''));
  if (rule.status === 'proposed') {
    if (!isLenderRuleApprover(actor, settings) && String(rule.owner || '') !== actor.id && !roles.isFm) throw new ApiError(403, 'You can’t withdraw this proposal.');
    rule.set(rejectProposedRule({ proposed: rule.toObject() as any, actor: { id: actor.id, name: actor.name }, reason: 'Withdrawn' }));
    await rule.save();
    return ok(res, { rule: toLenderRuleDTO(rule.toObject()) }, 'Proposal withdrawn');
  }
  assertApprover(actor, settings);
  if (rule.status !== 'active') throw new ApiError(409, 'This rule is already closed.');
  rule.set(expireRule({ rule: rule.toObject() as any, actor: { id: actor.id, name: actor.name }, reason: 'Expired' }));
  await rule.save();
  ok(res, { rule: toLenderRuleDTO(rule.toObject()) }, 'Rule expired');
});
