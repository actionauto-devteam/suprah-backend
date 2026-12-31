import mongoose from 'mongoose';
import Organization from '../models/Organization.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import { isDemoPhone } from '../utils/demoPhone';

/** Reserved slug for the App Store / Play reviewer dealership. */
export const DEMO_WORKSPACE_SLUG = 'suprah-reviewer-demo';

/** The only mailbox that can unlock the shared reviewer login. */
export const DEMO_REVIEWER_STAFF_EMAIL = 'jason+demo@suprahai.com';

const CACHE_MS = 30_000;
let cache: { ids: Set<string>; at: number } | null = null;

export function invalidateDemoWorkspaceCache(): void {
  cache = null;
}

async function loadDemoIds(): Promise<Set<string>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.ids;
  // Unit tests often import these helpers without a live database. An empty
  // set keeps existing board/marketplace behavior until Mongo is connected.
  if (mongoose.connection.readyState !== 1) {
    cache = { ids: new Set(), at: Date.now() };
    return cache.ids;
  }
  const ids = await Organization.find({ isDemoWorkspace: true }).distinct('_id');
  cache = { ids: new Set(ids.map((id: unknown) => String(id))), at: Date.now() };
  return cache.ids;
}

export async function demoWorkspaceOrgIdStrings(): Promise<string[]> {
  return [...(await loadDemoIds())];
}

export async function isDemoWorkspaceOrg(organizationId: unknown): Promise<boolean> {
  const id = String(organizationId ?? '').trim();
  if (!id) return false;
  return (await loadDemoIds()).has(id);
}

export async function isDemoWorkspaceUserId(userId: unknown): Promise<boolean> {
  const id = String(userId ?? '').trim();
  if (!id || !mongoose.isValidObjectId(id)) return false;
  if (mongoose.connection.readyState !== 1) return false;
  const [user, crmUser] = await Promise.all([
    User.findById(id).select('organizationId email').lean(),
    CrmUser.findById(id).select('organizationId email').lean(),
  ]);
  const orgId = (user as any)?.organizationId || (crmUser as any)?.organizationId;
  return isDemoWorkspaceOrg(orgId);
}

export async function isDemoWorkspaceEmail(email: unknown): Promise<boolean> {
  const value = String(email ?? '').trim().toLowerCase();
  if (!value) return false;
  if (mongoose.connection.readyState !== 1) return false;
  const [user, crmUser] = await Promise.all([
    User.findOne({ email: value }).select('organizationId').lean(),
    CrmUser.findOne({ email: value }).select('organizationId').lean(),
  ]);
  const orgId = (user as any)?.organizationId || (crmUser as any)?.organizationId;
  return isDemoWorkspaceOrg(orgId);
}

/**
 * Marketplace / public listing fence.
 * Signed-out visitors and real users never see demo cars.
 * A demo-workspace viewer sees only that workspace's cars.
 */
export async function marketplaceDemoOrgExclusion(viewerOrgId?: unknown): Promise<Record<string, unknown>> {
  const ids = await demoWorkspaceOrgIdStrings();
  if (viewerOrgId && ids.includes(String(viewerOrgId))) {
    return { organizationId: String(viewerOrgId) };
  }
  if (!ids.length) return {};
  return { organizationId: { $nin: ids } };
}

/** Garage customer picker: demo staff never see unassigned real accounts. */
export async function garageCustomerScope(orgId: unknown, search = ''): Promise<Record<string, unknown>> {
  if (await isDemoWorkspaceOrg(orgId)) return { organizationId: orgId };
  const exactEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(search) ? search.toLowerCase() : '';
  if (exactEmail) {
    return {
      $or: [
        { organizationId: orgId },
        { organizationId: null, role: 'customer', email: exactEmail },
        { organizationId: { $exists: false }, role: 'customer', email: exactEmail },
      ],
    };
  }
  return { organizationId: orgId, role: 'customer' };
}

/**
 * Radar and other market-wide vehicle matches. Real viewers never see demo
 * inventory; a demo viewer only sees their own dealership.
 */
export async function radarMarketOrgMatch(viewerOrgId?: string): Promise<Record<string, unknown>> {
  const demoIds = await demoWorkspaceOrgIdStrings();
  if (viewerOrgId && demoIds.includes(String(viewerOrgId))) {
    return { organizationId: String(viewerOrgId) };
  }
  if (!demoIds.length) return { organizationId: { $nin: [null, ''] } };
  return { organizationId: { $nin: [null, '', ...demoIds] } };
}

