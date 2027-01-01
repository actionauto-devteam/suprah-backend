import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import Vehicle from '../models/Vehicle.model';
import User from '../models/User.model';
import { countedLeadFilter, LEAD_STATUS_VALUES, MY_LEADS_CLOSED_STATUSES, NON_CUSTOMER_LEAD_STATUSES } from '../constants/leadStatus';
import { normalizeLeadSourceForDisplay } from '../constants/leadSource';
import { orgIdVariants, staffName } from '../utils/crmStaff';
import { ApiError } from '../utils/ApiError';
import { VEHICLE_NOT_FOUND } from '../utils/userMessages';

export const VEHICLE_LEAD_SUMMARY_ID_CAP = 50;
export const VEHICLE_LEADS_DEFAULT_LIMIT = 50;
export const VEHICLE_LEADS_MAX_LIMIT = 100;

export type VehicleLeadMatch = 'vehicleId' | 'vin' | 'stock';

export interface VehicleLeadRow {
  id: string;
  firstName: string;
  lastName: string;
  source: string;
  status: string;
  assignedTo: string | null;
  salesperson: string | null;
  phone: string | null;
  createdAt: string | null;
  lastContactAt: string | null;
  match: VehicleLeadMatch;
}

export interface VehicleLeadsResult {
  vehicleId: string;
  stockNumber: string | null;
  vin: string;
  leadCount: number;
  newestLeadAt: string | null;
  page: number;
  limit: number;
  total: number;
  leads: VehicleLeadRow[];
}

export interface VehicleLeadSummary {
  vehicleId: string;
  leadCount: number;
  newestLeadAt: string | null;
}

export interface VehicleLeadsQuery {
  page: number;
  limit: number;
  status?: string;
  includeClosed: boolean;
}

type MatchVehicle = {
  _id: unknown;
  vin?: string | null;
  stockNumber?: string | null;
};

type MatchLead = {
  _id?: unknown;
  vehicleId?: unknown;
  vehicle?: { vin?: unknown; stock?: unknown } | null;
  createdAt?: Date | string | null;
};

const LEAD_MATCH_FIELDS =
  'firstName lastName phone source sourceProvider channel status vehicle vehicleId assignedTo createdAt updatedAt followUp combinedInto organizationId';

