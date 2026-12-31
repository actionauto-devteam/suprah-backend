import crypto from 'crypto';
import mongoose from 'mongoose';
import { OwnedVehicle } from '../../models/OwnedVehicle.model';
import { TradeValuation, ValuationSource } from '../../models/TradeValuation.model';
import { ValuationRequest } from '../../models/ValuationRequest.model';
import { ShoppingSettingsRecord } from './settings';
import { ApiError } from '../../utils/ApiError';
import { writeShoppingAudit } from './audit';
import { mileageMovedBeyondTolerance, REQUIRED_TRADE_GRADE, swingExceeds } from './calc';
import { mileageConfirmationFresh } from './mileage';

export function newLookupId(): string {
  return `vl_${crypto.randomBytes(16).toString('hex')}`;
}

export function valuationIsFresh(asOf: Date, maxAgeDays: number, now: Date): boolean {
  const ageMs = now.getTime() - new Date(asOf).getTime();
  return ageMs >= 0 && ageMs <= maxAgeDays * 24 * 60 * 60 * 1000;
}

export async function findActiveValuation(organizationId: string, ownedVehicleId: string) {
  return TradeValuation.findOne({
    organizationId,
    ownedVehicleId,
    status: 'active',
  })
    .sort({ createdAt: -1 })
    .lean();
}

export async function findHeldValuation(organizationId: string, ownedVehicleId: string) {
  return TradeValuation.findOne({
    organizationId,
    ownedVehicleId,
    status: 'held',
  })
    .sort({ createdAt: -1 })
    .lean();
}

export function usableValuation(input: {
  valuation: { value: number; asOf: Date; mileageBasis: number; grade: number; source: string; status: string } | null;
  confirmedMileage: number;
  settings: ShoppingSettingsRecord;
  now: Date;
}): boolean {
  const valuation = input.valuation;
  if (!valuation || valuation.status !== 'active') return false;
  if (Number(valuation.grade) !== REQUIRED_TRADE_GRADE) return false;
  if (!valuationIsFresh(valuation.asOf, Number(input.settings.valuationMaxAgeDays), input.now)) return false;
  if (
    mileageMovedBeyondTolerance(
      valuation.mileageBasis,
      input.confirmedMileage,
      Number(input.settings.mileageToleranceMiles),
    )
  ) {
    return false;
  }
  return valuation.value >= 0;
}

export async function queueValuationRequest(input: {
  organizationId: string;
  userId: string;
  ownedVehicle: { _id: unknown; vin?: string; year?: string; make?: string; model?: string; vehicleModel?: string; trim?: string };
  mileage: number;
  reason: 'missing' | 'stale' | 'mileage_changed' | 'refresh';
}): Promise<void> {
  const existing = await ValuationRequest.findOne({
    organizationId: input.organizationId,
    ownedVehicleId: input.ownedVehicle._id,
    status: 'queued',
  });
  if (existing) {
    existing.mileage = input.mileage;
    existing.reason = input.reason;
    await existing.save();
    return;
  }
  await ValuationRequest.create({
    organizationId: input.organizationId,
    userId: input.userId,
    ownedVehicleId: input.ownedVehicle._id,
    lookupId: newLookupId(),
    vin: input.ownedVehicle.vin ? String(input.ownedVehicle.vin).toUpperCase() : null,
    year: String(input.ownedVehicle.year || ''),
    make: String(input.ownedVehicle.make || ''),
    vehicleModel: String(input.ownedVehicle.model || input.ownedVehicle.vehicleModel || ''),
    trim: String(input.ownedVehicle.trim || ''),
    mileage: input.mileage,
    requestedGrade: REQUIRED_TRADE_GRADE,
    reason: input.reason,
    status: 'queued',
  });
}

export async function ensureValuationRequestIfNeeded(input: {
  organizationId: string;
  userId: string;
  ownedVehicle: any;
  confirmation: { miles: number; confirmedAt: Date } | null;
  settings: ShoppingSettingsRecord;
  now: Date;
}): Promise<void> {
  if (!input.confirmation) return;
  if (!mileageConfirmationFresh(input.confirmation.confirmedAt, Number(input.settings.mileageConfirmationMaxAgeDays), input.now)) {
    return;
  }
  const active = await findActiveValuation(input.organizationId, String(input.ownedVehicle._id));
  if (active && usableValuation({ valuation: active, confirmedMileage: input.confirmation.miles, settings: input.settings, now: input.now })) {
    return;
  }
  let reason: 'missing' | 'stale' | 'mileage_changed' = 'missing';
  if (active) {
    if (!valuationIsFresh(active.asOf, Number(input.settings.valuationMaxAgeDays), input.now)) reason = 'stale';
    else if (
      mileageMovedBeyondTolerance(
        active.mileageBasis,
        input.confirmation.miles,
        Number(input.settings.mileageToleranceMiles),
      )
    ) {
      reason = 'mileage_changed';
    } else {
      reason = 'stale';
    }
  }
  await queueValuationRequest({
    organizationId: input.organizationId,
    userId: input.userId,
    ownedVehicle: input.ownedVehicle,
    mileage: input.confirmation.miles,
    reason,
  });
}

