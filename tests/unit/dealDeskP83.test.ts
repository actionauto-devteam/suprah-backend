import { Types } from 'mongoose';
import { dealSeedFromLead } from '../../src/services/dealDesk/fromLead';
import { stageLabelOf } from '../../src/services/dealDesk/serialize';
import { _internal } from '../../src/controllers/dealDesk.controller';

const { permissionsFor } = _internal;

const me = { id: '64b000000000000000000001', name: 'Mia Manager' };
const fm = { id: '64b000000000000000000002', name: 'Finn Finance' };
const rep = { id: '64b000000000000000000003', name: 'Sam Sales' };

const roles = (over: Partial<{ isAdmin: boolean; isManager: boolean; isReviewer: boolean; isFm: boolean }> = {}) => {
  const r = { isAdmin: false, isManager: false, isReviewer: false, isFm: false, ...over };
  return { ...r, isStaff: r.isManager || r.isReviewer || r.isFm };
};

const dealAt = (stage: string, purchaseType?: 'cash' | 'finance', extra: Record<string, unknown> = {}) => ({
  stage,
  salesperson: { id: rep.id, name: rep.name },
  createdBy: { id: rep.id, name: rep.name },
  fourSquare: purchaseType ? { purchaseType } : {},
  ...extra,
});

describe('Start Deal seed from a CRM lead', () => {
  test('uses the inventory vehicle and the customer record when the lead has them', () => {
    const leadId = new Types.ObjectId();
    const seed = dealSeedFromLead(
      { _id: leadId, firstName: 'Unknown', lastName: 'Rivera', email: ' Ana.Rivera@Example.COM ', phone: '(801) 555-0101', address: '1 Old St', source: 'Cars.com', vehicle: { year: '2022', make: 'Toyota', model: 'Tacoma', vin: '1HGCM82633A004352', stock: 'M1234' } },
      { vin: '1hgcm82633a004352', year: 2022, make: 'Toyota', modelName: 'Tacoma', trim: 'TRD Off-Road', exteriorColor: 'Lunar Rock', stockNumber: 'M1234', price: 38995, mileage: 21000, certified: true, isNewVehicle: false },
      { address: { street: '12 Main St', city: 'Orem', state: 'UT', postalCode: '84058' }, dateOfBirth: new Date('1990-04-02T00:00:00Z') },
      { defaultTaxRate: 7.25, defaultDocFee: 399 },
    );
    expect(seed.customer).toEqual({
      lastName: 'Rivera',
      email: 'ana.rivera@example.com',
      phone: '(801) 555-0101',
      dob: new Date('1990-04-02T00:00:00Z'),
      address: { street: '12 Main St', city: 'Orem', state: 'UT', zip: '84058' },
      leadId,
    });
    expect(seed.vehicle).toEqual({ vin: '1HGCM82633A004352', stockNumber: 'M1234', year: 2022, make: 'Toyota', model: 'Tacoma', trim: 'TRD Off-Road', color: 'Lunar Rock', mileage: 21000, price: 38995, condition: 'cpo' });
    expect(seed.fourSquare).toEqual({ salePrice: 38995, taxRate: 7.45, docFee: 399, taxRateSource: 'dealer-location', taxLocality: 'Orem' });
    expect(seed.worksheet).toEqual({ leadSource: 'Cars.com' });
  });

  test('falls back to the vehicle typed on the lead and cleans up its text', () => {
    const seed = dealSeedFromLead(
      { _id: new Types.ObjectId(), firstName: 'Jo', lastName: '', email: 'not-an-email', phone: '', address: '  55 W Center St, Lehi UT  ', vehicle: { year: '2021', make: 'Ford', model: 'F-150', trim: 'XLT', vin: 'ABC123', stock: 'L889', condition: 'Certified Pre-Owned', odometer: '45,000 mi', price: '$24,995' } },
      null,
      null,
      {},
    );
    expect(seed.customer).toEqual({ firstName: 'Jo', address: { street: '55 W Center St, Lehi UT' }, leadId: expect.any(Types.ObjectId) });
    expect(seed.vehicle).toEqual({ stockNumber: 'L889', year: 2021, make: 'Ford', model: 'F-150', trim: 'XLT', mileage: 45000, price: 24995, condition: 'cpo' });
    expect(seed.fourSquare).toEqual({ salePrice: 24995, taxRate: 7.45, taxRateSource: 'dealer-location', taxLocality: 'Lehi' });
    expect(seed.worksheet).toEqual({});
  });

  test('drops values that are not real numbers, years or conditions', () => {
    const seed = dealSeedFromLead(
      { _id: new Types.ObjectId(), firstName: 'unknown', lastName: 'UNKNOWN', vehicle: { year: 'n/a', make: 'Kia', model: 'Soul', condition: 'great', odometer: 'call', price: 'Call for price' } },
      null,
      null,
      { defaultTaxRate: 0, defaultDocFee: 0 },
    );
    expect(seed.customer.firstName).toBeUndefined();
    expect(seed.customer.lastName).toBeUndefined();
    expect(seed.vehicle).toEqual({ make: 'Kia', model: 'Soul' });
    expect(seed.fourSquare).toEqual({ taxRate: 7.45, docFee: 0, taxRateSource: 'dealer-location', taxLocality: 'Lehi' });
  });

  test('leaves out an email that belongs to the lead provider, not the customer', () => {
    const seed = dealSeedFromLead({ _id: new Types.ObjectId(), firstName: 'Lee', email: 'leads@provider.example.com', identityEmailExcluded: true, phone: '8015550111' }, null, null, {});
    expect(seed.customer.email).toBeUndefined();
    expect(seed.customer.phone).toBe('8015550111');
  });

  test('only trusts the linked inventory car when its VIN or stock number matches the lead', () => {
    const car = { vin: '1HGCM82633A004352', year: 2023, make: 'Toyota', modelName: 'Camry', stockNumber: 'L5501', price: 27995 };
    const byStock = dealSeedFromLead({ _id: new Types.ObjectId(), vehicle: { year: '2023', make: 'Toyota', model: 'Camry', stock: 'l5501' } }, car, null, {});
    expect(byStock.vehicle).toMatchObject({ vin: '1HGCM82633A004352', stockNumber: 'L5501', price: 27995 });
    const guessed = dealSeedFromLead({ _id: new Types.ObjectId(), vehicle: { year: '2023', make: 'Toyota', model: 'Camry' } }, car, null, {});
    expect(guessed.vehicle).toEqual({ year: 2023, make: 'Toyota', model: 'Camry' });
    expect(guessed.fourSquare).toEqual({ taxRate: 7.45, taxRateSource: 'dealer-location', taxLocality: 'Lehi' });
    const otherVin = dealSeedFromLead({ _id: new Types.ObjectId(), vehicle: { vin: '2T1BURHE5JC123456', stock: 'L5501', year: '2018', make: 'Toyota', model: 'Corolla' } }, car, null, {});
    expect(otherVin.vehicle).toMatchObject({ vin: '2T1BURHE5JC123456', model: 'Corolla' });
  });

  test('marks a new inventory vehicle as new and a plain one as used', () => {
    const lead = { _id: new Types.ObjectId(), vehicle: { vin: '1HGCM82633A004352' } };
    expect(dealSeedFromLead(lead, { vin: '1HGCM82633A004352', year: 2025, make: 'Kia', modelName: 'K5', isNewVehicle: true, certified: true, mileage: 0 }, null, {}).vehicle).toMatchObject({ condition: 'new', mileage: 0 });
    expect(dealSeedFromLead(lead, { vin: '1HGCM82633A004352', year: 2018, make: 'Kia', modelName: 'K5' }, null, {}).vehicle.condition).toBe('used');
  });
});

