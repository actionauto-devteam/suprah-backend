import mongoose from 'mongoose';
import LifetimeValueSettings, { type SaleAuthority } from '../../models/LifetimeValueSettings.model';
import Organization from '../../models/Organization.model';
import { clampRetentionDays, DEFAULT_SALE_AUTHORITY, isExcludedDemoOrg, parseSaleAuthority } from './rules';

function dbReady(): boolean {
  return mongoose.connection.readyState === 1;
}

export interface LifetimeValueSettingsView {
  organizationId: string;
  trackingEnabled: boolean;
  saleAuthority: SaleAuthority;
  activityRetentionDays: number;
  excludedDemoOrg: boolean;
}

export async function loadOrgForTracking(organizationId: string) {
  if (!organizationId || !dbReady()) return null;
  return Organization.findById(organizationId).select('slug name status isDemoWorkspace').lean<{
    slug?: string;
    name?: string;
    status?: string;
    isDemoWorkspace?: boolean;
  } | null>();
}

export async function getLifetimeValueSettings(organizationId: string): Promise<LifetimeValueSettingsView> {
  const org = await loadOrgForTracking(organizationId);
  const excludedDemoOrg = isExcludedDemoOrg(org);
  const stored = dbReady() ? await LifetimeValueSettings.findOne({ organizationId }).lean() : null;
  return {
    organizationId,
    trackingEnabled: excludedDemoOrg ? false : stored?.trackingEnabled === true,
    saleAuthority: parseSaleAuthority(stored?.saleAuthority || DEFAULT_SALE_AUTHORITY),
    activityRetentionDays: clampRetentionDays(stored?.activityRetentionDays),
    excludedDemoOrg,
  };
}

export async function isTrackingEnabled(organizationId: string): Promise<boolean> {
  const settings = await getLifetimeValueSettings(organizationId);
  return settings.trackingEnabled && !settings.excludedDemoOrg;
}

export async function updateLifetimeValueSettings(
  organizationId: string,
  patch: { trackingEnabled?: unknown; saleAuthority?: unknown; activityRetentionDays?: unknown },
  updatedBy: string,
): Promise<LifetimeValueSettingsView> {
  if (!dbReady()) return getLifetimeValueSettings(organizationId);
  const org = await loadOrgForTracking(organizationId);
  if (isExcludedDemoOrg(org)) {
    return getLifetimeValueSettings(organizationId);
  }
  const next: Record<string, unknown> = { updatedBy };
  if (typeof patch.trackingEnabled === 'boolean') next.trackingEnabled = patch.trackingEnabled;
  if (patch.saleAuthority !== undefined) next.saleAuthority = parseSaleAuthority(patch.saleAuthority);
  if (patch.activityRetentionDays !== undefined) next.activityRetentionDays = clampRetentionDays(patch.activityRetentionDays);
  await LifetimeValueSettings.findOneAndUpdate(
    { organizationId },
    { $set: next, $setOnInsert: { organizationId } },
    { upsert: true, new: true },
  );
  return getLifetimeValueSettings(organizationId);
}
