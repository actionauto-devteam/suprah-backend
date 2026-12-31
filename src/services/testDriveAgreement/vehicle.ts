import mongoose from 'mongoose';
import Vehicle from '../../models/Vehicle.model';
import { ApiError } from '../../utils/ApiError';
import { getLeadVehiclePreview, type LeadVehiclePreview, type VehiclePreviewEntry } from '../leadVehiclePreview.service';
import { inventoryVehicleForLead } from '../leadVehiclePick.service';
import type { TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';

const clean = (value: unknown, max = 60) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function vehicleLabel(vehicle: Partial<TestDriveVehicleSnapshot> | null | undefined): string {
  if (!vehicle) return '';
  const name = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].map((part) => clean(part)).filter(Boolean).join(' ');
  const stock = clean(vehicle.stock, 40);
  return [name, stock ? `#${stock}` : ''].filter(Boolean).join(' ');
}

export function snapshotFromInventory(vehicle: any): TestDriveVehicleSnapshot {
  return {
    vehicleId: vehicle?._id || null,
    year: vehicle?.year ? String(vehicle.year) : '',
    make: clean(vehicle?.make),
    model: clean(vehicle?.modelName || vehicle?.model),
    trim: clean(vehicle?.trim),
    vin: clean(vehicle?.vin, 17).toUpperCase(),
    stock: clean(vehicle?.stockNumber || vehicle?.stock, 40),
    listingUrl: clean(vehicle?.vdpUrl || vehicle?.listingUrl, 500),
    photoUrl: clean(Array.isArray(vehicle?.images) ? vehicle.images[0] : vehicle?.photoUrl, 500),
  };
}

export function snapshotFromFields(raw: any): TestDriveVehicleSnapshot {
  return {
    vehicleId: raw?.vehicleId && mongoose.isValidObjectId(String(raw.vehicleId)) ? raw.vehicleId : null,
    year: clean(raw?.year, 4),
    make: clean(raw?.make),
    model: clean(raw?.model),
    trim: clean(raw?.trim),
    vin: clean(raw?.vin, 17).toUpperCase(),
    stock: clean(raw?.stock, 40),
    listingUrl: clean(raw?.listingUrl, 500),
    photoUrl: clean(raw?.photoUrl, 500),
  };
}

export function snapshotIsUsable(vehicle: TestDriveVehicleSnapshot): boolean {
  return Boolean(vehicle.year || vehicle.make || vehicle.model || vehicle.vin || vehicle.stock);
}

function snapshotFromPreviewEntry(entry: VehiclePreviewEntry | null): TestDriveVehicleSnapshot | null {
  if (!entry) return null;
  if (entry.vehicle) {
    return {
      vehicleId: mongoose.isValidObjectId(entry.vehicle.id) ? new mongoose.Types.ObjectId(entry.vehicle.id) : null,
      year: entry.vehicle.year ? String(entry.vehicle.year) : clean(entry.requested.year, 4),
      make: clean(entry.vehicle.make || entry.requested.make),
      model: clean(entry.vehicle.model || entry.requested.model),
      trim: clean(entry.vehicle.trim || entry.requested.trim),
      vin: clean(entry.vehicle.vin || entry.requested.vin, 17).toUpperCase(),
      stock: clean(entry.vehicle.stockNumber || entry.requested.stock, 40),
      listingUrl: '',
      photoUrl: '',
    };
  }
  const fallback = snapshotFromFields(entry.requested);
  return snapshotIsUsable(fallback) ? fallback : null;
}

export async function suggestedVehicleForLead(organizationId: string, leadId: string): Promise<{
  preview: LeadVehiclePreview;
  suggested: TestDriveVehicleSnapshot | null;
}> {
  const preview = await getLeadVehiclePreview(organizationId, leadId);
  return { preview, suggested: snapshotFromPreviewEntry(preview.primary) };
}

