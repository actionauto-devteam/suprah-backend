import mongoose from 'mongoose';
import { CustomerShoppingProfile } from '../../models/CustomerShoppingProfile.model';
import { OwnedVehicle } from '../../models/OwnedVehicle.model';
import { ShoppingInterest } from '../../models/ShoppingInterest.model';
import { TradeValuation } from '../../models/TradeValuation.model';
import User from '../../models/User.model';
import Vehicle from '../../models/Vehicle.model';
import { ValuationRequest } from '../../models/ValuationRequest.model';
import { mileageMovedBeyondTolerance } from './calc';
import { mileageConfirmationFresh } from './mileage';
import { missingRequiredSettings, ShoppingSettingsRecord } from './settings';
import { usableValuation, valuationIsFresh } from './valuation';

export type StaffValuationReason = 'new' | 'expired' | 'mileage_changed' | 'held' | 'rejected' | null;

export interface StaffCustomerRef {
  userId: string;
  name: string;
  email: string;
}

export interface StaffTradeVehicle {
  ownedVehicleId: string;
  year: string;
  make: string;
  model: string;
  trim: string;
  vin: string;
}

export interface StaffShoppingCustomerItem {
  userId: string;
  name: string;
  email: string;
  state: string;
  tradeVehicle: StaffTradeVehicle | null;
  mileage: { miles: number; confirmedAt: string } | null;
  valuation: { value: number; source: string; asOf: string } | null;
  reason: StaffValuationReason;
  requestedAt: string | null;
}

