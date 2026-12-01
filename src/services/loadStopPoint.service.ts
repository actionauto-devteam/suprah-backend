import { amazonPlacesSettings, positionOfStreetAddress } from "./amazonPlaces.service";
import logger from "../utils/logger";

/*
 * The map spot of a load stop typed without a map pin (2026-12-01). When staff
 * save a new or edited load, its street address is looked up once with Amazon
 * Location and the spot is stored with coordinatesSource "address", so every
 * screen and the best route use the same spot instead of each guessing on its
 * own. Only a match on the house itself, in the typed city and state, is
 * stored; anything less stays unplaced (the screens keep looking it up).
 * A dispatcher's pin is never replaced. A stored address spot is looked up
 * again when the address changes. Existing loads are left as they are.
 */

export const ADDRESS_SPOT = "address" as const;

type Spot = { lat: number; lng: number };
type StopPlace = {
  address?: unknown;
  city?: unknown;
  state?: unknown;
  coordinates?: Spot | null;
  coordinatesSource?: unknown;
};

const sameText = (a: unknown, b: unknown) =>
  String(a ?? "").trim().replace(/\s+/g, " ").toLowerCase() === String(b ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const sameSpot = (a: Spot | null | undefined, b: Spot | null | undefined) =>
  !!a && !!b && Math.abs(Number(a.lat) - Number(b.lat)) < 1e-7 && Math.abs(Number(a.lng) - Number(b.lng)) < 1e-7;

/** The house's spot for a typed street address, or null (not found exactly, places off, or a failed lookup). */
export async function addressSpot(place: StopPlace): Promise<Spot | null> {
  const settings = amazonPlacesSettings();
  if (!settings.enabled) return null;
  const street = String(place.address ?? "").trim();
  const city = String(place.city ?? "").trim();
  const state = String(place.state ?? "").trim().toUpperCase();
  if (!street || !city || !/^[A-Z]{2}$/.test(state)) return null;
  try {
    const found = await positionOfStreetAddress(`${street}, ${city}, ${state}`, settings);
    if (!found || found.state !== state || !sameText(found.city, city)) return null;
    return { lat: Number(found.position.lat.toFixed(7)), lng: Number(found.position.lng.toFixed(7)) };
  } catch {
    logger.warn("A load stop's address couldn't be placed on the map; it stays unplaced");
    return null;
  }
}

/**
 * The stop as it should be saved. `saved` is the stop already on the load
 * (when editing), so a stored address spot sent back unchanged is told apart
 * from a pin the dispatcher placed.
 */
export async function withStopPoint<T extends StopPlace>(
  place: T,
  saved?: StopPlace | null,
): Promise<Omit<T, "coordinates" | "coordinatesSource"> & { coordinates?: Spot; coordinatesSource?: typeof ADDRESS_SPOT }> {
  const { coordinates, coordinatesSource: _ignored, ...rest } = place;
  const savedAddressSpot = saved?.coordinatesSource === ADDRESS_SPOT ? saved.coordinates ?? null : null;

  if (coordinates) {
    // A spot that isn't the stored address spot is the dispatcher's pin.
    if (!sameSpot(coordinates, savedAddressSpot)) return { ...rest, coordinates };
    const sameAddress = (["address", "city", "state"] as const).every((key) => sameText(place[key], saved?.[key]));
    if (sameAddress) return { ...rest, coordinates, coordinatesSource: ADDRESS_SPOT };
    // The address changed since its spot was found: find it again.
  }

  const spot = await addressSpot(place);
  return spot ? { ...rest, coordinates: spot, coordinatesSource: ADDRESS_SPOT } : { ...rest };
}
