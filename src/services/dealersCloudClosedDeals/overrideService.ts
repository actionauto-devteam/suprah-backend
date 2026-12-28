import mongoose from 'mongoose';
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import { ApiError } from '../../utils/ApiError';
import { getPayPeriodBounds } from '../../utils/payPeriod';
import { assertNoCustomerPii } from './pii';
import {
  OVERRIDABLE_FIELDS,
  applyEffectiveFields,
  computeEffectiveDeal,
  type ManualOverrideFields,
  type OverridableField,
} from './effective';
import { soldAtIdForStore } from './storeMap';

const STAFF_REF_FIELDS = [
  'sellerUserId',
  'sellerCrmUserId',
  'secondSellerUserId',
  'secondSellerCrmUserId',
  'signerUserId',
  'signerCrmUserId',
] as const;

export interface OverrideActor {
  id: string;
  name: string;
  role: string;
}

function asDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

async function assertStaffRef(organizationId: string, field: string, value: string | null | undefined): Promise<void> {
  if (value == null || value === '') return;
  if (!mongoose.isValidObjectId(value)) throw new ApiError(400, `${field} must be a valid staff id.`);
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  if (field.toLowerCase().includes('crm')) {
    const found = await CrmUser.findOne({ _id: value, organizationId: orgObjectId }).select('_id').lean();
    if (!found) throw new ApiError(400, `${field} does not match a staff user in this organization.`);
    return;
  }
  const found = await User.findOne({ _id: value, organizationId: orgObjectId }).select('_id').lean();
  if (!found) throw new ApiError(400, `${field} does not match a staff user in this organization.`);
}

export function serializeClosedDeal(deal: Record<string, any>) {
  const view = applyEffectiveFields(deal);
  const payload = {
    id: String(deal._id),
    dealId: deal.dealId,
    storeCode: deal.storeCode,
    soldAtId: deal.soldAtId,
    dealDate: deal.dealDate,
    dealDateText: deal.dealDateText,
    vehicleId: deal.vehicleId,
    vin: deal.vin,
    stockNumber: deal.stockNumber,
    modelYear: deal.modelYear,
    make: deal.make,
    vehicleModel: deal.vehicleModel,
    salePrice: deal.salePrice,
    dealTypeText: deal.dealTypeText,
    typeOfDeal: deal.typeOfDeal,
    dealStatusText: deal.dealStatusText,
    sellerName: deal.sellerName,
    secondSellerName: deal.secondSellerName,
    signerName: deal.signerName,
    leadSourceName: deal.leadSourceName,
    vgp: deal.vgp,
    netPl: deal.netPl,
    sellerMatch: deal.sellerMatch || null,
    secondSellerMatch: deal.secondSellerMatch || null,
    signerMatch: deal.signerMatch || null,
    effectiveSellerName: view.effectiveSellerName,
    effectiveSecondSellerName: view.effectiveSecondSellerName,
    effectiveSignerName: view.effectiveSignerName,
    effectiveStore: view.effectiveStore,
    effectiveSoldAtId: view.effectiveSoldAtId,
    effectiveTypeOfDeal: view.effectiveTypeOfDeal,
    effectiveSalePrice: view.effectiveSalePrice,
    effectiveVgp: view.effectiveVgp,
    effectiveNetPl: view.effectiveNetPl,
    effectiveDealStatus: view.effectiveDealStatus,
    effectiveDealDate: view.effectiveDealDate,
    effectiveDealDateText: view.effectiveDealDateText,
    missingFields: view.missingFields,
    hasManualOverride: view.hasManualOverride,
    anomalies: view.anomalies,
    manualOverride: deal.manualOverride || null,
    overrideHistory: deal.overrideHistory || [],
    syncedAt: deal.syncedAt,
  };
  assertNoCustomerPii(payload);
  return payload;
}

export async function listClosedDeals(organizationId: string, query: Record<string, unknown>) {
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const filter: Record<string, unknown> = { organizationId: orgObjectId };
  const payPeriod = String(query.payPeriod || '').trim();
  if (payPeriod) {
    const anchor = payPeriod === 'current' || payPeriod === 'previous'
      ? new Date()
      : new Date(payPeriod);
    if (Number.isNaN(anchor.getTime()) && payPeriod !== 'current' && payPeriod !== 'previous') {
      throw new ApiError(400, 'payPeriod must be current, previous, or a date.');
    }
    const bounds = getPayPeriodBounds(payPeriod === 'previous' ? new Date(getPayPeriodBounds(new Date()).periodStart.getTime() - 1) : (payPeriod === 'current' ? new Date() : anchor));
    filter.$or = [
      { effectiveDealDate: { $gte: bounds.periodStart, $lt: bounds.periodEnd } },
      { dealDate: { $gte: bounds.periodStart, $lt: bounds.periodEnd } },
    ];
  } else if (query.from || query.to) {
    const range: Record<string, Date> = {};
    if (query.from) range.$gte = new Date(String(query.from));
    if (query.to) range.$lt = new Date(String(query.to));
    filter.dealDate = range;
  }
  if (query.store) filter.$and = [...((filter.$and as unknown[]) || []), { $or: [{ effectiveStore: String(query.store) }, { storeCode: String(query.store) }] }];
  if (String(query.missingOnly) === 'true') filter['missingFields.0'] = { $exists: true };
  if (String(query.anomaliesOnly) === 'true') filter['anomalies.0'] = { $exists: true };
  if (String(query.hasOverride) === 'true') filter.hasManualOverride = true;
  if (String(query.hasOverride) === 'false') filter.hasManualOverride = { $ne: true };

  const rows = await DealersCloudClosedDeal.find(filter).sort({ dealDate: -1, dealId: 1 }).limit(2000).lean();
  return rows.map((row) => serializeClosedDeal(row as any));
}