function orgObjectId(organizationId: string) {
  return mongoose.isValidObjectId(organizationId) ? new mongoose.Types.ObjectId(organizationId) : organizationId;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function staffListPaging(page: unknown, limit: unknown) {
  const pageNum = Math.max(1, Math.floor(Number(page) || 1));
  const requested = Math.floor(Number(limit) || 25);
  const limitNum = Math.min(100, Math.max(1, requested));
  return { pageNum, limitNum, skip: (pageNum - 1) * limitNum };
}

export function toStaffTradeVehicle(vehicle: {
  _id?: unknown;
  year?: unknown;
  make?: unknown;
  model?: unknown;
  trim?: unknown;
  vin?: unknown;
} | null): StaffTradeVehicle | null {
  if (!vehicle?._id) return null;
  return {
    ownedVehicleId: String(vehicle._id),
    year: String(vehicle.year || ''),
    make: String(vehicle.make || ''),
    model: String(vehicle.model || ''),
    trim: String(vehicle.trim || ''),
    vin: String(vehicle.vin || ''),
  };
}

export function valuationNeedReason(input: {
  held: boolean;
  rejected: boolean;
  active: { asOf: Date; mileageBasis: number; grade: number; source: string; status: string; value: number } | null;
  confirmedMileage: number | null;
  settings: ShoppingSettingsRecord | null;
  now: Date;
}): StaffValuationReason {
  if (input.held) return 'held';
  if (input.rejected && !input.active) return 'rejected';
  if (!input.active) return 'new';
  if (!input.settings || input.confirmedMileage == null) return 'new';
  if (!valuationIsFresh(input.active.asOf, Number(input.settings.valuationMaxAgeDays), input.now)) return 'expired';
  if (
    mileageMovedBeyondTolerance(
      input.active.mileageBasis,
      input.confirmedMileage,
      Number(input.settings.mileageToleranceMiles),
    )
  ) {
    return 'mileage_changed';
  }
  if (input.rejected) return 'rejected';
  return null;
}

function shoppingState(input: {
  settings: ShoppingSettingsRecord | null;
  profile: {
    ownedVehicleId?: unknown;
    mileageConfirmation?: { miles: number; confirmedAt: Date } | null;
    currentMonthlyPayment?: number | null;
    payoffAmount?: number | null;
  };
  vehicle: unknown;
  held: boolean;
  active: { value: number; asOf: Date; mileageBasis: number; grade: number; source: string; status: string } | null;
  now: Date;
}): string {
  const missing = missingRequiredSettings(input.settings);
  if (!input.settings?.enabled) return 'feature_off';
  if (missing.length) return 'settings_incomplete';
  if (!input.profile.ownedVehicleId || !input.vehicle) return 'no_trade_vehicle';
  const confirmation = input.profile.mileageConfirmation;
  const fresh = confirmation
    ? mileageConfirmationFresh(confirmation.confirmedAt, Number(input.settings.mileageConfirmationMaxAgeDays), input.now)
    : false;
  if (!confirmation || !fresh) return 'mileage_required';
  if (input.profile.currentMonthlyPayment == null || input.profile.payoffAmount == null) return 'loan_inputs_required';
  if (
    input.active &&
    usableValuation({
      valuation: input.active,
      confirmedMileage: confirmation.miles,
      settings: input.settings,
      now: input.now,
    })
  ) {
    return 'ready';
  }
  return input.held ? 'valuation_held' : 'valuation_pending';
}

async function loadOrgCustomers(organizationId: string, userIds: unknown[]) {
  if (!userIds.length) return new Map<string, { name: string; email: string }>();
  const users = await User.find({
    _id: { $in: userIds },
    role: 'customer',
    organizationId: orgObjectId(organizationId),
  })
    .select('name email organizationId')
    .lean();
  const map = new Map<string, { name: string; email: string }>();
  for (const user of users) {
    if (!user.organizationId) continue;
    if (String(user.organizationId) !== String(organizationId)) continue;
    map.set(String(user._id), { name: user.name || '', email: user.email || '' });
  }
  return map;
}

export async function listStaffShoppingCustomers(input: {
  organizationId: string;
  settings: ShoppingSettingsRecord | null;
  scope?: unknown;
  q?: unknown;
  page?: unknown;
  limit?: unknown;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const scope = String(input.scope || 'needs_valuation') === 'all' ? 'all' : 'needs_valuation';
  const { pageNum, limitNum, skip } = staffListPaging(input.page, input.limit);
  const profiles = await CustomerShoppingProfile.find({ organizationId: orgObjectId(input.organizationId) })
    .sort({ updatedAt: -1 })
    .lean();
  const customers = await loadOrgCustomers(
    input.organizationId,
    profiles.map((profile) => profile.userId),
  );

  const ownedIds = profiles.map((profile) => profile.ownedVehicleId).filter(Boolean);
  const vehicles = ownedIds.length
    ? await OwnedVehicle.find({ _id: { $in: ownedIds } }).lean()
    : [];
  const vehicleById = new Map(vehicles.map((vehicle) => [String(vehicle._id), vehicle]));

  const items: StaffShoppingCustomerItem[] = [];
  for (const profile of profiles) {
    const customer = customers.get(String(profile.userId));
    if (!customer) continue;
    const vehicle = profile.ownedVehicleId ? vehicleById.get(String(profile.ownedVehicleId)) || null : null;
    if (vehicle && String(vehicle.userId) !== String(profile.userId)) continue;

    const [held, active, rejected, request] = await Promise.all([
      TradeValuation.findOne({
        organizationId: orgObjectId(input.organizationId),
        ownedVehicleId: profile.ownedVehicleId,
        status: 'held',
      })
        .sort({ createdAt: -1 })
        .lean(),
      profile.ownedVehicleId
        ? TradeValuation.findOne({
            organizationId: orgObjectId(input.organizationId),
            ownedVehicleId: profile.ownedVehicleId,
            status: 'active',
          })
            .sort({ createdAt: -1 })
            .lean()
        : null,
      profile.ownedVehicleId
        ? TradeValuation.findOne({
            organizationId: orgObjectId(input.organizationId),
            ownedVehicleId: profile.ownedVehicleId,
            status: 'rejected',
          })
            .sort({ createdAt: -1 })
            .lean()
        : null,
      profile.ownedVehicleId
        ? ValuationRequest.findOne({
            organizationId: orgObjectId(input.organizationId),
            ownedVehicleId: profile.ownedVehicleId,
            status: { $in: ['queued', 'held'] },
          })
            .sort({ createdAt: -1 })
            .lean()
        : null,
    ]);

    const state = shoppingState({
      settings: input.settings,
      profile,
      vehicle,
      held: Boolean(held),
      active,
      now,
    });
    if (scope === 'needs_valuation' && state !== 'valuation_pending' && state !== 'valuation_held') continue;

    const confirmation = profile.mileageConfirmation;
    const reason =
      state === 'valuation_pending' || state === 'valuation_held'
        ? valuationNeedReason({
            held: Boolean(held),
            rejected: Boolean(rejected),
            active,
            confirmedMileage: confirmation?.miles ?? null,
            settings: input.settings,
            now,
          })
        : null;

    const item: StaffShoppingCustomerItem = {
      userId: String(profile.userId),
      name: customer.name,
      email: customer.email,
      state,
      tradeVehicle: toStaffTradeVehicle(vehicle),
      mileage: confirmation
        ? { miles: confirmation.miles, confirmedAt: new Date(confirmation.confirmedAt).toISOString() }
        : null,
      valuation: active
        ? { value: active.value, source: active.source, asOf: new Date(active.asOf).toISOString() }
        : null,
      reason,
      requestedAt: request?.createdAt ? new Date(request.createdAt).toISOString() : null,
    };

    const q = String(input.q || '').trim().toLowerCase();
    if (q) {
      const haystack = [item.name, item.email, item.tradeVehicle?.vin, item.tradeVehicle?.make, item.tradeVehicle?.model]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q) && !new RegExp(escapeRegex(q), 'i').test(haystack)) continue;
    }
    items.push(item);
  }

  const total = items.length;
  return {
    customers: items.slice(skip, skip + limitNum),
    total,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    },
  };
}