export async function filterRadarOrgIds(viewerOrgId: string, orgIds: string[]): Promise<string[]> {
  const demoIds = new Set(await demoWorkspaceOrgIdStrings());
  if (demoIds.has(String(viewerOrgId))) {
    return orgIds.filter((id) => String(id) === String(viewerOrgId));
  }
  return orgIds.filter((id) => !demoIds.has(String(id)));
}

export async function boardOrganizationIdsForDriver(driver: {
  organizationId?: unknown;
}): Promise<mongoose.Types.ObjectId[]> {
  const { activeOrganizationObjectIds } = await import('./activeOrganizations.service');
  const active = await activeOrganizationObjectIds();
  const demoIds = await loadDemoIds();
  const driverOrg = String(driver.organizationId ?? '');
  const driverIsDemo = demoIds.has(driverOrg);
  return active.filter((id) => {
    const key = String(id);
    return driverIsDemo ? demoIds.has(key) : !demoIds.has(key);
  });
}

export async function driverMaySeeBoardLoad(
  driver: { organizationId?: unknown },
  loadOrganizationId: unknown,
): Promise<boolean> {
  const demoIds = await loadDemoIds();
  const driverIsDemo = demoIds.has(String(driver.organizationId ?? ''));
  const loadIsDemo = demoIds.has(String(loadOrganizationId ?? ''));
  return driverIsDemo === loadIsDemo;
}

export async function driverDirectoryFilterForViewer(viewerOrgId: unknown): Promise<Record<string, unknown>> {
  const demoIds = await demoWorkspaceOrgIdStrings();
  if (!demoIds.length) return {};
  const demoObjectIds = demoIds
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (await isDemoWorkspaceOrg(viewerOrgId)) {
    return { organizationId: { $in: demoObjectIds } };
  }
  return {
    $or: [
      { organizationId: { $exists: false } },
      { organizationId: null },
      { organizationId: { $nin: demoObjectIds } },
    ],
  };
}

export async function suppressExternalSideEffects(organizationId: unknown): Promise<boolean> {
  return isDemoWorkspaceOrg(organizationId);
}

export function demoStaffResetEmail(): string {
  return DEMO_REVIEWER_STAFF_EMAIL;
}

export async function isAllowedDemoPasswordReset(to: unknown): Promise<boolean> {
  const email = String(to ?? '').trim().toLowerCase();
  if (!email || email !== DEMO_REVIEWER_STAFF_EMAIL) return false;
  if (mongoose.connection.readyState !== 1) return false;
  const user = await User.findOne({ email }).select('organizationId').lean();
  return Boolean(user) && (await isDemoWorkspaceOrg((user as any).organizationId));
}

export async function suppressOutboundEmail(options: {
  organizationId?: string;
  to?: string;
  purpose?: string;
}): Promise<boolean> {
  if (options.purpose === 'demo_password_reset' && (await isAllowedDemoPasswordReset(options.to))) {
    return false;
  }
  if (options.organizationId && (await isDemoWorkspaceOrg(options.organizationId))) return true;
  const recipients = String(options.to ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const recipient of recipients) {
    if (await isDemoWorkspaceEmail(recipient)) return true;
  }
  return false;
}

export const PROTECTED_DEMO_LOGIN_EMAILS = [
  'store-reviewer@example.com',
  'driver-reviewer@example.com',
  'teammate@example.com',
  'demo-owner@example.com',
] as const;

export async function isProtectedDemoLogin(userId: unknown): Promise<boolean> {
  const id = String(userId ?? '').trim();
  if (!id || !mongoose.isValidObjectId(id) || mongoose.connection.readyState !== 1) return false;
  const user = await User.findById(id).select('email organizationId').lean();
  if (!user) return false;
  const email = String((user as any).email ?? '').toLowerCase();
  const protectedEmail = (PROTECTED_DEMO_LOGIN_EMAILS as readonly string[]).includes(email) || email === DEMO_REVIEWER_STAFF_EMAIL;
  if (!protectedEmail) return false;
  return isDemoWorkspaceOrg((user as any).organizationId);
}

export function isFictionalDemoContact(phoneOrEmail: string): boolean {
  const value = String(phoneOrEmail ?? '').trim();
  if (!value) return false;
  if (value.includes('@')) return value.toLowerCase().endsWith('@example.com');
  return isDemoPhone(value);
}

export const DEMO_SIDE_EFFECT_MESSAGE =
  'This demo dealership cannot send real texts, emails, calls, payments, or webhooks.';
