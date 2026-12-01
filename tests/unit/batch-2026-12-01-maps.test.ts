/**
 * Batch of 2026-12-01 (maps, batch B): the address forms' ZIP check and the
 * map spot saved on new and edited loads. Amazon Location is a stand-in.
 */
const mockPlacesSend = jest.fn();
jest.mock('@aws-sdk/client-geo-places', () => ({
  GeoPlacesClient: jest.fn().mockImplementation(() => ({ send: mockPlacesSend })),
  GeocodeCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
  GetPlaceCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
  ReverseGeocodeCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
  SuggestCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
}));

import fs from 'fs';
import path from 'path';
import { checkTypedAddress, resetAmazonPlacesForTests } from '../../src/services/amazonPlaces.service';
import { withStopPoint } from '../../src/services/loadStopPoint.service';
import mapPlacesController from '../../src/controllers/mapPlaces.controller';

/** An Amazon answer for a house (PointAddress) or a ZIP code (PostalCode). */
const house = (street: string, city: string, state: string, zip: string, lng = -118.25, lat = 34.05) => ({
  ResultItems: [{
    PlaceType: 'PointAddress',
    Position: [lng, lat],
    Address: { AddressNumber: street.split(' ')[0], Street: street.split(' ').slice(1).join(' '), Locality: city, Region: { Code: state }, PostalCode: zip, Country: { Code2: 'US' } },
  }],
});
const zipArea = (city: string, state: string, zip: string) => ({
  ResultItems: [{ PlaceType: 'PostalCode', Position: [-121.49, 38.58], Address: { Locality: city, Region: { Code: state }, PostalCode: zip, Country: { Code2: 'US' } } }],
});
const streetOnly = () => ({ ResultItems: [{ PlaceType: 'Street', Position: [-118.2, 34.1], Address: { Street: 'Oak St', Locality: 'Los Angeles', Region: { Code: 'CA' } } }] });

function call(handler: (req: any, res: any, next: any) => unknown, query: Record<string, string>) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { resolve({ status: this.statusCode, body }); return this; },
    };
    Promise.resolve(handler({ query }, res, reject)).catch(reject);
  });
}

beforeEach(() => {
  mockPlacesSend.mockReset();
  resetAmazonPlacesForTests();
  process.env.AMAZON_LOCATION_PLACES_ENABLED = 'true';
});
afterAll(() => {
  delete process.env.AMAZON_LOCATION_PLACES_ENABLED;
});

describe('address forms: what a typed address and ZIP really are', () => {
  it('finds the street address real ZIP and city, and the typed ZIP city (Los Angeles with Sacramento 95814)', async () => {
    mockPlacesSend.mockResolvedValueOnce(house('456 Oak Street', 'Los Angeles', 'CA', '90012')).mockResolvedValueOnce(zipArea('Sacramento', 'CA', '95814'));
    const check = await checkTypedAddress({ address: '456 Oak Street', city: 'Los Angeles', state: 'CA', zip: '95814' });
    expect(check).toEqual({ address: { zip: '90012', city: 'Los Angeles' }, zip: { city: 'Sacramento', state: 'CA' } });
    // The street is looked up without the ZIP, which may be the wrong one.
    expect(mockPlacesSend.mock.calls[0][0].input.QueryText).toBe('456 Oak Street, Los Angeles, CA');
    // Asked again within the hour: no new lookups.
    await checkTypedAddress({ address: '456 Oak Street', city: 'Los Angeles', state: 'CA', zip: '95814' });
    expect(mockPlacesSend).toHaveBeenCalledTimes(2);
  });

  it('a street-level guess (not the house) is not used', async () => {
    mockPlacesSend.mockResolvedValueOnce(streetOnly());
    const check = await checkTypedAddress({ address: '9999 Oak Street', city: 'Los Angeles', state: 'CA', zip: '' });
    expect(check).toEqual({ address: null, zip: null });
  });

  it('the route answers quietly when Amazon places are off or a lookup fails, never blocking the form', async () => {
    process.env.AMAZON_LOCATION_PLACES_ENABLED = 'false';
    expect((await call(mapPlacesController.checkAddressForForm, { address: '1 A St', city: 'Provo', state: 'UT', zip: '84601' })).body.data)
      .toEqual({ available: false, address: null, zip: null });
    process.env.AMAZON_LOCATION_PLACES_ENABLED = 'true';
    mockPlacesSend.mockRejectedValue(new Error('down'));
    expect((await call(mapPlacesController.checkAddressForForm, { address: '1 A St', city: 'Provo', state: 'UT', zip: '84601' })).body.data)
      .toEqual({ available: false, address: null, zip: null });
  });

  it('is open to signed-in customers and staff on the quote request routes, with the map lookup limit', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/customerQuoteRequest.routes.ts'), 'utf8');
    expect(routes).toContain('router.get("/address-check", mapPlaceLookupLimiter, mapPlacesController.checkAddressForForm);');
    expect(routes.indexOf('router.use(auth());')).toBeLessThan(routes.indexOf('"/address-check"'));
  });
});

