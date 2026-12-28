import mongoose from 'mongoose';
import CrmUser from '../models/CrmUser.model';
import User from '../models/User.model';
import { orgIdVariants, staffTeamQuery } from './crmStaff';

export type RepSlot = 'sales' | 'online';

const ONLINE_TEAM_KEY = 'onlineteam';
const REP_SLOT_CACHE_MS = 60_000;
const REP_SLOT_CACHE_MAX = 1000;
const repSlotCache = new Map<string, { until: number; ids: Set<string> }>();
let repSlotGeneration = 0;

const emailKey = (value: unknown): string => String(value ?? '').trim().toLowerCase();

export function isOnlineTeamDepartment(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, '') === ONLINE_TEAM_KEY;
}

export function repSlotOfDepartment(value: unknown): RepSlot {
  return isOnlineTeamDepartment(value) ? 'online' : 'sales';
}

export async function loadOnlineTeamUserIds(orgId: string, options: { includeInactive?: boolean } = {}): Promise<Set<string>> {
  const ids = new Set<string>();
  const org = String(orgId ?? '');
  if (!mongoose.isValidObjectId(org)) return ids;
  const variants = orgIdVariants(org);
  const crmUsers = await CrmUser.find({ organizationId: { $in: variants } }).select('email department').lean();
  const crmDepartments = new Map<string, string>();
  for (const crmUser of crmUsers as any[]) {
    const email = emailKey(crmUser.email);
    const department = String(crmUser.department ?? '').trim();
    if (email && department) crmDepartments.set(email, department);
  }
  const userQuery = options.includeInactive
    ? { organizationId: { $in: variants }, role: { $in: ['employee', 'admin', 'super_admin'] } }
    : staffTeamQuery(org);
  const users = await User.find(userQuery).select('_id email personalInfo.department').lean();
  for (const user of users as any[]) {
    const department = crmDepartments.get(emailKey(user.email)) || user.personalInfo?.department;
    if (isOnlineTeamDepartment(department)) ids.add(String(user._id));
  }
  return ids;
}

export async function onlineTeamUserIds(orgId: string): Promise<Set<string>> {
  const key = String(orgId ?? '');
  const hit = repSlotCache.get(key);
  if (hit && hit.until > Date.now()) return new Set(hit.ids);
  const generation = repSlotGeneration;
  const ids = await loadOnlineTeamUserIds(key);
  if (generation === repSlotGeneration) {
    repSlotCache.delete(key);
    if (repSlotCache.size >= REP_SLOT_CACHE_MAX) {
      const oldest = repSlotCache.keys().next().value;
      if (oldest !== undefined) repSlotCache.delete(oldest);
    }
    repSlotCache.set(key, { until: Date.now() + REP_SLOT_CACHE_MS, ids });
  }
  return new Set(ids);
}

export async function repSlotForUser(orgId: string, userId: unknown): Promise<RepSlot> {
  const id = userId ? String((userId as any)?._id ?? userId) : '';
  if (!mongoose.isValidObjectId(id)) return 'sales';
  return (await onlineTeamUserIds(orgId)).has(id) ? 'online' : 'sales';
}

export function forgetRepSlots(orgId?: string): void {
  repSlotGeneration += 1;
  if (orgId) repSlotCache.delete(String(orgId));
  else repSlotCache.clear();
}