export async function applyManualOverride(
  organizationId: string,
  dealId: string,
  patch: Record<string, unknown>,
  actor: OverrideActor,
) {
  const reason = String(patch.reason || '').trim();
  if (!reason) throw new ApiError(400, 'A non-empty reason is required.');
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const deal = await DealersCloudClosedDeal.findOne({ organizationId: orgObjectId, dealId });
  if (!deal) throw new ApiError(404, 'DealersCloud closed deal not found.');

  const nextOverride: ManualOverrideFields = { ...(deal.manualOverride || {}) };
  const history = [...(deal.overrideHistory || [])];
  const now = new Date();
  let changed = 0;

  for (const field of [...OVERRIDABLE_FIELDS, ...STAFF_REF_FIELDS]) {
    if (!(field in patch)) continue;
    let value = patch[field] as any;
    if (field === 'dealDate') value = asDate(value);
    if (field === 'storeCode' && value && !['lehi', 'orem'].includes(String(value))) {
      throw new ApiError(400, 'storeCode must be lehi or orem.');
    }
    if (field === 'storeCode' && value && !patch.soldAtId) {
      nextOverride.soldAtId = soldAtIdForStore(value);
    }
    if ((STAFF_REF_FIELDS as readonly string[]).includes(field)) {
      await assertStaffRef(organizationId, field, value == null ? null : String(value));
    }
    const previousValue = (nextOverride as any)[field] !== undefined ? (nextOverride as any)[field] : (deal as any)[field] ?? null;
    (nextOverride as any)[field] = value;
    history.push({
      field,
      previousValue,
      newValue: value ?? null,
      updatedBy: actor,
      updatedAt: now,
      reason,
      action: 'set',
    });
    changed += 1;
  }
  if (!changed) throw new ApiError(400, 'Provide at least one overridable field.');

  nextOverride.updatedBy = actor;
  nextOverride.updatedAt = now;
  nextOverride.reason = reason;
  deal.manualOverride = nextOverride;
  deal.overrideHistory = history;
  const computed = computeEffectiveDeal(deal.toObject());
  Object.assign(deal, computed.effective, {
    missingFields: computed.missingFields,
    hasManualOverride: computed.hasManualOverride,
    anomalies: computed.anomalies,
  });
  assertNoCustomerPii(deal.toObject());
  await deal.save();
  return serializeClosedDeal(deal.toObject());
}

export async function clearManualOverride(
  organizationId: string,
  dealId: string,
  input: { fields?: string[]; reason: string },
  actor: OverrideActor,
) {
  const reason = String(input.reason || '').trim();
  if (!reason) throw new ApiError(400, 'A non-empty reason is required.');
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const deal = await DealersCloudClosedDeal.findOne({ organizationId: orgObjectId, dealId });
  if (!deal) throw new ApiError(404, 'DealersCloud closed deal not found.');
  const current = { ...(deal.manualOverride || {}) } as Record<string, unknown>;
  const fields = (input.fields && input.fields.length
    ? input.fields
    : [...OVERRIDABLE_FIELDS, ...STAFF_REF_FIELDS]
  ).filter((field) => field in current || OVERRIDABLE_FIELDS.includes(field as OverridableField));
  const history = [...(deal.overrideHistory || [])];
  const now = new Date();
  for (const field of fields) {
    if (!(field in current) && current[field] === undefined) continue;
    history.push({
      field,
      previousValue: current[field] ?? null,
      newValue: (deal as any)[field] ?? null,
      updatedBy: actor,
      updatedAt: now,
      reason,
      action: 'clear',
    });
    delete current[field];
  }
  const remaining = OVERRIDABLE_FIELDS.some((field) => current[field] !== undefined)
    || STAFF_REF_FIELDS.some((field) => current[field] !== undefined);
  deal.manualOverride = remaining ? { ...(current as ManualOverrideFields), updatedBy: actor, updatedAt: now, reason } : null;
  deal.overrideHistory = history;
  const computed = computeEffectiveDeal(deal.toObject());
  Object.assign(deal, computed.effective, {
    missingFields: computed.missingFields,
    hasManualOverride: computed.hasManualOverride,
    anomalies: computed.anomalies,
  });
  await deal.save();
  return serializeClosedDeal(deal.toObject());
}
