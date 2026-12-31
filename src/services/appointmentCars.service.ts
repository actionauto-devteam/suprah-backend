/**
 * The cars on an appointment (2026-12-15).
 *
 * A car can be saved on the appointment itself (picked in the Schedule form, a
 * website test drive or an online booking) or only on the customer's lead.
 * Staff find an appointment by its car, so every way of saving one is read
 * here, in the same order the customer's texts use: the appointment's own cars
 * first, then the lead's.
 *
 * Where a car is comes from Inventory. Staff can write a different place for
 * one visit (the car is at another lot, or at the customer's); it's saved on
 * the appointment only, so Inventory stays as it is.
 */
import mongoose from 'mongoose';
import Vehicle from '../models/Vehicle.model';
import Lead from '../models/lead.model';
import { ApiError } from '../utils/ApiError';
import { orgIdVariants } from '../utils/crmStaff';

const LIST_FIELDS = 'year make modelName trim stockNumber vin dealerCity dealerState dealerZip';
const MOST_CARS = 30;
const MOST_LOCATION_LETTERS = 200;

export interface AppointmentCar {
  /** What a place for this visit is saved under: the Inventory id, or the name of a car that's only on the lead. */
  key: string;
  vehicleId: string | null;
  name: string;
  year: string;
  make: string;
  model: string;
  trim: string;
  stockNumber: string;
  vin: string;
  /** Where Inventory says the car is; empty when it doesn't say. */
  inventoryLocation: string;
  /** Where the car is for this visit: what staff wrote, else Inventory's. */
  location: string;
  /** Saved on the appointment, or only on the customer's lead. */
  source: 'appointment' | 'lead';
}

export interface AppointmentCarDetail extends AppointmentCar {
  image: string;
  price: number;
}

export interface CarLocation {
  car: string;
  location: string;
}

interface CarFields {
  _id?: unknown;
  organizationId?: unknown;
  leadId?: unknown;
  vehicleId?: unknown;
  vehicleIds?: unknown;
  carLocations?: unknown;
}

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());
const idOf = (value: unknown): string => {
  const id = value && typeof value === 'object' && '_id' in value ? (value as { _id?: unknown })._id : value;
  return mongoose.isValidObjectId(id) ? String(id) : '';
};

/** The appointment's own cars, each once, in the order they were added. */
export function savedVehicleIds(appointment: CarFields): string[] {
  const list = Array.isArray(appointment.vehicleIds) ? appointment.vehicleIds : [];
  return [...new Set([...list, appointment.vehicleId].map(idOf).filter(Boolean))];
}

/** Written the way the Inventory page writes it. */
function inventoryLocation(vehicle: any): string {
  const city = text(vehicle?.dealerCity);
  return city ? [city, text(vehicle.dealerState), text(vehicle.dealerZip)].filter(Boolean).join(', ') : '';
}

function savedLocations(appointment: CarFields): Map<string, string> {
  const rows = Array.isArray(appointment.carLocations) ? appointment.carLocations : [];
  return new Map(rows.map((row: any): [string, string] => [text(row?.car), text(row?.location)]).filter(([car, location]) => car && location));
}

function carOf(
  details: { year?: unknown; make?: unknown; model?: unknown; trim?: unknown; stockNumber?: unknown; vin?: unknown },
  extra: { vehicleId: string | null; inventoryLocation: string; source: AppointmentCar['source'] },
  places: Map<string, string>,
): AppointmentCar {
  const [year, make, model, trim] = [details.year, details.make, details.model, details.trim].map(text);
  const name = [year, make, model, trim].filter(Boolean).join(' ');
  const key = extra.vehicleId || `lead:${name.toLowerCase()}`;
  return {
    key, name, year, make, model, trim,
    stockNumber: text(details.stockNumber),
    vin: text(details.vin).toUpperCase(),
    ...extra,
    location: places.get(key) || extra.inventoryLocation,
  };
}

const fromInventory = (vehicle: any, source: AppointmentCar['source'], places: Map<string, string>) =>
  carOf({ ...vehicle, model: vehicle.modelName }, { vehicleId: idOf(vehicle), inventoryLocation: inventoryLocation(vehicle), source }, places);

async function vehiclesById(orgId: string, ids: string[], fields: string): Promise<Map<string, any>> {
  if (!ids.length) return new Map();
  const rows: any[] = await Vehicle.find({ _id: { $in: ids }, organizationId: orgId }).select(fields).lean();
  return new Map(rows.map((row) => [idOf(row), row]));
}

