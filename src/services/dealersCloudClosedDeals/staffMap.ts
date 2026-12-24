import type { DealersCloudStaffMatch, StaffDirectoryPerson } from './types';

export class StaffMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaffMapError';
  }
}

export interface DealsStaffMapEntry {
  sellerName: string;
  userId: string | null;
  crmUserId: string | null;
  salesRep: boolean;
}

export function normalizePersonName(value: unknown): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[.]/g, '')
    .replace(/\s+/g, ' ');
}

export function parseDealsStaffMap(raw: string | undefined): Record<string, DealsStaffMapEntry> {
  const text = String(raw || '').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StaffMapError('DEALERSCLOUD_DEALS_SYNC_STAFF_MAP must be JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StaffMapError('DEALERSCLOUD_DEALS_SYNC_STAFF_MAP must be a JSON object.');
  }
  const out: Record<string, DealsStaffMapEntry> = {};
  for (const [sellerName, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = normalizePersonName(sellerName);
    if (!key) continue;
    if (typeof value === 'string' && value.trim()) {
      out[key] = { sellerName, userId: value.trim(), crmUserId: null, salesRep: false };
      continue;
    }
    if (value && typeof value === 'object') {
      const row = value as Record<string, unknown>;
      const userId = row.userId ? String(row.userId).trim() : null;
      const crmUserId = row.crmUserId ? String(row.crmUserId).trim() : null;
      const role = String(row.role || row.roles || '').trim().toLowerCase();
      const salesRep = row.salesRep === true || role === 'sales rep' || role === 'sales';
      if (!userId && !crmUserId) {
        throw new StaffMapError(`Staff map entry ${sellerName} is missing userId or crmUserId.`);
      }
      out[key] = { sellerName, userId, crmUserId, salesRep };
      continue;
    }
    throw new StaffMapError(`Staff map entry ${sellerName} is invalid.`);
  }
  return out;
}

export function matchStaffName(
  name: string | null | undefined,
  staffMap: Record<string, DealsStaffMapEntry>,
  directory: StaffDirectoryPerson[],
): DealersCloudStaffMatch | null {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const key = normalizePersonName(raw);
  const mapped = staffMap[key];
  if (mapped) {
    return {
      userId: mapped.userId,
      crmUserId: mapped.crmUserId,
      name: raw,
      source: 'staff-map',
    };
  }
  const matches = directory.filter((person) => normalizePersonName(person.name) === key);
  if (matches.length === 1) {
    return {
      userId: matches[0].userId,
      crmUserId: matches[0].crmUserId,
      name: raw,
      source: 'exact-name',
    };
  }
  return { userId: null, crmUserId: null, name: raw, source: 'unmatched' };
}

export function unmatchedName(match: DealersCloudStaffMatch | null): boolean {
  return Boolean(match && match.source === 'unmatched');
}
