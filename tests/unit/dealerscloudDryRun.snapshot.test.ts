import { parseSnapshot, splitPersonName } from '../../src/workers/dealerscloudDryRun/snapshot';
import { collectSensitiveKeys } from '../../src/workers/dealerscloudDryRun/sensitive';

const SAFE = {
  buyer: {
    name: 'Dana Cole',
    cell: '+18015550142',
    email: 'dana@example.com',
    address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101' },
  },
  coBuyer: null,
  salesperson: 'Sam Sales',
  leadSource: 'Website',
  vehicle: { stock: 'A2201', vin: '1HGBH41JXMN109186', year: 2021, make: 'Honda', model: 'Accord', mileage: 34021 },
  trades: [],
  sellingPrice: 21450,
  fees: { docFee: 399, otherFees: 125 },
  cashDown: 1500,
  rebates: [],
  lender: 'Example Credit Union',
  rate: 6.49,
  term: 72,
  payment: 347.18,
  amountFinanced: 19640,
  cashDeal: false,
  backendProducts: [],
};

describe('DealersCloud dry-run snapshot validation', () => {
  test('accepts a Phase A snapshot and a wrapped dcHandoff payload', () => {
    expect(parseSnapshot(SAFE).buyer.name).toBe('Dana Cole');
    expect(parseSnapshot({ dcHandoff: { snapshot: SAFE } }).vehicle.stock).toBe('A2201');
    expect(parseSnapshot({ data: { deal: { dcHandoff: { snapshot: SAFE } } } }).cashDeal).toBe(false);
  });

  test('rejects SSN, DOB, DL, income, and credit keys anywhere in the snapshot', () => {
    const forbidden = [
      { ...SAFE, ssn: '111-22-9012' },
      { ...SAFE, buyer: { ...SAFE.buyer, dob: '1984-07-19' } },
      { ...SAFE, buyer: { ...SAFE.buyer, dlNumber: 'D9988771' } },
      { ...SAFE, income: 8450 },
      { ...SAFE, creditScore: 642 },
      { ...SAFE, creditReport: 'packet' },
    ];
    for (const row of forbidden) {
      expect(() => parseSnapshot(row)).toThrow(/sensitive field/);
      expect(collectSensitiveKeys(row).length).toBeGreaterThan(0);
    }
  });

  test('requires a buyer name', () => {
    expect(() => parseSnapshot({ ...SAFE, buyer: { ...SAFE.buyer, name: '' } })).toThrow(/buyer name/);
  });

  test('splits buyer names into first, middle, and last', () => {
    expect(splitPersonName('Dana Cole')).toEqual({ first: 'Dana', middle: null, last: 'Cole' });
    expect(splitPersonName('Dana Marie Cole')).toEqual({ first: 'Dana', middle: 'Marie', last: 'Cole' });
  });
});
