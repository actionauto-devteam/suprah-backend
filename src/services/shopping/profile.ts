import mongoose from 'mongoose';
import { CustomerShoppingProfile } from '../../models/CustomerShoppingProfile.model';
import { OwnedVehicle } from '../../models/OwnedVehicle.model';
import { ShoppingSettingsRecord } from './settings';
import { ApiError } from '../../utils/ApiError';
import { writeShoppingAudit } from './audit';
import { resolveLinkedDealLoanInputs } from './loanInputs';
import { checkMileageConfirmation, mileageConfirmationFresh, parseMileage } from './mileage';
import { missingRequiredSettings } from './settings';
import {
  ensureValuationRequestIfNeeded,
  findActiveValuation,
  findHeldValuation,
  usableValuation,
} from './valuation';

export type ShoppingState =
  | 'feature_off'
  | 'settings_incomplete'
  | 'no_trade_vehicle'
  | 'mileage_required'
  | 'loan_inputs_required'
  | 'valuation_pending'
  | 'valuation_held'
  | 'ready';

export interface ShoppingStatus {
  state: ShoppingState;
  featureEnabled: boolean;
  estimatePendingInspection: true;
  tradeVehicle: null | {
    id: string;
    vin: string;
    year: string;
    make: string;
    model: string;
    trim: string;
    lastKnownMileage: number;
  };
  mileage: null | {
    confirmedMiles: number;
    confirmedAt: string;
    confirmedByRole: 'customer' | 'staff';
    expiresAt: string | null;
    implausibleJump: boolean;
    fresh: boolean;
  };
  loan: null | {
    currentMonthlyPayment: number;
    payoffAmount: number;
    paidOff: boolean;
    source: string;
    paymentEstimated: boolean;
    payoffEstimated: boolean;
  };
  assumptions: null | {
    termMonths: number;
    assumedAprPercent: number;
  };
}

function orgObjectId(organizationId: string) {
  return mongoose.isValidObjectId(organizationId) ? new mongoose.Types.ObjectId(organizationId) : organizationId;
}

export async function getOrCreateProfile(organizationId: string, userId: string) {
  const existing = await CustomerShoppingProfile.findOne({ organizationId, userId });
  if (existing) return existing;
  return CustomerShoppingProfile.create({ organizationId, userId });
}

export async function loadOwnedTradeVehicle(userId: string, ownedVehicleId: string | null | undefined) {
  if (!ownedVehicleId) return null;
  return OwnedVehicle.findOne({ _id: ownedVehicleId, userId, status: 'ACTIVE' });
}

export function lastKnownMileage(vehicle: { currentMileage?: number } | null, confirmationMiles?: number | null): number {
  return Math.max(Number(vehicle?.currentMileage) || 0, Number(confirmationMiles) || 0);
}

export async function selectTradeVehicle(input: {
  organizationId: string;
  userId: string;
  ownedVehicleId: string;
}) {
  if (!mongoose.isValidObjectId(input.ownedVehicleId)) throw new ApiError(400, 'Choose a car from My Garage.');
  const vehicle = await OwnedVehicle.findOne({ _id: input.ownedVehicleId, userId: input.userId, status: 'ACTIVE' });
  if (!vehicle) throw new ApiError(404, 'That car is not in My Garage.');
  const profile = await getOrCreateProfile(input.organizationId, input.userId);
  const changed = String(profile.ownedVehicleId || '') !== String(vehicle._id);
  profile.ownedVehicleId = vehicle._id;
  if (changed) {
    profile.mileageConfirmation = null;
    profile.currentMonthlyPayment = null;
    profile.payoffAmount = null;
    profile.paidOff = false;
    profile.loanInputSource = null;
    profile.paymentEstimated = false;
    profile.payoffEstimated = false;
    profile.loanInputsUpdatedAt = null;
  }
  await profile.save();
  await maybeFillLinkedLoanInputs(profile, vehicle);
  return profile;
}

