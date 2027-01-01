import type { ITestDriveAgreement, TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';
import { snapshotIsUsable, snapshotsMatch, vehicleLabel } from './vehicle';

export const MAX_TEST_DRIVE_VEHICLES = 6;

export function vehiclesOf(agreement: Pick<ITestDriveAgreement, 'vehicle' | 'vehicles'> | null | undefined): TestDriveVehicleSnapshot[] {
  const listed = Array.isArray(agreement?.vehicles) ? agreement!.vehicles.filter((item) => snapshotIsUsable(item)) : [];
  if (listed.length) return listed;
  if (agreement?.vehicle && snapshotIsUsable(agreement.vehicle)) return [agreement.vehicle];
  return [];
}

export function primaryVehicle(agreement: Pick<ITestDriveAgreement, 'vehicle' | 'vehicles'>): TestDriveVehicleSnapshot {
  return vehiclesOf(agreement)[0] || agreement.vehicle;
}

export function vehicleListsMatch(a: TestDriveVehicleSnapshot[], b: TestDriveVehicleSnapshot[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => snapshotsMatch(item, b[index]));
}

export function vehiclesLabel(vehicles: TestDriveVehicleSnapshot[]): string {
  const labels = vehicles.map((item) => vehicleLabel(item)).filter(Boolean);
  if (!labels.length) return 'the selected vehicle';
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

export function findVehicleIndex(vehicles: TestDriveVehicleSnapshot[], query: { vehicleId?: unknown; vin?: unknown; stock?: unknown; index?: unknown }): number {
  if (query.index !== undefined && query.index !== null && query.index !== '') {
    const index = Number(query.index);
    if (Number.isInteger(index) && index >= 0 && index < vehicles.length) return index;
  }
  const vehicleId = String(query.vehicleId || '').trim();
  if (vehicleId) {
    const byId = vehicles.findIndex((item) => String(item.vehicleId || '') === vehicleId);
    if (byId >= 0) return byId;
  }
  const vin = String(query.vin || '').trim().toUpperCase();
  if (vin) {
    const byVin = vehicles.findIndex((item) => String(item.vin || '').toUpperCase() === vin);
    if (byVin >= 0) return byVin;
  }
  const stock = String(query.stock || '').trim().toLowerCase();
  if (stock) {
    const byStock = vehicles.findIndex((item) => String(item.stock || '').toLowerCase() === stock);
    if (byStock >= 0) return byStock;
  }
  return -1;
}

export function hasVehicle(vehicles: TestDriveVehicleSnapshot[], candidate: TestDriveVehicleSnapshot): boolean {
  return vehicles.some((item) => snapshotsMatch(item, candidate) || (
    Boolean(candidate.vehicleId) && String(item.vehicleId || '') === String(candidate.vehicleId)
  ) || (
    Boolean(candidate.vin) && String(item.vin || '').toUpperCase() === String(candidate.vin).toUpperCase()
  ));
}