/** Every appointment's cars, with at most three small reads however long the list is. */
async function readCars(orgId: string, appointments: CarFields[], fields: string) {
  const ownIds = appointments.map(savedVehicleIds);
  const vehicles = await vehiclesById(orgId, [...new Set(ownIds.flat())], fields);
  const own = ownIds.map((ids) => ids.map((id) => vehicles.get(id)).filter(Boolean));

  const leadIds = [...new Set(appointments.map((appointment, index) => (own[index].length ? '' : idOf(appointment.leadId))).filter(Boolean))];
  const leads: any[] = leadIds.length
    ? await Lead.find({ _id: { $in: leadIds }, organizationId: { $in: orgIdVariants(orgId) } }).select('vehicle vehicleId').lean()
    : [];
  const leadById = new Map(leads.map((lead) => [idOf(lead), lead]));
  const onLeads = await vehiclesById(
    orgId,
    [...new Set(leads.map((lead) => idOf(lead.vehicleId)).filter((id) => id && !vehicles.has(id)))],
    fields,
  );

  return appointments.map((appointment, index) => {
    const places = savedLocations(appointment);
    if (own[index].length) return own[index].map((vehicle) => ({ car: fromInventory(vehicle, 'appointment', places), vehicle }));
    const lead = leadById.get(idOf(appointment.leadId));
    if (!lead) return [];
    const vehicleId = idOf(lead.vehicleId);
    const vehicle = onLeads.get(vehicleId) || vehicles.get(vehicleId);
    if (vehicle) return [{ car: fromInventory(vehicle, 'lead', places), vehicle }];
    const typed = lead.vehicle || {};
    const car = carOf({ ...typed, stockNumber: typed.stock }, { vehicleId: null, inventoryLocation: '', source: 'lead' }, places);
    return car.name || car.stockNumber || car.vin ? [{ car, vehicle: null }] : [];
  });
}

/** One appointment's cars. */
export async function carsOfAppointment(orgId: string, appointment: CarFields): Promise<AppointmentCar[]> {
  const [cars] = await readCars(orgId, [appointment], LIST_FIELDS);
  return cars.map(({ car }) => car);
}

/** One appointment's cars with a photo and price, for its window. */
export async function carDetailsOfAppointment(orgId: string, appointment: CarFields): Promise<AppointmentCarDetail[]> {
  const [cars] = await readCars(orgId, [appointment], `${LIST_FIELDS} price images`);
  return cars.map(({ car, vehicle }) => ({
    ...car,
    image: text(Array.isArray(vehicle?.images) ? vehicle.images[0] : ''),
    price: Number(vehicle?.price) || 0,
  }));
}

/** Adds `cars` to each listed appointment, so the page can show them and find an appointment by its car. */
export async function withCars<T extends CarFields>(orgId: string, appointments: T[]): Promise<Array<T & { cars: AppointmentCar[] }>> {
  if (!appointments.length) return [];
  const cars = await readCars(orgId, appointments, LIST_FIELDS);
  return appointments.map((appointment, index) => ({ ...appointment, cars: cars[index].map(({ car }) => car) }));
}

/** Takes the car fields out of an edit, so only checked values are saved. */
export function takeCarRequest<T extends Record<string, any>>(data: T): { rest: T; vehicleIds: unknown; carLocations: unknown } {
  const { vehicleIds, carLocations, ...rest } = (data || {}) as Record<string, any>;
  return { rest: rest as T, vehicleIds, carLocations };
}

/** The cars staff picked, as long as every one is in this dealership's inventory. */
export async function checkedVehicleIds(orgId: string, picked: unknown): Promise<string[]> {
  if (!Array.isArray(picked)) throw new ApiError(400, 'Pick the cars from your inventory.');
  const ids = [...new Set(picked.map(idOf))];
  if (ids.includes('')) throw new ApiError(400, 'Pick the cars from your inventory.');
  if (ids.length > MOST_CARS) throw new ApiError(400, `An appointment can have up to ${MOST_CARS} cars.`);
  const found = await vehiclesById(orgId, ids, '_id');
  if (ids.some((id) => !found.has(id))) throw new ApiError(400, "One of those cars isn't in your inventory anymore. Remove it and pick again.");
  return ids;
}

/** A car that came along with the lead, not picked by anyone: left out when it isn't in this dealership's inventory. */
export async function ownVehicleId(orgId: string, id: unknown): Promise<string | undefined> {
  const vehicleId = idOf(id);
  return vehicleId && (await vehiclesById(orgId, [vehicleId], '_id')).has(vehicleId) ? vehicleId : undefined;
}

/** The places worth saving: for cars on this appointment, and only where they differ from Inventory. */
export function checkedCarLocations(requested: unknown, cars: AppointmentCar[]): CarLocation[] {
  const places = savedLocations({ carLocations: requested });
  return cars
    .map((car) => ({ car: car.key, location: (places.get(car.key) || '').replace(/\s+/g, ' ').slice(0, MOST_LOCATION_LETTERS).trim(), inventory: car.inventoryLocation }))
    .filter(({ location, inventory }) => location && location.toLowerCase() !== inventory.toLowerCase())
    .map(({ car, location }) => ({ car, location }));
}

/** The same cars, at the places just saved. */
export function withCarLocations(cars: AppointmentCar[], saved: CarLocation[]): AppointmentCar[] {
  const places = savedLocations({ carLocations: saved });
  return cars.map((car) => ({ ...car, location: places.get(car.key) || car.inventoryLocation }));
}

/** For the change history: "2022 Honda Civic, 2023 Toyota Camry". */
export const carNames = (cars: AppointmentCar[]): string => cars.map((car) => car.name || car.stockNumber || car.vin).join(', ');

/** For the change history: "2022 Honda Civic: Lehi lot". Only places staff wrote. */
export const carPlaces = (cars: AppointmentCar[]): string =>
  cars.filter((car) => car.location && car.location !== car.inventoryLocation).map((car) => `${car.name || car.stockNumber || car.vin}: ${car.location}`).join('; ');