async function maybeFillLinkedLoanInputs(profile: any, vehicle: any) {
  if (profile.loanInputSource === 'customer') return;
  const linked = await resolveLinkedDealLoanInputs({
    organizationId: String(profile.organizationId),
    userId: String(profile.userId),
    ownedVehicleId: String(vehicle._id),
    vin: String(vehicle.vin || ''),
  });
  if (!linked) return;
  profile.currentMonthlyPayment = linked.currentMonthlyPayment;
  profile.payoffAmount = linked.payoffAmount;
  profile.paidOff = linked.paidOff;
  profile.loanInputSource = linked.source;
  profile.paymentEstimated = linked.paymentEstimated;
  profile.payoffEstimated = linked.payoffEstimated;
  profile.loanInputsUpdatedAt = new Date();
  await profile.save();
}

export async function confirmMileage(input: {
  organizationId: string;
  userId: string;
  actorId: string;
  actorRole: 'customer' | 'staff';
  miles: unknown;
  staffCorrection?: boolean;
  settings: ShoppingSettingsRecord;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const profile = await getOrCreateProfile(input.organizationId, input.userId);
  const vehicle = await loadOwnedTradeVehicle(input.userId, profile.ownedVehicleId ? String(profile.ownedVehicleId) : null);
  if (!vehicle) throw new ApiError(409, 'Choose the car you want to trade before confirming mileage.');
  const lastKnown = lastKnownMileage(vehicle, profile.mileageConfirmation?.miles);
  const checked = checkMileageConfirmation({
    proposedMiles: parseMileage(input.miles),
    lastKnownMiles: lastKnown,
    lastKnownAt: profile.mileageConfirmation?.confirmedAt ?? vehicle.updatedAt ?? null,
    now,
    maxImplausibleJumpMiles: Number(input.settings.maxImplausibleJumpMiles),
    staffCorrection: Boolean(input.staffCorrection && input.actorRole === 'staff'),
  });
  profile.mileageConfirmation = {
    miles: checked.miles,
    confirmedByUserId: new mongoose.Types.ObjectId(input.actorId),
    confirmedByRole: input.actorRole,
    confirmedAt: now,
    implausibleJump: checked.implausibleJump,
    staffCorrection: Boolean(input.staffCorrection && input.actorRole === 'staff'),
  };
  await profile.save();
  if (checked.miles >= (vehicle.currentMileage || 0) || (input.staffCorrection && input.actorRole === 'staff')) {
    vehicle.currentMileage = checked.miles;
    await vehicle.save();
  }
  await writeShoppingAudit({
    organizationId: input.organizationId,
    action: input.actorRole === 'staff' ? 'staff_mileage_corrected' : 'customer_mileage_confirmed',
    actorType: input.actorRole,
    actorId: input.actorId,
    details: {
      ownedVehicleId: String(vehicle._id),
      miles: checked.miles,
      implausibleJump: checked.implausibleJump,
      staffCorrection: Boolean(input.staffCorrection && input.actorRole === 'staff'),
    },
  });
  await ensureValuationRequestIfNeeded({
    organizationId: input.organizationId,
    userId: input.userId,
    ownedVehicle: vehicle,
    confirmation: { miles: checked.miles, confirmedAt: now },
    settings: input.settings,
    now,
  });
  return profile;
}

export async function saveCustomerLoanInputs(input: {
  organizationId: string;
  userId: string;
  currentMonthlyPayment: unknown;
  payoffAmount: unknown;
  paidOff: unknown;
}) {
  const profile = await getOrCreateProfile(input.organizationId, input.userId);
  if (!profile.ownedVehicleId) throw new ApiError(409, 'Choose the car you want to trade first.');
  const paidOff = input.paidOff === true;
  const payment = paidOff ? 0 : Number(input.currentMonthlyPayment);
  const payoff = paidOff ? 0 : Number(input.payoffAmount);
  if (!paidOff) {
    if (!Number.isFinite(payment) || payment < 0 || payment > 10000) {
      throw new ApiError(400, 'Enter the current monthly payment.');
    }
    if (!Number.isFinite(payoff) || payoff < 0 || payoff > 250000) {
      throw new ApiError(400, 'Enter the remaining loan payoff.');
    }
  }
  profile.currentMonthlyPayment = Math.round(payment * 100) / 100;
  profile.payoffAmount = Math.round(payoff * 100) / 100;
  profile.paidOff = paidOff || payoff <= 0;
  if (profile.paidOff) {
    profile.currentMonthlyPayment = 0;
    profile.payoffAmount = 0;
  }
  profile.loanInputSource = 'customer';
  profile.paymentEstimated = false;
  profile.payoffEstimated = false;
  profile.loanInputsUpdatedAt = new Date();
  await profile.save();
  return profile;
}

export async function buildShoppingStatus(input: {
  organizationId: string;
  userId: string;
  settings: ShoppingSettingsRecord | null;
  now?: Date;
}): Promise<ShoppingStatus> {
  const now = input.now ?? new Date();
  const settings = input.settings;
  const missing = missingRequiredSettings(settings);
  const featureEnabled = Boolean(settings?.enabled) && missing.length === 0;
  const base: ShoppingStatus = {
    state: !settings?.enabled ? 'feature_off' : missing.length ? 'settings_incomplete' : 'no_trade_vehicle',
    featureEnabled,
    estimatePendingInspection: true,
    tradeVehicle: null,
    mileage: null,
    loan: null,
    assumptions:
      featureEnabled && settings
        ? { termMonths: Number(settings.standardTermMonths), assumedAprPercent: Number(settings.assumedAprPercent) }
        : null,
  };
  if (!featureEnabled) return base;

  const profile = await getOrCreateProfile(input.organizationId, input.userId);
  const vehicle = await loadOwnedTradeVehicle(input.userId, profile.ownedVehicleId ? String(profile.ownedVehicleId) : null);
  if (!vehicle) {
    base.state = 'no_trade_vehicle';
    return base;
  }
  await maybeFillLinkedLoanInputs(profile, vehicle);

  base.tradeVehicle = {
    id: String(vehicle._id),
    vin: vehicle.vin,
    year: String(vehicle.year),
    make: vehicle.make,
    model: vehicle.model,
    trim: vehicle.trim || '',
    lastKnownMileage: lastKnownMileage(vehicle, profile.mileageConfirmation?.miles),
  };

  const confirmation = profile.mileageConfirmation;
  const fresh = confirmation
    ? mileageConfirmationFresh(confirmation.confirmedAt, Number(settings!.mileageConfirmationMaxAgeDays), now)
    : false;
  if (confirmation) {
    const expiresAt = new Date(
      new Date(confirmation.confirmedAt).getTime() + Number(settings!.mileageConfirmationMaxAgeDays) * 24 * 60 * 60 * 1000,
    );
    base.mileage = {
      confirmedMiles: confirmation.miles,
      confirmedAt: new Date(confirmation.confirmedAt).toISOString(),
      confirmedByRole: confirmation.confirmedByRole,
      expiresAt: expiresAt.toISOString(),
      implausibleJump: Boolean(confirmation.implausibleJump),
      fresh,
    };
  }
  if (!confirmation || !fresh) {
    base.state = 'mileage_required';
    return base;
  }

  if (profile.currentMonthlyPayment == null || profile.payoffAmount == null) {
    base.state = 'loan_inputs_required';
    return base;
  }
  base.loan = {
    currentMonthlyPayment: profile.currentMonthlyPayment,
    payoffAmount: profile.payoffAmount,
    paidOff: Boolean(profile.paidOff),
    source: profile.loanInputSource || 'customer',
    paymentEstimated: Boolean(profile.paymentEstimated),
    payoffEstimated: Boolean(profile.payoffEstimated),
  };

  await ensureValuationRequestIfNeeded({
    organizationId: input.organizationId,
    userId: input.userId,
    ownedVehicle: vehicle,
    confirmation: { miles: confirmation.miles, confirmedAt: confirmation.confirmedAt },
    settings: settings!,
    now,
  });

  const held = await findHeldValuation(input.organizationId, String(vehicle._id));
  const active = await findActiveValuation(input.organizationId, String(vehicle._id));
  if (
    active &&
    usableValuation({
      valuation: active,
      confirmedMileage: confirmation.miles,
      settings: settings!,
      now,
    })
  ) {
    base.state = 'ready';
    return base;
  }
  base.state = held ? 'valuation_held' : 'valuation_pending';
  return base;
}

export { orgObjectId };
