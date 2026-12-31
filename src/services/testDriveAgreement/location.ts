import mongoose from 'mongoose';
import CrmLocation from '../../models/CrmLocation.model';
import CrmUser from '../../models/CrmUser.model';
import Lead from '../../models/lead.model';
import Organization from '../../models/Organization.model';
import User from '../../models/User.model';
import Vehicle from '../../models/Vehicle.model';
import { ApiError } from '../../utils/ApiError';
import { activeLeadStores, storeForLabel, storeForStock } from '../../utils/leadStore';
import { normalizeLocationKey } from '../../utils/locationKey';
import type { TestDriveLocationSnapshot, TestDriveSalesAgentSnapshot, TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';

export type SalesAgentLocationStatus = 'resolved' | 'missing' | 'ambiguous' | 'unassigned';

export interface SelectableStoreLocation extends TestDriveLocationSnapshot {
  id: string;
}

function clean(value: unknown, max = 120): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function formatStoreAddress(parts: { streetAddress?: string; city?: string; state?: string; zip?: string }): string {
  const street = clean(parts.streetAddress, 120);
  const city = clean(parts.city, 60);
  const state = clean(parts.state, 20);
  const zip = clean(parts.zip, 12);
  const cityLine = [city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [street, cityLine].filter(Boolean).join(', ');
}

function addressKey(row: { dealerAddress?: string; dealerCity?: string; dealerState?: string; dealerZip?: string }): string {
  return formatStoreAddress({
    streetAddress: row.dealerAddress,
    city: row.dealerCity,
    state: row.dealerState,
    zip: row.dealerZip,
  }).toLowerCase();
}

async function inventoryAddressForStore(organizationId: string, store: { name: string; keys: string[]; stockPrefixes?: string[] }): Promise<{
  streetAddress: string;
  city: string;
  state: string;
  zip: string;
  fullAddress: string;
} | null> {
  const rows: any[] = await Vehicle.find({
    organizationId,
    isDeleted: { $ne: true },
    dealerAddress: { $exists: true, $nin: [null, ''] },
  })
    .select('dealerAddress dealerCity dealerState dealerZip stockNumber')
    .limit(800)
    .lean();

  const matched = rows.filter((row) => {
    const byStock = storeForStock([store], row.stockNumber);
    if (byStock) return true;
    const cityKey = normalizeLocationKey(row.dealerCity);
    return Boolean(cityKey && store.keys.includes(cityKey));
  });
  if (!matched.length) return null;

  const counts = new Map<string, { count: number; row: any }>();
  for (const row of matched) {
    const key = addressKey(row);
    if (!key) continue;
    const current = counts.get(key);
    if (current) current.count += 1;
    else counts.set(key, { count: 1, row });
  }
  if (!counts.size) return null;
  const winner = Array.from(counts.values()).sort((a, b) => b.count - a.count)[0];
  const streetAddress = clean(winner.row.dealerAddress, 120);
  const city = clean(winner.row.dealerCity, 60);
  const state = clean(winner.row.dealerState, 20);
  const zip = clean(winner.row.dealerZip, 12);
  const fullAddress = formatStoreAddress({ streetAddress, city, state, zip });
  if (!fullAddress) return null;
  return { streetAddress, city, state, zip, fullAddress };
}

async function organizationMailingAddress(organizationId: string): Promise<string> {
  const org: any = await Organization.findById(organizationId).select('metadata.physicalMailingAddress').lean();
  return clean(org?.metadata?.physicalMailingAddress, 200);
}

export async function listSelectableStoreLocations(organizationId: string): Promise<SelectableStoreLocation[]> {
  const rows: any[] = await CrmLocation.find({ organizationId, status: 'active' })
    .select('code name aliasKeys stockPrefixes streetAddress city state zip phone')
    .sort({ name: 1, _id: 1 })
    .lean();
  const stores = await activeLeadStores(organizationId);
  const mailing = await organizationMailingAddress(organizationId);
  const locations: SelectableStoreLocation[] = [];
  for (const row of rows) {
    const store = stores.find((item) => item.name === String(row.name || '').trim()) || {
      name: String(row.name || '').trim(),
      keys: Array.from(new Set([normalizeLocationKey(row.name), ...((row.aliasKeys || []) as string[])].filter(Boolean))),
      stockPrefixes: ((row.stockPrefixes || []) as string[]).map((prefix) => String(prefix).trim().toUpperCase()).filter(Boolean),
    };
    const storedStreet = clean(row.streetAddress, 120);
    const storedCity = clean(row.city, 60);
    const storedState = clean(row.state, 20);
    const storedZip = clean(row.zip, 12);
    const storedFull = formatStoreAddress({ streetAddress: storedStreet, city: storedCity, state: storedState, zip: storedZip });
    const inventory = storedStreet && storedCity ? null : await inventoryAddressForStore(organizationId, store);
    const snapshot: SelectableStoreLocation = {
      id: String(row._id),
      locationId: row._id,
      code: String(row.code || ''),
      name: String(row.name || ''),
      streetAddress: storedStreet && storedCity ? storedStreet : inventory?.streetAddress || '',
      city: storedStreet && storedCity ? storedCity : inventory?.city || '',
      state: storedStreet && storedCity ? storedState : inventory?.state || '',
      zip: storedStreet && storedCity ? storedZip : inventory?.zip || '',
      fullAddress: storedStreet && storedCity ? storedFull : inventory?.fullAddress || mailing || '',
      addressSource: storedStreet && storedCity ? 'location' : inventory ? 'inventory' : mailing ? 'organization' : 'none',
    };
    locations.push(snapshot);
  }
  return locations;
}

export async function snapshotForLocationId(organizationId: string, locationId: unknown): Promise<TestDriveLocationSnapshot> {
  const id = String(locationId || '').trim();
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Pick a store location for this test drive.');
  const locations = await listSelectableStoreLocations(organizationId);
  const match = locations.find((item) => item.id === id);
  if (!match) throw new ApiError(400, 'Pick an active store location from this dealership.');
  const { id: _id, ...snapshot } = match;
  return snapshot;
}

async function userForAgent(organizationId: string, userId: unknown, email?: string) {
  if (userId && mongoose.isValidObjectId(String(userId))) {
    const byId: any = await User.findOne({ _id: userId, organizationId }).select('name email personalInfo.location assignedLocationId').lean();
    if (byId) {
      const crmByEmail: any = byId.email
        ? await CrmUser.findOne({ email: String(byId.email).toLowerCase(), organizationId }).select('fullName email assignedLocationId').lean()
        : null;
      return {
        ...byId,
        assignedLocationId: byId.assignedLocationId || crmByEmail?.assignedLocationId || null,
        name: byId.name || crmByEmail?.fullName,
      };
    }
  }
  const crm: any = userId && mongoose.isValidObjectId(String(userId))
    ? await CrmUser.findOne({ _id: userId, organizationId }).select('fullName email assignedLocationId').lean()
    : null;
  const lookupEmail = String(email || crm?.email || '').trim().toLowerCase();
  if (!lookupEmail) return crm ? { name: crm.fullName, email: crm.email, assignedLocationId: crm.assignedLocationId || null, personalInfo: {} } : null;
  const byEmail: any = await User.findOne({ email: lookupEmail, organizationId }).select('name email personalInfo.location assignedLocationId').lean();
  const crmByEmail: any = await CrmUser.findOne({ email: lookupEmail, organizationId }).select('fullName email assignedLocationId').lean();
  if (byEmail || crmByEmail || crm) {
    return {
      name: byEmail?.name || crmByEmail?.fullName || crm?.fullName,
      email: lookupEmail,
      personalInfo: byEmail?.personalInfo || {},
      assignedLocationId: byEmail?.assignedLocationId || crmByEmail?.assignedLocationId || crm?.assignedLocationId || null,
    };
  }
  return null;
}

function matchStoreName(stores: Array<{ name: string; keys: string[] }>, label: unknown): { name: string | null; ambiguous: boolean } {
  const key = normalizeLocationKey(label);
  if (!key) return { name: null, ambiguous: false };
  const exact = stores.filter((store) => store.keys.includes(key));
  if (exact.length === 1) return { name: exact[0].name, ambiguous: false };
  if (exact.length > 1) return { name: null, ambiguous: true };
  const resolved = storeForLabel(stores as any, label);
  if (resolved) return { name: resolved, ambiguous: false };
  const words = key.split(' ');
  const contained = stores.filter((store) => store.keys.some((storeKey) => words.every((word) => storeKey.split(' ').includes(word))));
  if (contained.length > 1) return { name: null, ambiguous: true };
  return { name: null, ambiguous: false };
}

export async function resolveDefaultStore(params: {
  organizationId: string;
  leadId: string;
  actor?: { userId?: unknown; name?: string; email?: string };
  vehicles?: TestDriveVehicleSnapshot[];
}): Promise<{
  locations: SelectableStoreLocation[];
  defaultLocation: (SelectableStoreLocation & { source: string }) | null;
  salesAgent: TestDriveSalesAgentSnapshot & { locationStatus: SalesAgentLocationStatus };
}> {
  const locations = await listSelectableStoreLocations(params.organizationId);
  const stores = await activeLeadStores(params.organizationId);
  const lead: any = await Lead.findOne({ _id: params.leadId, organizationId: params.organizationId })
    .select('assignedTo location vehicle vehicleId')
    .lean();

  const assigned = lead?.assignedTo ? await userForAgent(params.organizationId, lead.assignedTo) : null;
  const actorUser = !assigned && params.actor
    ? await userForAgent(params.organizationId, params.actor.userId, params.actor.email)
    : null;
  const agentUser = assigned || actorUser;
  const salesAgent: TestDriveSalesAgentSnapshot & { locationStatus: SalesAgentLocationStatus } = {
    userId: lead?.assignedTo ? String(lead.assignedTo) : params.actor?.userId ? String(params.actor.userId) : undefined,
    name: clean(agentUser?.name || params.actor?.name || '', 80) || 'Sales agent',
    locationStatus: lead?.assignedTo || params.actor?.userId ? 'missing' : 'unassigned',
  };

  const tryLabel = (label: unknown, source: string) => {
    const match = matchStoreName(stores, label);
    if (match.ambiguous) {
      salesAgent.locationStatus = 'ambiguous';
      return null;
    }
    if (!match.name) return null;
    const location = locations.find((item) => item.name === match.name) || null;
    return location ? { ...location, source } : null;
  };

  const assignedLocationId = String(agentUser?.assignedLocationId || '').trim();
  let chosen = assignedLocationId
    ? (() => {
        const location = locations.find((item) => item.id === assignedLocationId) || null;
        return location ? { ...location, source: 'assigned_store' } : null;
      })()
    : null;

  if (!chosen) {
    chosen =
      tryLabel(lead?.location, 'lead') ||
      tryLabel(agentUser?.personalInfo?.location, 'agent') ||
      null;
  }

  if (!chosen && params.vehicles?.length) {
    for (const vehicle of params.vehicles) {
      const stockStore = storeForStock(stores, vehicle.stock);
      if (stockStore) {
        const location = locations.find((item) => item.name === stockStore);
        if (location) {
          chosen = { ...location, source: 'vehicle' };
          break;
        }
      }
    }
  }

  if (!chosen && locations.length === 1) {
    chosen = { ...locations[0], source: 'only_store' };
  }

  if (chosen) salesAgent.locationStatus = 'resolved';
  else if (salesAgent.locationStatus !== 'ambiguous' && salesAgent.locationStatus !== 'unassigned') {
    salesAgent.locationStatus = 'missing';
  }

  return { locations, defaultLocation: chosen, salesAgent };
}

export function locationPublic(location?: TestDriveLocationSnapshot | null) {
  if (!location?.name) return null;
  return {
    id: location.locationId ? String(location.locationId) : null,
    code: location.code || '',
    name: location.name,
    streetAddress: location.streetAddress || '',
    city: location.city || '',
    state: location.state || '',
    zip: location.zip || '',
    fullAddress: location.fullAddress || '',
    addressSource: location.addressSource || 'none',
  };
}

export function locationsMatch(a?: TestDriveLocationSnapshot | null, b?: TestDriveLocationSnapshot | null): boolean {
  return String(a?.locationId || '') === String(b?.locationId || '') && clean(a?.name) === clean(b?.name);
}