const VEHICLE_MATCH_FIELDS = '_id vin stockNumber organizationId isDeleted';

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeVinKey(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

export function normalizeStockKey(value: unknown): string {
  const stock = String(value ?? '').trim().toLowerCase();
  return !stock || stock === 'n/a' ? '' : stock;
}

function leadVehicleId(lead: MatchLead): string {
  const raw = lead.vehicleId as { _id?: unknown } | unknown;
  if (raw && typeof raw === 'object' && '_id' in (raw as object)) {
    return String((raw as { _id?: unknown })._id ?? '').trim();
  }
  return String(raw ?? '').trim();
}

export function matchLeadToVehicle(lead: MatchLead, vehicle: MatchVehicle): VehicleLeadMatch | null {
  const vehicleId = String(vehicle._id ?? '').trim();
  if (vehicleId && leadVehicleId(lead) === vehicleId) return 'vehicleId';

  const leadVin = normalizeVinKey(lead.vehicle?.vin);
  const vehicleVin = normalizeVinKey(vehicle.vin);
  if (leadVin && vehicleVin && leadVin === vehicleVin) return 'vin';

  const leadStock = normalizeStockKey(lead.vehicle?.stock);
  const vehicleStock = normalizeStockKey(vehicle.stockNumber);
  if (leadStock && vehicleStock && leadStock === vehicleStock) return 'stock';

  return null;
}

export function lastContactAt(lead: {
  followUp?: { lastActivityAt?: Date | string | null; lastCustomerActivityAt?: Date | string | null } | null;
  updatedAt?: Date | string | null;
}): string | null {
  return isoDate(lead.followUp?.lastActivityAt) || isoDate(lead.followUp?.lastCustomerActivityAt) || isoDate(lead.updatedAt);
}

export function isoDate(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function createdAtMs(lead: MatchLead): number {
  const stamp = isoDate(lead.createdAt);
  return stamp ? Date.parse(stamp) : 0;
}

export function sortLeadsNewestFirst<T extends MatchLead>(leads: T[]): T[] {
  return [...leads].sort((a, b) => {
    const delta = createdAtMs(b) - createdAtMs(a);
    if (delta !== 0) return delta;
    return String(b._id ?? '').localeCompare(String(a._id ?? ''));
  });
}

export function dedupeMatchedLeads<T extends MatchLead>(
  leads: T[],
  vehicle: MatchVehicle,
): Array<T & { match: VehicleLeadMatch }> {
  const seen = new Set<string>();
  const matched: Array<T & { match: VehicleLeadMatch }> = [];
  for (const lead of leads) {
    const id = String(lead._id ?? '').trim();
    if (!id || seen.has(id)) continue;
    const match = matchLeadToVehicle(lead, vehicle);
    if (!match) continue;
    seen.add(id);
    matched.push({ ...lead, match });
  }
  return matched;
}

export function parseBooleanFlag(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new ApiError(400, 'includeClosed must be true or false');
}

export function parseVehicleLeadsQuery(query: Record<string, unknown>): VehicleLeadsQuery {
  const pageRaw = query.page === undefined || query.page === '' ? 1 : Number(query.page);
  const limitRaw = query.limit === undefined || query.limit === '' ? VEHICLE_LEADS_DEFAULT_LIMIT : Number(query.limit);
  if (!Number.isInteger(pageRaw) || pageRaw < 1) throw new ApiError(400, 'page must be a positive integer');
  if (!Number.isInteger(limitRaw) || limitRaw < 1) throw new ApiError(400, 'limit must be a positive integer');
  if (limitRaw > VEHICLE_LEADS_MAX_LIMIT) throw new ApiError(400, `limit cannot exceed ${VEHICLE_LEADS_MAX_LIMIT}`);

  const status = typeof query.status === 'string' ? query.status.trim() : '';
  if (status && !LEAD_STATUS_VALUES.includes(status)) throw new ApiError(400, 'Unknown lead status');

  return {
    page: pageRaw,
    limit: limitRaw,
    status: status || undefined,
    includeClosed: parseBooleanFlag(query.includeClosed, false),
  };
}

export function parseVehicleLeadSummaryIds(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : [raw];
  const ids = values
    .flatMap((value) => String(value ?? '').split(','))
    .map((value) => value.trim())
    .filter(Boolean);

  if (ids.length === 0) throw new ApiError(400, 'ids is required');
  if (ids.length > VEHICLE_LEAD_SUMMARY_ID_CAP) {
    throw new ApiError(400, `ids cannot include more than ${VEHICLE_LEAD_SUMMARY_ID_CAP} vehicles`);
  }

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'ids must be vehicle ids');
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

export function visibleLeadFilter(options: { includeClosed: boolean; status?: string }): Record<string, unknown> {
  const filter: Record<string, unknown> = { ...countedLeadFilter() };
  if (options.status) {
    filter.status = options.status;
    return filter;
  }
  if (!options.includeClosed) {
    filter.status = { $nin: [...MY_LEADS_CLOSED_STATUSES, ...NON_CUSTOMER_LEAD_STATUSES] };
  }
  return filter;
}

function insensitiveExact(value: string): RegExp {
  return new RegExp(`^\\s*${escapeRegex(value.trim())}\\s*$`, 'i');
}

export function leadMatchClauses(vehicles: MatchVehicle[]): Record<string, unknown>[] {
  const clauses: Record<string, unknown>[] = [];
  const ids = vehicles
    .map((vehicle) => String(vehicle._id ?? '').trim())
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (ids.length) clauses.push({ vehicleId: { $in: ids } });

  const vins = [...new Set(vehicles.map((vehicle) => String(vehicle.vin ?? '').trim()).filter(Boolean))];
  for (const vin of vins) clauses.push({ 'vehicle.vin': insensitiveExact(vin) });

  const stocks = [...new Set(vehicles.map((vehicle) => String(vehicle.stockNumber ?? '').trim()).filter((stock) => normalizeStockKey(stock)))];
  for (const stock of stocks) clauses.push({ 'vehicle.stock': insensitiveExact(stock) });

  return clauses;
}

async function loadOrgVehicles(orgId: string, ids: string[]): Promise<MatchVehicle[]> {
  if (!ids.length) return [];
  return Vehicle.find({
    _id: { $in: ids },
    organizationId: orgId,
    isDeleted: false,
  })
    .select(VEHICLE_MATCH_FIELDS)
    .lean();
}

async function loadMatchingLeads(
  orgId: string,
  vehicles: MatchVehicle[],
  visibility: { includeClosed: boolean; status?: string },
): Promise<any[]> {
  const clauses = leadMatchClauses(vehicles);
  if (!clauses.length) return [];
  return Lead.find({
    organizationId: { $in: orgIdVariants(orgId) },
    ...visibleLeadFilter(visibility),
    $or: clauses,
  })
    .select(LEAD_MATCH_FIELDS)
    .lean();
}

async function salespersonNames(orgId: string, leads: Array<{ assignedTo?: unknown }>): Promise<Map<string, string>> {
  const ids = [...new Set(leads.map((lead) => String(lead.assignedTo ?? '').trim()).filter((id) => mongoose.isValidObjectId(id)))];
  if (!ids.length) return new Map();
  const users = await User.find({
    _id: { $in: ids },
    organizationId: { $in: orgIdVariants(orgId) },
  })
    .select('name email')
    .lean();
  return new Map(users.map((user: any) => [String(user._id), staffName(user)]));
}

function displaySource(lead: any): string {
  const normalized = normalizeLeadSourceForDisplay({
    source: lead.source,
    channel: lead.channel,
    sourceProvider: lead.sourceProvider,
  });
  return normalized.sourceProvider || normalized.source;
}

function toLeadRow(lead: any, match: VehicleLeadMatch, names: Map<string, string>): VehicleLeadRow {
  const assignedTo = lead.assignedTo ? String(lead.assignedTo) : null;
  return {
    id: String(lead._id),
    firstName: String(lead.firstName || 'Unknown'),
    lastName: String(lead.lastName || ''),
    source: displaySource(lead),
    status: String(lead.status || ''),
    assignedTo,
    salesperson: assignedTo ? names.get(assignedTo) || null : null,
    phone: lead.phone ? String(lead.phone) : null,
    createdAt: isoDate(lead.createdAt),
    lastContactAt: lastContactAt(lead),
    match,
  };
}

export async function listLeadsForVehicle(
  orgId: string,
  vehicleId: string,
  query: VehicleLeadsQuery,
): Promise<VehicleLeadsResult> {
  if (!orgId) throw new ApiError(403, 'Organization context required. Please select an organization.');
  if (!mongoose.isValidObjectId(vehicleId)) throw new ApiError(404, VEHICLE_NOT_FOUND);

  const vehicle = await Vehicle.findOne({
    _id: vehicleId,
    organizationId: orgId,
    isDeleted: false,
  })
    .select(VEHICLE_MATCH_FIELDS)
    .lean();
  if (!vehicle) throw new ApiError(404, VEHICLE_NOT_FOUND);

  const leads = await loadMatchingLeads(orgId, [vehicle], query);
  const matched = sortLeadsNewestFirst(dedupeMatchedLeads(leads, vehicle));
  const newestLeadAt = matched.length ? isoDate(matched[0].createdAt) : null;
  const start = (query.page - 1) * query.limit;
  const pageRows = matched.slice(start, start + query.limit);
  const names = await salespersonNames(orgId, pageRows);

  return {
    vehicleId: String(vehicle._id),
    stockNumber: vehicle.stockNumber ? String(vehicle.stockNumber) : null,
    vin: String(vehicle.vin || ''),
    leadCount: matched.length,
    newestLeadAt,
    page: query.page,
    limit: query.limit,
    total: matched.length,
    leads: pageRows.map((lead) => toLeadRow(lead, lead.match, names)),
  };
}

export async function summarizeLeadsForVehicles(orgId: string, ids: string[]): Promise<VehicleLeadSummary[]> {
  if (!orgId) throw new ApiError(403, 'Organization context required. Please select an organization.');
  const vehicles = await loadOrgVehicles(orgId, ids);
  const byId = new Map(vehicles.map((vehicle) => [String(vehicle._id), vehicle]));
  const leads = await loadMatchingLeads(orgId, vehicles, { includeClosed: false });

  return ids
    .map((id) => byId.get(id))
    .filter((vehicle): vehicle is MatchVehicle => Boolean(vehicle))
    .map((vehicle) => {
      const matched = sortLeadsNewestFirst(dedupeMatchedLeads(leads, vehicle));
      return {
        vehicleId: String(vehicle._id),
        leadCount: matched.length,
        newestLeadAt: matched.length ? isoDate(matched[0].createdAt) : null,
      };
    });
}