describe('Mark sold and Close as declined permissions', () => {
  const soldStages = ['draft', 'submitted', 'picked_up', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'in_fi'];

  test('a manager can mark a cash deal sold from any open step', () => {
    for (const stage of soldStages) expect(permissionsFor(dealAt(stage, 'cash'), me, roles({ isManager: true, isReviewer: true })).markSold).toBe(true);
    for (const stage of ['processing', 'signed', 'funded', 'cancelled']) expect(permissionsFor(dealAt(stage, 'cash'), me, roles({ isManager: true, isReviewer: true })).markSold).toBe(false);
  });

  test('only cash deals get Mark sold', () => {
    expect(permissionsFor(dealAt('structured', 'finance'), me, roles({ isManager: true, isReviewer: true })).markSold).toBe(false);
    expect(permissionsFor(dealAt('structured'), me, roles({ isManager: true, isReviewer: true })).markSold).toBe(false);
  });

  test('the deal’s Finance Manager can mark it sold, the desk and the salesperson cannot', () => {
    expect(permissionsFor(dealAt('in_fi', 'cash', { financeManager: { id: fm.id, name: fm.name } }), fm, roles({ isFm: true })).markSold).toBe(true);
    expect(permissionsFor(dealAt('structured', 'cash'), fm, roles({ isFm: true })).markSold).toBe(false);
    expect(permissionsFor(dealAt('structured', 'cash'), me, roles({ isReviewer: true })).markSold).toBe(false);
    expect(permissionsFor(dealAt('structured', 'cash'), rep, roles()).markSold).toBe(false);
  });

  test('Close as declined follows who can cancel, minus AI processing', () => {
    expect(permissionsFor(dealAt('structured'), me, roles({ isReviewer: true })).decline).toBe(true);
    expect(permissionsFor(dealAt('draft'), rep, roles()).decline).toBe(true);
    expect(permissionsFor(dealAt('in_fi', undefined, { financeManager: { id: fm.id, name: fm.name } }), fm, roles({ isFm: true })).decline).toBe(true);
    expect(permissionsFor(dealAt('processing'), me, roles({ isReviewer: true })).decline).toBe(false);
    for (const stage of ['signed', 'funded', 'cancelled']) expect(permissionsFor(dealAt(stage), me, roles({ isManager: true, isReviewer: true })).decline).toBe(false);
    expect(permissionsFor(dealAt('structured'), { id: '64b000000000000000000009', name: 'Other' }, roles()).decline).toBe(false);
  });
});

describe('Closed deal labels', () => {
  test('declined and sold deals read as Declined and Sold', () => {
    expect(stageLabelOf('cancelled', 'declined')).toBe('Declined');
    expect(stageLabelOf('funded', 'sold')).toBe('Sold');
    expect(stageLabelOf('cancelled', null)).toBe('Cancelled');
    expect(stageLabelOf('funded', undefined)).toBe('Funded');
    expect(stageLabelOf('cancelled', 'sold')).toBe('Cancelled');
    expect(stageLabelOf('in_fi', 'declined')).toBe('In F&I');
  });
});
