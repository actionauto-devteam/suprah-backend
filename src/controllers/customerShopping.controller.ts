import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { loadSettings } from '../services/shopping/settings';
import {
  buildShoppingStatus,
  confirmMileage,
  saveCustomerLoanInputs,
  selectTradeVehicle,
} from '../services/shopping/profile';
import { estimateForVehicle, getShoppingVehicle, listShoppingInventory } from '../services/shopping/inventory';
import { expressShoppingInterest } from '../services/shopping/interest';
import { missingRequiredSettings } from '../services/shopping/settings';

function requireCustomer(req: Request) {
  const user = req.user;
  if (!user) throw new ApiError(401, 'Please sign in to continue.');
  if (user.role !== 'customer') throw new ApiError(403, 'Payment-difference shopping is for customer accounts.');
  const organizationId = user.organizationId?.toString() || req.orgId;
  if (!organizationId) throw new ApiError(403, 'Join your dealership before using payment-difference shopping.');
  return { user, organizationId, userId: String(user._id) };
}

async function requireEnabledSettings(organizationId: string) {
  const settings = await loadSettings(organizationId);
  if (!settings?.enabled) throw new ApiError(409, 'Payment-difference shopping is off for this dealership.');
  if (missingRequiredSettings(settings).length) {
    throw new ApiError(409, 'Payment-difference shopping is not fully configured for this dealership.');
  }
  return settings;
}

export const getShoppingStatus = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId } = requireCustomer(req);
  const settings = await loadSettings(organizationId);
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  res.json(new ApiResponse(200, status, 'Shopping status'));
});

export const putTradeVehicle = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId } = requireCustomer(req);
  await requireEnabledSettings(organizationId);
  await selectTradeVehicle({ organizationId, userId, ownedVehicleId: String(req.body?.ownedVehicleId || '') });
  const settings = await loadSettings(organizationId);
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  res.json(new ApiResponse(200, status, 'Trade vehicle saved'));
});

export const postMileageConfirmation = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId, user } = requireCustomer(req);
  const settings = await requireEnabledSettings(organizationId);
  await confirmMileage({
    organizationId,
    userId,
    actorId: userId,
    actorRole: 'customer',
    miles: req.body?.miles,
    settings,
  });
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  res.json(new ApiResponse(200, status, 'Mileage confirmed'));
});

export const putLoanInputs = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId } = requireCustomer(req);
  const settings = await requireEnabledSettings(organizationId);
  await saveCustomerLoanInputs({
    organizationId,
    userId,
    currentMonthlyPayment: req.body?.currentMonthlyPayment,
    payoffAmount: req.body?.payoffAmount,
    paidOff: req.body?.paidOff,
  });
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  res.json(new ApiResponse(200, status, 'Loan inputs saved'));
});

export const getShoppingInventory = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId } = requireCustomer(req);
  const settings = await requireEnabledSettings(organizationId);
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  const inventory = await listShoppingInventory({
    organizationId,
    userId,
    settings,
    query: req.query as Record<string, unknown>,
  });
  res.json(
    new ApiResponse(
      200,
      {
        state: status.state,
        estimatePendingInspection: true,
        hideStickerPrice: true,
        ...inventory,
      },
      'Shopping inventory',
    ),
  );
});

export const getShoppingVehicleDetail = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId } = requireCustomer(req);
  const settings = await requireEnabledSettings(organizationId);
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  const vehicle = await getShoppingVehicle({ organizationId, vehicleId: req.params.vehicleId });
  const detail = await estimateForVehicle({ organizationId, userId, settings, vehicle });
  res.json(
    new ApiResponse(
      200,
      {
        state: status.state,
        estimatePendingInspection: true,
        hideStickerPrice: true,
        vehicle: detail.vehicle,
      },
      'Shopping vehicle',
    ),
  );
});

export const postShoppingInterest = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, userId, user } = requireCustomer(req);
  const settings = await requireEnabledSettings(organizationId);
  const status = await buildShoppingStatus({ organizationId, userId, settings });
  const vehicle = await getShoppingVehicle({ organizationId, vehicleId: req.params.vehicleId });
  const detail = await estimateForVehicle({ organizationId, userId, settings, vehicle });
  const result = await expressShoppingInterest({
    organizationId,
    user,
    vehicle,
    comments: typeof req.body?.comments === 'string' ? req.body.comments : '',
    ownedVehicleId: detail.profile?.ownedVehicleId ? String(detail.profile.ownedVehicleId) : null,
    estimate: {
      paymentDifference: detail.estimate?.paymentDifference ?? null,
      estimatedNewPayment: detail.estimate?.estimatedNewPayment ?? null,
      currentMonthlyPayment: detail.profile?.currentMonthlyPayment ?? null,
      termMonths: settings.standardTermMonths,
      assumedAprPercent: settings.assumedAprPercent,
      payoffEstimated: Boolean(detail.profile?.payoffEstimated),
      paymentEstimated: Boolean(detail.profile?.paymentEstimated),
      valuationSource: detail.valuation?.source ?? null,
      valuationGrade: detail.valuation?.grade ?? null,
      valuationAsOf: detail.valuation?.asOf ?? null,
      mileageConfirmed: detail.profile?.mileageConfirmation?.miles ?? null,
    },
  });
  res.status(201).json(new ApiResponse(201, { ...result, state: status.state }, result.message));
});
