import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  assertFeatureReady,
  getOrCreateSettings,
  loadSettings,
  parseSettingsPatch,
  toSettingsView,
} from '../services/shopping/settings';
import { ShoppingEstimateSettings } from '../models/ShoppingEstimateSettings.model';
import {
  createShoppingValuationApiKey,
  listShoppingValuationApiKeys,
  revokeShoppingValuationApiKey,
} from '../services/shopping/apiKey';
import { confirmMileage, getOrCreateProfile } from '../services/shopping/profile';
import { mileageConfirmationFresh } from '../services/shopping/mileage';
import { recordStaffValuation, reviewHeldValuation } from '../services/shopping/valuation';
import { ShoppingValuationAudit } from '../models/ShoppingValuationAudit.model';
import {
  listHeldValuationsForStaff,
  listShoppingInterestsForStaff,
  listStaffShoppingCustomers,
} from '../services/shopping/staffLists';
import User from '../models/User.model';
import { writeShoppingAudit } from '../services/shopping/audit';

function requireStaffOrg(req: Request) {
  const user = req.user;
  if (!user) throw new ApiError(401, 'Please sign in to continue.');
  if (!['admin', 'employee', 'super_admin'].includes(user.role)) {
    throw new ApiError(403, 'Only dealership staff can manage payment-difference shopping.');
  }
  const organizationId = req.orgId || user.organizationId?.toString();
  if (!organizationId || organizationId === 'global') {
    throw new ApiError(403, 'Organization context required.');
  }
  return { user, organizationId, actorId: String(user._id) };
}

function requireAdmin(req: Request) {
  const ctx = requireStaffOrg(req);
  const orgRole = req.orgRole || ctx.user.organizationRole;
  if (ctx.user.role !== 'super_admin' && ctx.user.role !== 'admin' && orgRole !== 'admin') {
    throw new ApiError(403, 'Only a dealership admin can change these settings.');
  }
  return ctx;
}

async function requireCustomerInOrg(organizationId: string, userId: string) {
  const customer = await User.findOne({ _id: userId, role: 'customer', organizationId });
  if (!customer) throw new ApiError(404, 'Customer not found in this dealership.');
  return customer;
}

export const getAdminSettings = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireStaffOrg(req);
  const settings = await getOrCreateSettings(organizationId);
  res.json(new ApiResponse(200, toSettingsView(settings), 'Shopping settings'));
});

export const putAdminSettings = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId } = requireAdmin(req);
  const patch = parseSettingsPatch(req.body || {});
  const settings = await ShoppingEstimateSettings.findOneAndUpdate(
    { organizationId },
    { $set: { ...patch, updatedBy: actorId }, $setOnInsert: { enabled: false } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  if (settings.enabled && !toSettingsView(settings).readyToEnable) {
    settings.enabled = false;
    await settings.save();
  }
  await writeShoppingAudit({
    organizationId,
    action: 'settings_updated',
    actorType: 'staff',
    actorId,
    details: patch,
  });
  res.json(new ApiResponse(200, toSettingsView(settings), 'Shopping settings saved'));
});

export const postEnableFeature = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId } = requireAdmin(req);
  const settings = await getOrCreateSettings(organizationId);
  const enable = req.body?.enabled !== false;
  if (enable) assertFeatureReady(settings);
  settings.enabled = enable;
  settings.updatedBy = actorId as any;
  await settings.save();
  await writeShoppingAudit({
    organizationId,
    action: enable ? 'feature_enabled' : 'feature_disabled',
    actorType: 'staff',
    actorId,
  });
  res.json(new ApiResponse(200, toSettingsView(settings), enable ? 'Feature enabled' : 'Feature disabled'));
});