export async function resolveSendVehicles(params: {
  organizationId: string;
  leadId: string;
  vehicleId?: unknown;
  vehicle?: unknown;
  vehicleIds?: unknown;
  vehicles?: unknown;
}): Promise<TestDriveVehicleSnapshot[]> {
  const ids = Array.isArray(params.vehicleIds) ? params.vehicleIds : [];
  const listed = Array.isArray(params.vehicles) ? params.vehicles : [];
  if (ids.length || listed.length) {
    const resolved: TestDriveVehicleSnapshot[] = [];
    for (const vehicleId of ids) {
      resolved.push(await resolveSendVehicle({ ...params, vehicleId, vehicle: undefined }));
    }
    for (const item of listed) {
      if (item && typeof item === 'object' && (item as any).vehicleId) {
        resolved.push(await resolveSendVehicle({ ...params, vehicleId: (item as any).vehicleId, vehicle: undefined }));
      } else {
        resolved.push(await resolveSendVehicle({ ...params, vehicleId: undefined, vehicle: item }));
      }
    }
    if (!resolved.length) throw new ApiError(400, 'Add a vehicle to this lead, or pick one before sending the test drive agreement.');
    return resolved;
  }
  return [await resolveSendVehicle(params)];
}

export async function resolveSendVehicle(params: {
  organizationId: string;
  leadId: string;
  vehicleId?: unknown;
  vehicle?: unknown;
}): Promise<TestDriveVehicleSnapshot> {
  const vehicleId = String(params.vehicleId ?? '').trim();
  if (vehicleId) {
    const inventory = await inventoryVehicleForLead(params.organizationId, vehicleId);
    if (!inventory) throw new ApiError(400, 'Pick a vehicle from this dealership\'s inventory.');
    const snapshot = snapshotFromInventory(inventory);
    if (!snapshotIsUsable(snapshot)) throw new ApiError(400, 'That vehicle is missing year, make, or model.');
    return snapshot;
  }

  if (params.vehicle && typeof params.vehicle === 'object') {
    const raw = params.vehicle as Record<string, unknown>;
    if (raw.vehicleId) {
      return resolveSendVehicle({ ...params, vehicleId: raw.vehicleId, vehicle: undefined });
    }
    const snapshot = snapshotFromFields(raw);
    if (!snapshot.make || !snapshot.model) {
      throw new ApiError(400, 'Enter the vehicle year, make, and model, or pick one from inventory.');
    }
    if (snapshot.year && !/^\d{4}$/.test(snapshot.year)) {
      throw new ApiError(400, 'Vehicle year must be a four-digit year.');
    }
    return snapshot;
  }

  const { suggested } = await suggestedVehicleForLead(params.organizationId, params.leadId);
  if (!suggested || !snapshotIsUsable(suggested)) {
    throw new ApiError(400, 'Add a vehicle to this lead, or pick one before sending the test drive agreement.');
  }
  return suggested;
}

export function snapshotsMatch(a: TestDriveVehicleSnapshot, b: TestDriveVehicleSnapshot): boolean {
  return (
    String(a.vehicleId || '') === String(b.vehicleId || '') &&
    clean(a.year) === clean(b.year) &&
    clean(a.make).toLowerCase() === clean(b.make).toLowerCase() &&
    clean(a.model).toLowerCase() === clean(b.model).toLowerCase() &&
    clean(a.trim).toLowerCase() === clean(b.trim).toLowerCase() &&
    clean(a.vin).toUpperCase() === clean(b.vin).toUpperCase() &&
    clean(a.stock).toLowerCase() === clean(b.stock).toLowerCase()
  );
}

export async function inventoryVehicleInOrg(organizationId: string, vehicleId: unknown) {
  const id = String(vehicleId ?? '').trim();
  if (!mongoose.isValidObjectId(id)) return null;
  return Vehicle.findOne({ _id: id, organizationId, isDeleted: { $ne: true } }).lean();
}
