/**
 * The Subscription page (2026-11-27): any of the dealership's staff can see
 * its plan; only its owner and admins buy, change or cancel it, or update the
 * card. Suprah's super admins set plans by hand in Admin instead. The
 * dealership always comes from the signed-in account, never from the request.
 */
import { Request, Response } from 'express';
import Organization from '../models/Organization.model';
import { IUser } from '../models/User.model';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  canManagePlan,
  cardUpdateLink,
  changePlan,
  clearPlanBuyingCache,
  getPlanView,
  leavePlanCheckout,
  planCheckoutResult,
  previewPlanChange,
  savePlanBuying,
  savedPlanBuyingOpen,
  startPlanCheckout,
} from '../services/planBilling.service';
import { planAccess, planLimitsStart, savePlanLimitsStart } from '../services/planLimits.service';
import { planListingsFor } from '../services/planListings.service';

const managerCheck = (req: Request) => (org: { ownerId?: unknown }) => canManagePlan(req.user as IUser, req.orgRole, org);

async function requirePlanManager(req: Request): Promise<IUser> {
  const user = req.user as IUser;
  if (user?.role === 'super_admin') {
    throw new ApiError(403, "Suprah super admins set a dealership's plan in Admin, Organizations. The dealership owner or its admins buy plans here.");
  }
  const org = await Organization.findById(req.orgId).select('ownerId').lean();
  if (!org) throw new ApiError(404, "Your dealership couldn't be found.");
  if (!canManagePlan(user, req.orgRole, org)) {
    throw new ApiError(403, "Only your dealership owner and admins can change its plan.");
  }
  return user;
}

const planNow = (req: Request) => getPlanView(req.orgId, managerCheck(req));

/** GET /api/payments/plan */
export const getPlan = asyncHandler(async (req: Request, res: Response) => {
  res.json(new ApiResponse(200, await planNow(req), 'Plan'));
});

/**
 * GET /api/payments/plan/access : whether plan limits apply and which features
 * this dealership's plan doesn't include (the website locks those screens).
 * Any staff member; the server checks every request again either way.
 */
export const getPlanAccess = asyncHandler(async (req: Request, res: Response) => {
  if (!req.orgId || req.orgId === 'global') {
    return res.json(new ApiResponse(200, { active: false, startsAt: null, tier: null, locked: [] }, 'Plan access'));
  }
  res.json(new ApiResponse(200, await planAccess(String(req.orgId)), 'Plan access'));
});

/**
 * GET /api/payments/plan/listings : when the plan's listing cap hides some of
 * the dealership's cars from Shop, how many show and which (Inventory, staff).
 */
export const getPlanListings = asyncHandler(async (req: Request, res: Response) => {
  if (!req.orgId || req.orgId === 'global') return res.json(new ApiResponse(200, { capped: null }, 'Plan listings'));
  res.json(new ApiResponse(200, { capped: await planListingsFor(String(req.orgId)) }, 'Plan listings'));
});

/** GET /api/admin/plan-limits : the day plan limits start (super admins). */
export const getPlanLimitsForAdmin = asyncHandler(async (_req: Request, res: Response) => {
  const startsAt = await planLimitsStart();
  res.json(new ApiResponse(200, { startsAt: startsAt ? startsAt.toISOString() : null }, 'Plan limits'));
});

/** PUT /api/admin/plan-limits { day: "YYYY-MM-DD" | null } : set or clear the start day (super admins). */
export const updatePlanLimitsForAdmin = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as IUser;
  const startsAt = await savePlanLimitsStart(req.body?.day ?? null, String(user?._id ?? ''));
  res.json(
    new ApiResponse(
      200,
      { startsAt: startsAt ? startsAt.toISOString() : null },
      startsAt ? 'Plan limits start date saved; dealerships are being told' : 'Plan limits switched off',
    ),
  );
});

/** GET /api/payments/plan/preview?tier= : what an upgrade charges today. */
export const previewPlan = asyncHandler(async (req: Request, res: Response) => {
  await requirePlanManager(req);
  res.json(new ApiResponse(200, await previewPlanChange(req.orgId, req.query.tier), 'Plan change preview'));
});

/** POST /api/payments/plan/checkout { tier } : Stripe's payment page for a new card plan. */
export const startCheckout = asyncHandler(async (req: Request, res: Response) => {
  const user = await requirePlanManager(req);
  const { url } = await startPlanCheckout(req.orgId, req.body?.tier, { _id: user._id, email: user.email });
  res.json(new ApiResponse(200, { url }, 'Payment page ready'));
});

/** GET /api/payments/plan/checkout/:sessionId : paid, processing or not paid, after Stripe's page. */
export const checkoutResult = asyncHandler(async (req: Request, res: Response) => {
  await requirePlanManager(req);
  const result = await planCheckoutResult(req.orgId, req.params.sessionId);
  res.json(new ApiResponse(200, { result, plan: await planNow(req) }, 'Payment result'));
});

/** POST /api/payments/plan/checkout-leave : back from Stripe's page without paying. */
export const leaveCheckout = asyncHandler(async (req: Request, res: Response) => {
  await requirePlanManager(req);
  const result = await leavePlanCheckout(req.orgId);
  res.json(new ApiResponse(200, { result, plan: await planNow(req) }, 'Payment result'));
});

/** POST /api/payments/plan/change { tier } : upgrade now, a smaller plan later, or keep the current one. */
export const change = asyncHandler(async (req: Request, res: Response) => {
  const user = await requirePlanManager(req);
  const result = await changePlan(req.orgId, req.body?.tier, String(user._id));
  res.json(new ApiResponse(200, { change: result, plan: await planNow(req) }, 'Plan updated'));
});

/** POST /api/payments/plan/cancel : the plan ends with the paid month, then Suprah Go. */
export const cancel = asyncHandler(async (req: Request, res: Response) => {
  const user = await requirePlanManager(req);
  const result = await changePlan(req.orgId, 'suprah_go', String(user._id));
  res.json(new ApiResponse(200, { change: result, plan: await planNow(req) }, 'Plan cancelled'));
});

/** POST /api/payments/plan/card : Stripe's secure page to update the card. */
export const cardLink = asyncHandler(async (req: Request, res: Response) => {
  await requirePlanManager(req);
  res.json(new ApiResponse(200, { url: await cardUpdateLink(req.orgId) }, 'Card page ready'));
});

/** GET /api/admin/plan-buying : the saved switch, read fresh (super admins). */
export const getPlanBuyingForAdmin = asyncHandler(async (_req: Request, res: Response) => {
  clearPlanBuyingCache();
  res.json(new ApiResponse(200, { open: await savedPlanBuyingOpen() }, 'Online plan buying'));
});

/** PUT /api/admin/plan-buying { open: true | false } : turn online plan buying on or off (super admins). */
export const updatePlanBuyingForAdmin = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as IUser;
  const open = await savePlanBuying(req.body?.open, String(user?._id ?? ''));
  res.json(new ApiResponse(200, { open }, open ? 'Online plan buying is on' : 'Online plan buying is off'));
});
