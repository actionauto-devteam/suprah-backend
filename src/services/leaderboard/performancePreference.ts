import mongoose from 'mongoose';
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import { ApiError } from '../../utils/ApiError';
import { defaultLaneFromProfile } from './performanceScore';
import { PerformanceLane } from './performanceTypes';

export const PREFERRED_LANES = ['auto', 'sales', 'online', 'finance'] as const;
export type PreferredLane = (typeof PREFERRED_LANES)[number];

export function normalizePreferredLane(value: unknown): PreferredLane {
  if (value === undefined || value === null || value === '') return 'auto';
  if (value === 'auto' || value === 'sales' || value === 'online' || value === 'finance') return value;
  throw new ApiError(400, 'defaultLane must be auto, sales, online, or finance');
}

export function parsePreferredLaneInput(value: unknown): PreferredLane {
  if (value !== 'auto' && value !== 'sales' && value !== 'online' && value !== 'finance') {
    throw new ApiError(400, 'defaultLane must be auto, sales, online, or finance');
  }
  return value;
}

export function resolveOpeningLane(
  preferredLane: PreferredLane,
  profile: { department?: unknown; title?: unknown } | null | undefined,
): PerformanceLane {
  if (preferredLane === 'sales' || preferredLane === 'online' || preferredLane === 'finance') return preferredLane;
  return defaultLaneFromProfile(profile);
}

export async function readPreferredLane(actor: { _id?: unknown; email?: unknown; defaultLeaderboardLane?: unknown }, orgId: string): Promise<PreferredLane> {
  try {
    const actorId = String(actor._id || '');
    if (mongoose.isValidObjectId(actorId)) {
      const crm: any = await CrmUser.findOne({ _id: actorId, organizationId: orgId }).select('defaultLeaderboardLane email').lean();
      if (crm?.defaultLeaderboardLane) return normalizePreferredLane(crm.defaultLeaderboardLane);
      const mainById: any = await User.findOne({ _id: actorId, organizationId: orgId }).select('defaultLeaderboardLane').lean();
      if (mainById?.defaultLeaderboardLane) return normalizePreferredLane(mainById.defaultLeaderboardLane);
    }
    const email = String(actor.email || '').trim().toLowerCase();
    if (email) {
      const crmByEmail: any = await CrmUser.findOne({ email, organizationId: orgId }).select('defaultLeaderboardLane').lean();
      if (crmByEmail?.defaultLeaderboardLane) return normalizePreferredLane(crmByEmail.defaultLeaderboardLane);
      const mainByEmail: any = await User.findOne({ email, organizationId: orgId }).select('defaultLeaderboardLane').lean();
      if (mainByEmail?.defaultLeaderboardLane) return normalizePreferredLane(mainByEmail.defaultLeaderboardLane);
    }
  } catch {
    return 'auto';
  }
  return 'auto';
}

export async function savePreferredLane(
  actor: { _id?: unknown; email?: unknown },
  orgId: string,
  preferredLane: PreferredLane,
): Promise<void> {
  const actorId = String(actor._id || '');
  if (mongoose.isValidObjectId(actorId)) {
    const crm = await CrmUser.updateOne(
      { _id: actorId, organizationId: orgId },
      { $set: { defaultLeaderboardLane: preferredLane } },
    );
    if (crm.matchedCount) return;
    const main = await User.updateOne(
      { _id: actorId, organizationId: orgId },
      { $set: { defaultLeaderboardLane: preferredLane } },
    );
    if (main.matchedCount) return;
  }
  const email = String(actor.email || '').trim().toLowerCase();
  if (email) {
    const crm = await CrmUser.updateOne(
      { email, organizationId: orgId },
      { $set: { defaultLeaderboardLane: preferredLane } },
    );
    if (crm.matchedCount) return;
    const main = await User.updateOne(
      { email, organizationId: orgId },
      { $set: { defaultLeaderboardLane: preferredLane } },
    );
    if (main.matchedCount) return;
  }
  throw new ApiError(404, 'Could not save the leaderboard preference for this account');
}