describe('the map spot saved on new and edited loads', () => {
  const typed = { name: '', address: '456 Oak Street', city: 'Los Angeles', state: 'CA', zip: '90012' };

  it('a stop typed without a pin gets the house spot, marked as found from the address', async () => {
    mockPlacesSend.mockResolvedValueOnce(house('456 Oak Street', 'Los Angeles', 'CA', '90012', -118.2437123456, 34.0522123456));
    const saved = await withStopPoint({ ...typed });
    expect(saved).toEqual({ ...typed, coordinates: { lat: 34.0522123, lng: -118.2437123 }, coordinatesSource: 'address' });
  });

  it('nothing is stored when Amazon finds the house in another city, only a street, or places are off', async () => {
    mockPlacesSend.mockResolvedValueOnce(house('456 Oak Street', 'Inglewood', 'CA', '90302'));
    expect(await withStopPoint({ ...typed })).toEqual(typed);
    mockPlacesSend.mockResolvedValueOnce(streetOnly());
    expect(await withStopPoint({ ...typed, address: '9999 Oak Street' })).toEqual({ ...typed, address: '9999 Oak Street' });
    process.env.AMAZON_LOCATION_PLACES_ENABLED = 'false';
    expect(await withStopPoint({ ...typed })).toEqual(typed);
  });

  it("a dispatcher's pin is kept as it is, never looked up", async () => {
    const pin = { lat: 34.1, lng: -118.3 };
    expect(await withStopPoint({ ...typed, coordinates: pin })).toEqual({ ...typed, coordinates: pin });
    // A source the browser sent is never trusted.
    expect(await withStopPoint({ ...typed, coordinates: pin, coordinatesSource: 'address' } as any)).toEqual({ ...typed, coordinates: pin });
    expect(mockPlacesSend).not.toHaveBeenCalled();
  });

  it('editing: an address spot sent back unchanged is kept; a changed address is placed again', async () => {
    const spot = { lat: 34.0522123, lng: -118.2437123 };
    const stored = { ...typed, coordinates: spot, coordinatesSource: 'address' };
    expect(await withStopPoint({ ...typed, coordinates: spot }, stored)).toEqual({ ...typed, coordinates: spot, coordinatesSource: 'address' });
    expect(mockPlacesSend).not.toHaveBeenCalled();

    mockPlacesSend.mockResolvedValueOnce(house('789 Pine Street', 'Los Angeles', 'CA', '90013', -118.24, 34.04));
    expect(await withStopPoint({ ...typed, address: '789 Pine Street', coordinates: spot }, stored))
      .toEqual({ ...typed, address: '789 Pine Street', coordinates: { lat: 34.04, lng: -118.24 }, coordinatesSource: 'address' });

    // Changed to an address Amazon can't place exactly: the old spot is dropped, not kept.
    mockPlacesSend.mockResolvedValueOnce(streetOnly());
    expect(await withStopPoint({ ...typed, address: '1 Unknown Rd', coordinates: spot }, stored)).toEqual({ ...typed, address: '1 Unknown Rd' });
  });
});
