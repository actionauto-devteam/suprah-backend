/**
 * Sold-vehicle reassignment, turn cars, and the customer cars link.
 * Mounted on /api/crm/deal-desk.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import DealDeskDeal from '../models/DealDeskDeal.model';
import { contextFromRequest, assertCanView } from '../services/dealDesk/access';
import { toDealDetail } from '../services/dealDesk/serialize';
import { vehicleSoldGuardEnabled, turnCarsEnabled, turnCarsCustomerLinkEnabled } from '../services/dealDesk/flags';
import { listReassignOptions, reassignDealVehicle } from '../services/dealDesk/vehicleSoldGuard';
import { getTurnCars, recalculateTurnCars, selectTurnCar } from '../services/dealDesk/turnCars';
import {
  canCreateTurnCarsLink,
  canSetTurnCarsLinkCredit,
  createTurnCarsLink,
  recordTurnCarsShare,
  revokeTurnCarsLink,
  sendTurnCarsText,
  TURN_CARS_SHARE_METHODS,
} from '../services/dealDesk/turnCarsLink';

const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

async function loadDeal(req: Request) {
  const id = String(req.params.id || '');
  if (!Types.ObjectId.isValid(id)) throw new ApiError(404, 'Deal not found');
  const ctx = await contextFromRequest(req);
  const deal = await DealDeskDeal.findOne({ _id: id, organizationId: ctx.actor.orgId });
  if (!deal) throw new ApiError(404, 'Deal not found');
  await assertCanView(ctx.actor, ctx.roles, deal);
  return { ...ctx, deal };
}

export const getReassignOptions = asyncHandler(async (req: Request, res: Response) => {
  if (!vehicleSoldGuardEnabled()) return ok(res, { enabled: false, options: [], total: 0, top: [] });
  const { deal } = await loadDeal(req);
  ok(res, { enabled: true, ...(await listReassignOptions(deal, req.query as any)) });
});

export const postReassignVehicle = asyncHandler(async (req: Request, res: Response) => {
  if (!vehicleSoldGuardEnabled()) throw new ApiError(409, 'Vehicle sold guard is turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!roles.isStaff && String(deal.salesperson?.id) !== actor.id && String(deal.createdBy?.id) !== actor.id) {
    throw new ApiError(403, 'You can’t reassign this deal’s vehicle.');
  }
  const body = z
    .object({
      stockNumber: z.string().trim().max(40).optional(),
      vehicleId: z.string().trim().max(40).optional(),
    })
    .parse(req.body || {});
  if (!body.stockNumber && !body.vehicleId) throw new ApiError(400, 'Send a stockNumber or vehicleId.');
  const updated = await reassignDealVehicle(deal, actor, body);
  ok(res, { deal: toDealDetail(updated) }, 'Vehicle reassigned');
});

export const getTurnCarsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal } = await loadDeal(req);
  ok(res, await getTurnCars(deal, req.query as any));
});

export const postTurnCarsRecalculate = asyncHandler(async (req: Request, res: Response) => {
  if (!turnCarsEnabled()) throw new ApiError(409, 'Turn cars are turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!roles.isStaff && String(deal.salesperson?.id) !== actor.id) throw new ApiError(403, 'You can’t recalculate turn cars on this deal.');
  const body = z
    .object({
      downPayment: z.number().finite().min(0).max(10_000_000).optional(),
      targetPayment: z.number().finite().min(0).max(100_000).optional(),
      tradeIn: z.record(z.string(), z.unknown()).optional(),
      coSigner: z.union([z.literal(true), z.record(z.string(), z.unknown())]).optional(),
    })
    .parse(req.body || {});
  const preview = String(req.query.preview || '') === 'true';
  ok(res, await recalculateTurnCars(deal, actor, body, preview), preview ? 'Turn cars preview' : 'Turn cars recalculated');
});

export const postTurnCarSelect = asyncHandler(async (req: Request, res: Response) => {
  if (!turnCarsEnabled()) throw new ApiError(409, 'Turn cars are turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!roles.isStaff && String(deal.salesperson?.id) !== actor.id) throw new ApiError(403, 'You can’t switch this deal’s vehicle.');
  const body = z
    .object({
      vehicleId: z.string().trim().min(1),
      source: z.enum(['staff', 'customer_pick']).optional(),
    })
    .parse(req.body || {});
  const source = body.source === 'customer_pick' || (deal as any).customerPick?.vehicleId === body.vehicleId ? 'customer_pick' : 'staff';
  const updated = await selectTurnCar(deal, actor, body.vehicleId, source);
  ok(res, { deal: toDealDetail(updated) }, 'Turn car selected');
});

export const postTurnCarsLink = asyncHandler(async (req: Request, res: Response) => {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!canCreateTurnCarsLink(deal, actor, roles)) {
    throw new ApiError(403, 'Only the deal’s salesperson, Finance Manager, a manager, or an admin can create a customer cars link.');
  }
  const body = z
    .object({
      showRates: z.boolean().optional(),
      showCreditDetails: z.boolean().optional(),
    })
    .parse(req.body || {});
  const allowCreditToggles = canSetTurnCarsLinkCredit(roles);
  ok(res, await createTurnCarsLink(deal, actor, body, { allowCreditToggles }), 'Customer cars link created', 201);
});

export const deleteTurnCarsLink = asyncHandler(async (req: Request, res: Response) => {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!canCreateTurnCarsLink(deal, actor, roles)) {
    throw new ApiError(403, 'Only the deal’s salesperson, Finance Manager, a manager, or an admin can revoke a customer cars link.');
  }
  ok(res, await revokeTurnCarsLink(deal, actor), 'Customer cars link revoked');
});

export const postTurnCarsText = asyncHandler(async (req: Request, res: Response) => {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!canCreateTurnCarsLink(deal, actor, roles)) {
    throw new ApiError(403, 'Only the deal’s salesperson, Finance Manager, a manager, or an admin can text the customer cars link.');
  }
  const body = z.object({ template: z.enum(['default', 'updated']).optional() }).parse(req.body || {});
  ok(res, await sendTurnCarsText(deal, actor, { allowCreditToggles: canSetTurnCarsLinkCredit(roles), template: body.template }), 'Cars link texted');
});

export const postTurnCarsLinkShared = asyncHandler(async (req: Request, res: Response) => {
  if (!turnCarsCustomerLinkEnabled()) throw new ApiError(409, 'Customer turn-car links are turned off.');
  const { deal, actor, roles } = await loadDeal(req);
  if (!canCreateTurnCarsLink(deal, actor, roles)) {
    throw new ApiError(403, 'Only the deal’s salesperson, Finance Manager, a manager, or an admin can record a cars-link share.');
  }
  const body = z.object({ method: z.enum(TURN_CARS_SHARE_METHODS) }).parse(req.body || {});
  ok(res, await recordTurnCarsShare(deal, actor, body.method), 'Share recorded');
});
