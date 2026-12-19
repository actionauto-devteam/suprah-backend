/**
 * Approval accuracy, outcome capture, and lender track records.
 * Mounted on /api/crm/deal-desk. Does not call DealersCloud.
 */
import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import { DealDeskLenderRule } from '../models/DealDeskSupport.model';
import { contextFromRequest } from '../services/dealDesk/access';
import { approvalTrackingEnabled } from '../services/dealDesk/flags';
import { clearRuleReview, lenderRuleListFields, REASON_CODES, OUTCOME_RESULTS } from '../services/dealDesk/approvalAccuracy';
import { toLenderRuleDTO } from '../services/dealDesk/lenderEligibility';
import { isLenderRuleApprover } from '../services/dealDesk/lenderRuleGovernance';
import {
  approvalAccuracyReport,
  approvalAccuracySummary,
  assertOutcomeRole,
  getDealOutcome,
  listLenderTrackRecords,
  parseAccuracyRange,
  saveDealOutcome,
} from '../services/dealDesk/approvalAccuracy.service';
import DealDeskDeal from '../models/DealDeskDeal.model';
import { Types } from 'mongoose';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

const outcomeSchema = z.object({
  result: z.enum(OUTCOME_RESULTS),
  lender: z.object({ id: z.string().trim().max(40).nullable().optional(), name: z.string().trim().max(160).nullable().optional() }).optional(),
  rate: z.number().finite().min(0).max(100).nullable().optional(),
  term: z.number().int().min(1).max(240).nullable().optional(),
  payment: z.number().finite().min(0).max(100000).nullable().optional(),
  amountFinanced: z.number().finite().min(0).max(10_000_000).nullable().optional(),
  backendProducts: z.array(z.object({ name: z.string().trim().min(1).max(120), price: z.number().finite().min(0).max(1_000_000) })).max(20).optional(),
  reason: z.string().trim().max(1000).nullable().optional(),
  reasonCode: z.enum(REASON_CODES).nullable().optional(),
  source: z.enum(['fm', 'dc']).optional(),
});

async function openDeal(req: Request) {
  const ctx = await contextFromRequest(req);
  const id = String(req.params.id || '');
  if (!Types.ObjectId.isValid(id)) throw new ApiError(404, 'Deal not found');
  const deal = await DealDeskDeal.findOne({ _id: id, organizationId: ctx.actor.orgId });
  if (!deal) throw new ApiError(404, 'Deal not found');
  return { ...ctx, deal };
}

export const postOutcome = asyncHandler(async (req: Request, res: Response) => {
  if (!approvalTrackingEnabled()) return ok(res, { enabled: false });
  const { deal, actor, roles } = await openDeal(req);
  assertOutcomeRole(roles);
  const body = outcomeSchema.parse(req.body || {});
  ok(res, await saveDealOutcome(deal, actor, body), 'Outcome saved');
});

export const getOutcome = asyncHandler(async (req: Request, res: Response) => {
  if (!approvalTrackingEnabled()) return ok(res, { enabled: false });
  const { deal } = await openDeal(req);
  ok(res, await getDealOutcome(deal));
});

export const getAccuracy = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isStaff) throw new ApiError(403, 'Not allowed');
  if (!approvalTrackingEnabled()) return ok(res, { enabled: false });
  const range = parseAccuracyRange(req.query.from, req.query.to);
  const lenderId = req.query.lenderId ? String(req.query.lenderId) : null;
  ok(res, await approvalAccuracyReport(actor.orgId, { ...range, lenderId }));
});

export const getAccuracySummary = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isStaff) throw new ApiError(403, 'Not allowed');
  if (!approvalTrackingEnabled()) return ok(res, { enabled: false });
  const range = String(req.query.range || 'week');
  if (range !== 'week') throw new ApiError(400, 'range must be week');
  ok(res, await approvalAccuracySummary(actor.orgId));
});

export const getLenderTrackRecord = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isStaff) throw new ApiError(403, 'Not allowed');
  ok(res, await listLenderTrackRecords(actor.orgId));
});

export const clearLenderRuleReview = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings } = await contextFromRequest(req);
  if (!isLenderRuleApprover(actor, settings)) throw new ApiError(403, 'Only a lender-rule approver can do this.');
  if (!approvalTrackingEnabled()) return ok(res, { enabled: false });
  const ruleId = String(req.params.ruleId || '');
  if (!Types.ObjectId.isValid(ruleId)) throw new ApiError(404, 'Lender rule not found');
  const rule = await DealDeskLenderRule.findOne({ _id: ruleId, organizationId: actor.orgId });
  if (!rule) throw new ApiError(404, 'Lender rule not found');
  const reason = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {}).reason;
  const cleared = clearRuleReview(rule.toObject(), { id: actor.id, name: actor.name }, reason);
  if (cleared.changed) {
    rule.set(cleared.rule);
    await rule.save();
  }
  ok(res, { rule: { ...toLenderRuleDTO(rule.toObject()), ...lenderRuleListFields(rule.toObject()) } }, 'Review cleared');
});