export const postStaffValuation = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId } = requireStaffOrg(req);
  const settings = await loadSettings(organizationId);
  if (!settings) throw new ApiError(409, 'Save shopping settings first.');
  const userId = String(req.body?.userId || '');
  await requireCustomerInOrg(organizationId, userId);
  const profile = await getOrCreateProfile(organizationId, userId);
  if (!profile.ownedVehicleId) throw new ApiError(409, 'The customer has not chosen a trade vehicle.');
  const confirmation = profile.mileageConfirmation;
  if (
    !confirmation ||
    !mileageConfirmationFresh(confirmation.confirmedAt, Number(settings.mileageConfirmationMaxAgeDays || 0), new Date())
  ) {
    throw new ApiError(409, 'The customer must confirm current mileage before a valuation is recorded.');
  }
  const created = await recordStaffValuation({
    organizationId,
    actorId,
    userId,
    ownedVehicleId: String(profile.ownedVehicleId),
    value: req.body?.value,
    grade: req.body?.grade ?? 4,
    asOf: req.body?.asOf,
    mileageBasis: confirmation.miles,
    settings,
  });
  res.status(201).json(
    new ApiResponse(
      201,
      {
        id: String(created._id),
        source: created.source,
        grade: created.grade,
        value: created.value,
        asOf: created.asOf,
        mileageBasis: created.mileageBasis,
        status: created.status,
      },
      'Staff MMR valuation recorded',
    ),
  );
});

export const postStaffMileageCorrection = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId } = requireStaffOrg(req);
  const settings = await loadSettings(organizationId);
  if (!settings) throw new ApiError(409, 'Save shopping settings first.');
  const userId = String(req.params.userId || req.body?.userId || '');
  await requireCustomerInOrg(organizationId, userId);
  await confirmMileage({
    organizationId,
    userId,
    actorId,
    actorRole: 'staff',
    miles: req.body?.miles,
    staffCorrection: true,
    settings,
  });
  res.json(new ApiResponse(200, { userId, miles: Number(req.body?.miles) }, 'Mileage corrected'));
});

export const getHeldValuations = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireStaffOrg(req);
  res.json(new ApiResponse(200, await listHeldValuationsForStaff(organizationId), 'Held valuations'));
});

export const getStaffShoppingCustomers = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireStaffOrg(req);
  const settings = await loadSettings(organizationId);
  const result = await listStaffShoppingCustomers({
    organizationId,
    settings,
    scope: req.query.scope,
    q: req.query.q,
    page: req.query.page,
    limit: req.query.limit,
  });
  res.json(new ApiResponse(200, result, 'Shopping customers'));
});

export const postReviewHeldValuation = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId } = requireStaffOrg(req);
  const decision = req.body?.decision === 'reject' ? 'reject' : req.body?.decision === 'approve' ? 'approve' : null;
  if (!decision) throw new ApiError(400, "decision must be 'approve' or 'reject'.");
  const held = await reviewHeldValuation({
    organizationId,
    actorId,
    valuationId: req.params.valuationId,
    decision,
  });
  res.json(new ApiResponse(200, { id: String(held._id), status: held.status }, 'Held valuation reviewed'));
});

export const getValuationKeys = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireAdmin(req);
  res.json(new ApiResponse(200, await listShoppingValuationApiKeys(organizationId), 'Valuation API keys'));
});

export const postValuationKey = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId, user } = requireAdmin(req);
  const settings = await loadSettings(organizationId);
  if (!settings?.assistantValuationSource) {
    throw new ApiError(409, 'Choose carketa or manheim as the assistant valuation source before creating a key.');
  }
  const created = await createShoppingValuationApiKey({
    organizationId,
    actorId,
    actorName: user.name || user.email || 'Admin',
    name: req.body?.name,
  });
  res.status(201).json(new ApiResponse(201, created, 'Valuation API key created. Copy the key now; it is not stored in plain text.'));
});

export const deleteValuationKey = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId, actorId } = requireAdmin(req);
  const revoked = await revokeShoppingValuationApiKey({ organizationId, keyId: req.params.keyId, actorId });
  res.json(new ApiResponse(200, revoked, 'Valuation API key revoked'));
});

export const getShoppingAudit = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireStaffOrg(req);
  const rows = await ShoppingValuationAudit.find({ organizationId }).sort({ createdAt: -1 }).limit(200).lean();
  res.json(new ApiResponse(200, rows, 'Shopping valuation audit'));
});

export const getStaffInterests = asyncHandler(async (req: Request, res: Response) => {
  const { organizationId } = requireStaffOrg(req);
  res.json(new ApiResponse(200, await listShoppingInterestsForStaff(organizationId), 'Shopping interests'));
});
