/**
 * Send to DealersCloud — Phase A.
 * Mounted at /api/crm/deal-desk with the same CRM auth as the other deal routes.
 * These handlers do not call DealersCloud.
 */
import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import DealDeskDeal from '../models/DealDeskDeal.model';
import { actorFromRequest, assertCanView, contextFromRequest } from '../services/dealDesk/access';
import { dcHandoffEnabled } from '../services/dealDesk/flags';
import { logEvent, postSystemMessage } from '../services/dealDesk/queue';
import { emitDealChanged } from '../services/dealDesk/realtime';
import {
  dealersCloudDetailRef,
  listOrgHandoffs,
  parseHandoffListStatus,
  saveDcHandoffRequest,
  saveDcHandoffStatus,
  toDcHandoffDTO,
} from '../services/dealDeskDcHandoff.service';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../utils/asyncHandler';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

function assertHandoffOn() {
  if (!dcHandoffEnabled()) throw new ApiError(404, 'DealersCloud handoff is turned off.');
}

async function loadDeal(req: Request) {
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Deal not found');
  const ctx = await contextFromRequest(req);
  const deal = await DealDeskDeal.findOne({ _id: id, organizationId: new Types.ObjectId(ctx.actor.orgId) });
  if (!deal) throw new ApiError(404, 'Deal not found');
  await assertCanView(ctx.actor, ctx.roles, deal);
  return { ...ctx, deal };
}

async function audit(deal: any, actor: { id: string; name: string; email?: string; role: 'employee' | 'manager' | 'admin'; orgId: string }, action: string, note: string) {
  await logEvent(deal, actor, action, { note });
  await postSystemMessage(deal, note);
  emitDealChanged(deal, action);
}

export const requestDcHandoff = asyncHandler(async (req: Request, res: Response) => {
  assertHandoffOn();
  const { deal, actor } = await loadDeal(req);
  const result = await saveDcHandoffRequest(deal, actor);
  const note = `DealersCloud entry requested by ${actor.name}`;
  await audit(result.deal, actor, 'dc_handoff_requested', note);
  ok(res, { dcHandoff: toDcHandoffDTO(result.deal.dcHandoff), entrySheet: result.entrySheet }, 'DealersCloud entry requested');
});

export const updateDcHandoff = asyncHandler(async (req: Request, res: Response) => {
  assertHandoffOn();
  const { deal, actor } = await loadDeal(req);
  const result = await saveDcHandoffStatus(deal, req.body || {}, actor);
  const status = result.dcHandoff.status;
  const note = status === 'entered'
    ? `DealersCloud entry marked entered by ${actor.name}`
    : `DealersCloud entry marked failed by ${actor.name}`;
  await audit(result.deal, actor, status === 'entered' ? 'dc_handoff_entered' : 'dc_handoff_failed', note);
  ok(res, {
    dcHandoff: toDcHandoffDTO(result.deal.dcHandoff),
    entrySheet: result.entrySheet,
    dealersCloud: dealersCloudDetailRef(result.deal.externalRefs),
  }, status === 'entered' ? 'DealersCloud entry saved' : 'DealersCloud entry marked failed');
});

export const listDcHandoffs = asyncHandler(async (req: Request, res: Response) => {
  assertHandoffOn();
  const actor = actorFromRequest(req);
  const status = parseHandoffListStatus(req.query.status);
  const handoffs = await listOrgHandoffs(actor.orgId, status);
  ok(res, { handoffs });
});

/** `{ id }` for /crm/deal-desk/n/:dealNumber. Same view check as opening the deal. */
export const getDealByNumber = asyncHandler(async (req: Request, res: Response) => {
  assertHandoffOn();
  const raw = String(req.params.dealNumber || '').trim();
  if (!/^\d+$/.test(raw)) throw new ApiError(404, 'Deal not found');
  const dealNumber = Number(raw);
  if (!Number.isSafeInteger(dealNumber) || dealNumber < 1) throw new ApiError(404, 'Deal not found');
  const ctx = await contextFromRequest(req);
  const deal = await DealDeskDeal.findOne({
    organizationId: new Types.ObjectId(ctx.actor.orgId),
    dealNumber,
  }).select('_id stage salesperson createdBy reviewer financeManager customer.leadId');
  if (!deal) throw new ApiError(404, 'Deal not found');
  await assertCanView(ctx.actor, ctx.roles, deal);
  ok(res, { id: String(deal._id) });
});