function parseGrade(value: unknown): number {
  const grade = Number(value);
  if (!Number.isFinite(grade) || Math.abs(grade - REQUIRED_TRADE_GRADE) > 0.001) {
    throw new ApiError(400, 'Valuations must use Manheim MMR condition grade 4.0.');
  }
  return REQUIRED_TRADE_GRADE;
}

function parseValue(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 500 || amount > 250000) {
    throw new ApiError(400, 'Enter an MMR value between $500 and $250,000.');
  }
  return Math.round(amount * 100) / 100;
}

function parseAsOf(value: unknown, now: Date): Date {
  const asOf = value ? new Date(String(value)) : now;
  if (Number.isNaN(asOf.getTime())) throw new ApiError(400, 'asOf must be a valid date.');
  if (asOf.getTime() - now.getTime() > 24 * 60 * 60 * 1000) {
    throw new ApiError(400, 'asOf cannot be more than one day in the future.');
  }
  return asOf;
}

async function supersedeActive(organizationId: string, ownedVehicleId: string) {
  await TradeValuation.updateMany(
    { organizationId, ownedVehicleId, status: 'active' },
    { $set: { status: 'superseded' } },
  );
}

export async function recordStaffValuation(input: {
  organizationId: string;
  actorId: string;
  userId: string;
  ownedVehicleId: string;
  value: unknown;
  grade: unknown;
  asOf?: unknown;
  mileageBasis: number;
  settings: ShoppingSettingsRecord;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const vehicle = await OwnedVehicle.findOne({
    _id: input.ownedVehicleId,
    userId: input.userId,
    status: 'ACTIVE',
  });
  if (!vehicle) throw new ApiError(404, 'Garage vehicle not found for this customer.');
  if (!Number.isFinite(input.mileageBasis) || input.mileageBasis < 0) {
    throw new ApiError(409, 'Confirm the customer\'s current mileage before recording a valuation.');
  }
  const value = parseValue(input.value);
  const grade = parseGrade(input.grade ?? REQUIRED_TRADE_GRADE);
  const asOf = parseAsOf(input.asOf, now);

  const lookupId = newLookupId();
  await supersedeActive(input.organizationId, input.ownedVehicleId);
  const created = await TradeValuation.create({
    organizationId: input.organizationId,
    userId: input.userId,
    ownedVehicleId: input.ownedVehicleId,
    lookupId,
    source: 'staff_manual',
    grade,
    value,
    asOf,
    mileageBasis: input.mileageBasis,
    status: 'active',
    submittedByUserId: input.actorId,
  });
  await ValuationRequest.updateMany(
    { organizationId: input.organizationId, ownedVehicleId: input.ownedVehicleId, status: { $in: ['queued', 'held'] } },
    { $set: { status: 'completed' } },
  );
  await writeShoppingAudit({
    organizationId: input.organizationId,
    action: 'staff_valuation_recorded',
    actorType: 'staff',
    actorId: input.actorId,
    lookupId,
    details: { source: 'staff_manual', grade, value, asOf: asOf.toISOString(), mileageBasis: created.mileageBasis },
  });
  return created;
}

export async function listAssistantJobs(organizationId: string) {
  const { CustomerShoppingProfile } = await import('../../models/CustomerShoppingProfile.model');
  const { loadSettings } = await import('./settings');
  const settings = await loadSettings(organizationId);
  const maxAgeDays = Number(settings?.mileageConfirmationMaxAgeDays);
  const now = new Date();
  const jobs = await ValuationRequest.find({ organizationId, status: 'queued' }).sort({ createdAt: 1 }).limit(100).lean();
  const visible = [];
  for (const job of jobs) {
    const profile = await CustomerShoppingProfile.findOne({
      organizationId,
      userId: job.userId,
      ownedVehicleId: job.ownedVehicleId,
    }).lean();
    const confirmation = profile?.mileageConfirmation;
    if (!confirmation || !Number.isFinite(maxAgeDays) || maxAgeDays <= 0) continue;
    if (!mileageConfirmationFresh(confirmation.confirmedAt, maxAgeDays, now)) continue;
    if (confirmation.miles !== job.mileage) continue;
    visible.push({
      lookupId: job.lookupId,
      vin: job.vin,
      year: job.year,
      make: job.make,
      model: job.vehicleModel,
      trim: job.trim,
      mileage: job.mileage,
      requestedGrade: REQUIRED_TRADE_GRADE,
    });
  }
  return visible;
}

export async function submitAssistantValuation(input: {
  organizationId: string;
  keyId: string;
  lookupId: string;
  source: unknown;
  grade: unknown;
  value: unknown;
  asOf: unknown;
  settings: ShoppingSettingsRecord;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const configured = input.settings.assistantValuationSource;
  if (!configured) {
    throw new ApiError(409, 'This dealership has not chosen an assistant valuation source.');
  }
  if (input.source !== configured) {
    throw new ApiError(400, `Submissions for this dealership must use source '${configured}'.`);
  }
  const request = await ValuationRequest.findOne({
    organizationId: input.organizationId,
    lookupId: input.lookupId,
    status: 'queued',
  });
  if (!request) throw new ApiError(404, 'Valuation job not found.');

  const value = parseValue(input.value);
  const grade = parseGrade(input.grade);
  const asOf = parseAsOf(input.asOf, now);

  const active = await findActiveValuation(input.organizationId, String(request.ownedVehicleId));
  if (
    active &&
    active.source === 'staff_manual' &&
    valuationIsFresh(active.asOf, Number(input.settings.valuationMaxAgeDays), now)
  ) {
    await writeShoppingAudit({
      organizationId: input.organizationId,
      action: 'assistant_valuation_ignored_staff_precedence',
      actorType: 'assistant',
      actorId: input.keyId,
      lookupId: input.lookupId,
      details: { source: configured, value, keptSource: 'staff_manual', keptValue: active.value },
    });
    request.status = 'completed';
    await request.save();
    return { status: 'ignored_staff_precedence' as const, lookupId: input.lookupId };
  }

  const previousValue = active?.value;
  const hold =
    previousValue != null && swingExceeds(previousValue, value, Number(input.settings.maxSwingPercent));

  const created = await TradeValuation.create({
    organizationId: input.organizationId,
    userId: request.userId,
    ownedVehicleId: request.ownedVehicleId,
    lookupId: input.lookupId,
    source: configured as ValuationSource,
    grade,
    value,
    asOf,
    mileageBasis: request.mileage,
    status: hold ? 'held' : 'active',
    holdReason: hold ? 'absurd_swing' : null,
    submittedByKeyId: input.keyId,
  });

  if (!hold) {
    await supersedeActiveExcept(input.organizationId, String(request.ownedVehicleId), String(created._id));
    request.status = 'completed';
  } else {
    request.status = 'held';
  }
  await request.save();

  await writeShoppingAudit({
    organizationId: input.organizationId,
    action: hold ? 'assistant_valuation_held' : 'assistant_valuation_accepted',
    actorType: 'assistant',
    actorId: input.keyId,
    lookupId: input.lookupId,
    details: {
      source: configured,
      grade,
      value,
      asOf: asOf.toISOString(),
      mileageBasis: request.mileage,
      previousValue: previousValue ?? null,
    },
  });

  return { status: hold ? ('held' as const) : ('accepted' as const), lookupId: input.lookupId };
}

async function supersedeActiveExcept(organizationId: string, ownedVehicleId: string, keepId: string) {
  await TradeValuation.updateMany(
    { organizationId, ownedVehicleId, status: 'active', _id: { $ne: keepId } },
    { $set: { status: 'superseded' } },
  );
}

export async function reviewHeldValuation(input: {
  organizationId: string;
  actorId: string;
  valuationId: string;
  decision: 'approve' | 'reject';
}) {
  if (!mongoose.isValidObjectId(input.valuationId)) throw new ApiError(404, 'Held valuation not found.');
  const held = await TradeValuation.findOne({
    _id: input.valuationId,
    organizationId: input.organizationId,
    status: 'held',
  });
  if (!held) throw new ApiError(404, 'Held valuation not found.');
  if (input.decision === 'approve') {
    await supersedeActive(input.organizationId, String(held.ownedVehicleId));
    held.status = 'active';
    held.holdReason = null;
  } else {
    held.status = 'rejected';
  }
  held.reviewedByUserId = new mongoose.Types.ObjectId(input.actorId);
  held.reviewedAt = new Date();
  await held.save();
  await ValuationRequest.updateMany(
    { organizationId: input.organizationId, lookupId: held.lookupId, status: 'held' },
    { $set: { status: input.decision === 'approve' ? 'completed' : 'queued' } },
  );
  await writeShoppingAudit({
    organizationId: input.organizationId,
    action: input.decision === 'approve' ? 'held_valuation_approved' : 'held_valuation_rejected',
    actorType: 'staff',
    actorId: input.actorId,
    lookupId: held.lookupId,
    details: { valuationId: input.valuationId, value: held.value, source: held.source },
  });
  return held;
}