export async function listHeldValuationsForStaff(organizationId: string) {
  const rows = await TradeValuation.find({
    organizationId: orgObjectId(organizationId),
    status: 'held',
  })
    .sort({ createdAt: -1 })
    .lean();
  const customers = await loadOrgCustomers(
    organizationId,
    rows.map((row) => row.userId),
  );
  const vehicles = rows.length
    ? await OwnedVehicle.find({ _id: { $in: rows.map((row) => row.ownedVehicleId) } }).lean()
    : [];
  const vehicleById = new Map(vehicles.map((vehicle) => [String(vehicle._id), vehicle]));

  const items = [];
  for (const row of rows) {
    const customer = customers.get(String(row.userId));
    if (!customer) continue;
    const previous = await TradeValuation.findOne({
      organizationId: orgObjectId(organizationId),
      ownedVehicleId: row.ownedVehicleId,
      status: { $in: ['active', 'superseded'] },
      createdAt: { $lt: row.createdAt },
    })
      .sort({ createdAt: -1 })
      .lean();
    items.push({
      id: String(row._id),
      userId: String(row.userId),
      ownedVehicleId: String(row.ownedVehicleId),
      source: row.source,
      grade: row.grade,
      value: row.value,
      asOf: row.asOf,
      mileageBasis: row.mileageBasis,
      holdReason: row.holdReason,
      lookupId: row.lookupId,
      previousValue: previous ? previous.value : null,
      customer: { userId: String(row.userId), name: customer.name, email: customer.email },
      tradeVehicle: toStaffTradeVehicle(vehicleById.get(String(row.ownedVehicleId)) || null),
    });
  }
  return items;
}

export async function listShoppingInterestsForStaff(organizationId: string) {
  const rows = await ShoppingInterest.find({ organizationId: orgObjectId(organizationId) })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const customers = await loadOrgCustomers(
    organizationId,
    rows.map((row) => row.userId),
  );
  const ownedIds = rows.map((row) => row.ownedVehicleId).filter(Boolean);
  const listingIds = rows.map((row) => row.vehicleId).filter(Boolean);
  const [owned, listings] = await Promise.all([
    ownedIds.length ? OwnedVehicle.find({ _id: { $in: ownedIds } }).lean() : [],
    listingIds.length
      ? Vehicle.find({ _id: { $in: listingIds }, organizationId }).select('year make modelName trim stockNumber organizationId').lean()
      : [],
  ]);
  const ownedById = new Map(owned.map((vehicle) => [String(vehicle._id), vehicle]));
  const listingById = new Map(
    listings
      .filter((vehicle) => String(vehicle.organizationId) === String(organizationId))
      .map((vehicle) => [String(vehicle._id), vehicle]),
  );

  return rows
    .filter((row) => customers.has(String(row.userId)))
    .map((row) => {
      const customer = customers.get(String(row.userId))!;
      const listing = listingById.get(String(row.vehicleId));
      return {
        id: String(row._id),
        userId: String(row.userId),
        vehicleId: String(row.vehicleId),
        comments: row.comments,
        paymentDifference: row.estimate?.paymentDifference ?? null,
        currentMonthlyPayment: row.estimate?.currentMonthlyPayment ?? null,
        estimatedNewPayment: row.estimate?.estimatedNewPayment ?? null,
        termMonths: row.estimate?.termMonths ?? null,
        payoffEstimated: Boolean(row.estimate?.payoffEstimated),
        paymentEstimated: Boolean(row.estimate?.paymentEstimated),
        valuationSource: row.estimate?.valuationSource ?? null,
        valuationGrade: row.estimate?.valuationGrade ?? null,
        mileageConfirmed: row.estimate?.mileageConfirmed ?? null,
        leadSubmitted: row.leadSubmitted,
        createdAt: row.createdAt,
        customer: { userId: String(row.userId), name: customer.name, email: customer.email },
        tradeVehicle: toStaffTradeVehicle(
          row.ownedVehicleId ? ownedById.get(String(row.ownedVehicleId)) || null : null,
        ),
        listing: listing
          ? {
              vehicleId: String(listing._id),
              year: listing.year,
              make: listing.make,
              model: listing.modelName,
              trim: listing.trim || '',
              stockNumber: listing.stockNumber || '',
            }
          : {
              vehicleId: String(row.vehicleId),
              year: '',
              make: '',
              model: '',
              trim: '',
              stockNumber: '',
            },
      };
    });
}
