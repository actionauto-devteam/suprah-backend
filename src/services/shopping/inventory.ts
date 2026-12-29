import Vehicle from '../../models/Vehicle.model';
import { ShoppingSettingsRecord } from './settings';
import { isOnMarketplace, MARKETPLACE_VEHICLE_FILTER } from '../../utils/marketplaceVehicle';
import { planShowsCheck, withPlanListings } from '../planListings.service';
import {
  containsText,
  exactText,
  marketplacePaging,
  marketplaceSearchClause,
  marketplaceSort,
  queryNumber,
} from '../marketplaceQuery';
import { estimatePaymentDifference } from './calc';
import { CustomerShoppingProfile } from '../../models/CustomerShoppingProfile.model';
import { findActiveValuation, usableValuation } from './valuation';
import { ApiError } from '../../utils/ApiError';

function customerSafeVehicle(vehicle: any) {
  const images = Array.isArray(vehicle.images) ? vehicle.images.filter(Boolean) : [];
  return {
    id: String(vehicle._id),
    vin: vehicle.vin,
    year: vehicle.year,
    make: vehicle.make,
    model: vehicle.modelName,
    trim: vehicle.trim || '',
    color: vehicle.exteriorColor || '',
    stockNumber: vehicle.stockNumber || '',
    mileage: vehicle.mileage || 0,
    transmission: vehicle.transmission || '',
    fuelType: vehicle.fuelType || '',
    location: vehicle.dealerCity
      ? `${vehicle.dealerCity}${vehicle.dealerState ? ', ' + vehicle.dealerState : ''}`
      : '',
    image: images[0] || '',
    images,
    bodyStyle: vehicle.bodyStyle || '',
  };
}

export async function listShoppingInventory(input: {
  organizationId: string;
  userId: string;
  settings: ShoppingSettingsRecord;
  query: Record<string, unknown>;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const profile = await CustomerShoppingProfile.findOne({
    organizationId: input.organizationId,
    userId: input.userId,
  });
  const confirmation = profile?.mileageConfirmation;
  const active =
    profile?.ownedVehicleId != null
      ? await findActiveValuation(input.organizationId, String(profile.ownedVehicleId))
      : null;
  const ready =
    Boolean(confirmation) &&
    profile?.currentMonthlyPayment != null &&
    profile?.payoffAmount != null &&
    usableValuation({
      valuation: active,
      confirmedMileage: confirmation!.miles,
      settings: input.settings,
      now,
    });

  const filter: Record<string, unknown> = {
    organizationId: input.organizationId,
    isDeleted: false,
    ...MARKETPLACE_VEHICLE_FILTER,
  };
  const and: Record<string, unknown>[] = [];
  const makeMatch = exactText(input.query.make);
  if (makeMatch) filter.make = makeMatch;
  const modelMatch = exactText(input.query.model);
  if (modelMatch) filter.modelName = modelMatch;
  const yearNumber = queryNumber(input.query.year);
  if (yearNumber !== undefined) filter.year = yearNumber;
  const bodyStyleMatch = containsText(input.query.bodyStyle);
  if (bodyStyleMatch) filter.bodyStyle = bodyStyleMatch;
  const searchClause = marketplaceSearchClause(input.query.search || input.query.q);
  if (searchClause) and.push(searchClause);
  if (and.length) filter.$and = and;

  const scoped = await withPlanListings(filter);
  const { sort } = marketplaceSort(input.query.sortBy, input.query.sortOrder);
  const { pageNum, limitNum, skip } = marketplacePaging(input.query.page, input.query.limit);
  const [vehicles, total] = await Promise.all([
    Vehicle.find(scoped).sort(sort).skip(skip).limit(limitNum).lean(),
    Vehicle.countDocuments(scoped),
  ]);

  const items = vehicles.map((vehicle) => {
    const card = customerSafeVehicle(vehicle);
    if (!ready || !active || profile?.currentMonthlyPayment == null || profile.payoffAmount == null) {
      return { ...card, paymentDifference: null, estimateAvailable: false };
    }
    const estimate = estimatePaymentDifference({
      salePrice: Number(vehicle.price) || 0,
      docFee: Number(input.settings.docFee),
      otherFees: Number(input.settings.otherFees),
      taxRatePercent: Number(input.settings.taxRatePercent),
      taxTradeCredit: Boolean(input.settings.taxTradeCredit),
      tradeAllowance: active.value,
      tradePayoff: profile.payoffAmount,
      assumedAprPercent: Number(input.settings.assumedAprPercent),
      standardTermMonths: Number(input.settings.standardTermMonths),
      currentMonthlyPayment: profile.currentMonthlyPayment,
    });
    return {
      ...card,
      estimateAvailable: true,
      paymentDifference: estimate.paymentDifference,
      paymentDifferenceLabel: formatDifference(estimate.paymentDifference),
    };
  });

  return {
    vehicles: items,
    total,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    },
  };
}

export function formatDifference(amount: number): string {
  const rounded = Math.round(amount);
  if (rounded > 0) return `+$${rounded}/mo`;
  if (rounded < 0) return `-$${Math.abs(rounded)}/mo`;
  return '$0/mo';
}

export async function getShoppingVehicle(input: {
  organizationId: string;
  vehicleId: string;
}) {
  const vehicle = await Vehicle.findOne({
    _id: input.vehicleId,
    organizationId: input.organizationId,
    isDeleted: false,
    ...MARKETPLACE_VEHICLE_FILTER,
  }).lean();
  if (!vehicle || !isOnMarketplace(vehicle) || !(await planShowsCheck())(vehicle)) {
    throw new ApiError(404, 'Vehicle not found');
  }
  return vehicle;
}

export async function estimateForVehicle(input: {
  organizationId: string;
  userId: string;
  settings: ShoppingSettingsRecord;
  vehicle: any;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const profile = await CustomerShoppingProfile.findOne({
    organizationId: input.organizationId,
    userId: input.userId,
  });
  const confirmation = profile?.mileageConfirmation;
  const active =
    profile?.ownedVehicleId != null
      ? await findActiveValuation(input.organizationId, String(profile.ownedVehicleId))
      : null;
  const ready =
    Boolean(confirmation) &&
    profile?.currentMonthlyPayment != null &&
    profile?.payoffAmount != null &&
    usableValuation({
      valuation: active,
      confirmedMileage: confirmation!.miles,
      settings: input.settings,
      now,
    });
  const card = customerSafeVehicle(input.vehicle);
  if (!ready || !active || !profile) {
    return {
      vehicle: { ...card, paymentDifference: null, estimateAvailable: false },
      estimate: null,
      profile,
      valuation: active,
    };
  }
  const estimate = estimatePaymentDifference({
    salePrice: Number(input.vehicle.price) || 0,
    docFee: Number(input.settings.docFee),
    otherFees: Number(input.settings.otherFees),
    taxRatePercent: Number(input.settings.taxRatePercent),
    taxTradeCredit: Boolean(input.settings.taxTradeCredit),
    tradeAllowance: active.value,
    tradePayoff: profile.payoffAmount!,
    assumedAprPercent: Number(input.settings.assumedAprPercent),
    standardTermMonths: Number(input.settings.standardTermMonths),
    currentMonthlyPayment: profile.currentMonthlyPayment!,
  });
  return {
    vehicle: {
      ...card,
      estimateAvailable: true,
      paymentDifference: estimate.paymentDifference,
      paymentDifferenceLabel: formatDifference(estimate.paymentDifference),
    },
    estimate,
    profile,
    valuation: active,
  };
}
