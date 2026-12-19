/**
 * Utah buyer-locality sales tax: Lehi 7.45%, settings fallback, manual keep.
 */
import { computeStructure } from '../../src/services/dealDesk/calc';
import { dealSeedFromLead } from '../../src/services/dealDesk/fromLead';
import {
  addressFromDeal,
  resolveBuyerLocalityTax,
  syncDealLocalityTax,
} from '../../src/services/dealDesk/localityTax';
import { UTAH_SALES_TAX_SOURCE } from '../../src/services/dealDesk/utahSalesTaxRates';

const FLAG = 'DEAL_DESK_LOCALITY_TAX';
const DEFAULT = 7.25;

afterEach(() => {
  delete process.env[FLAG];
});

describe('Utah locality tax lookup', () => {
  test('cites the Tax Commission 2026 Q4 combined chart', () => {
    expect(UTAH_SALES_TAX_SOURCE.quarter).toBe('2026 Q4');
    expect(UTAH_SALES_TAX_SOURCE.effective).toBe('2026-10-01');
    expect(UTAH_SALES_TAX_SOURCE.url).toContain('26q4combined');
  });

  test('a Lehi buyer uses the 7.45% combined rate', () => {
    expect(resolveBuyerLocalityTax({ city: 'Lehi', state: 'UT', zip: '84043' }, DEFAULT)).toEqual({
      taxRate: 7.45,
      taxRateSource: 'buyer-locality',
      taxLocality: 'Lehi',
    });
    expect(resolveBuyerLocalityTax({ zip: '84043' }, DEFAULT).taxRate).toBe(7.45);
  });

  test('no usable address falls back to the settings default', () => {
    expect(resolveBuyerLocalityTax({}, DEFAULT)).toEqual({
      taxRate: 7.25,
      taxRateSource: 'settings-default',
      taxLocality: null,
    });
    expect(resolveBuyerLocalityTax({ street: '123 Main' }, DEFAULT).taxRateSource).toBe('settings-default');
  });

  test('a non-Utah buyer keeps the settings default', () => {
    expect(resolveBuyerLocalityTax({ city: 'Las Vegas', state: 'NV', zip: '89101' }, DEFAULT)).toEqual({
      taxRate: 7.25,
      taxRateSource: 'settings-default',
      taxLocality: null,
    });
  });

  test('the flag turns locality lookup off', () => {
    process.env[FLAG] = 'false';
    expect(resolveBuyerLocalityTax({ city: 'Lehi', state: 'UT' }, DEFAULT).taxRate).toBe(7.25);
  });
});

describe('syncDealLocalityTax', () => {
  test('an open Lehi deal picks up 7.45% from the copied settings default', () => {
    const deal: any = {
      stage: 'structured',
      customer: { address: { city: 'Lehi', state: 'UT', zip: '84043' } },
      fourSquare: { salePrice: 25645, docFee: 397, taxRate: 7.25 },
    };
    expect(syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT })).toBe(true);
    expect(deal.fourSquare).toMatchObject({ taxRate: 7.45, taxRateSource: 'buyer-locality', taxLocality: 'Lehi' });
  });

  test('a buyer with no address stays on the settings default', () => {
    const deal: any = { stage: 'draft', customer: {}, fourSquare: { taxRate: 7.25 } };
    syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT });
    expect(deal.fourSquare).toMatchObject({ taxRate: 7.25, taxRateSource: 'settings-default', taxLocality: null });
  });

  test('a staff override is kept when the address is Lehi', () => {
    const deal: any = {
      stage: 'working',
      customer: { address: { city: 'Lehi', state: 'Utah', zip: '84043' } },
      fourSquare: { taxRate: 7.25, taxRateSource: 'buyer-locality', taxLocality: 'Lehi' },
    };
    syncDealLocalityTax(deal, {
      defaultTaxRate: DEFAULT,
      previousTaxRate: 7.45,
      previousSource: 'buyer-locality',
      incomingTaxRate: 8,
      taxRateProvided: true,
    });
    expect(deal.fourSquare.taxRate).toBe(8);
    expect(deal.fourSquare.taxRateSource).toBe('manual');

    deal.customer.address.city = 'Orem';
    expect(syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT, previousTaxRate: 8, previousSource: 'manual' })).toBe(false);
    expect(deal.fourSquare.taxRate).toBe(8);
    expect(deal.fourSquare.taxRateSource).toBe('manual');
  });

  test('echoing the stored rate is not treated as a manual override', () => {
    const deal: any = {
      stage: 'draft',
      customer: { address: { city: 'Lehi', state: 'UT', zip: '84043' } },
      fourSquare: { taxRate: 7.25 },
    };
    syncDealLocalityTax(deal, {
      defaultTaxRate: DEFAULT,
      previousTaxRate: 7.25,
      incomingTaxRate: 7.25,
      taxRateProvided: true,
    });
    expect(deal.fourSquare.taxRate).toBe(7.45);
    expect(deal.fourSquare.taxRateSource).toBe('buyer-locality');
  });

  test('funded, cancelled, and dead deals are left alone', () => {
    for (const deal of [
      { stage: 'funded', customer: { address: { city: 'Lehi', state: 'UT' } }, fourSquare: { taxRate: 7.25 } },
      { stage: 'cancelled', customer: { address: { city: 'Lehi', state: 'UT' } }, fourSquare: { taxRate: 7.25 } },
      { stage: 'structured', dead: { at: new Date() }, customer: { address: { city: 'Lehi', state: 'UT' } }, fourSquare: { taxRate: 7.25 } },
    ]) {
      expect(syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT })).toBe(false);
      expect(deal.fourSquare.taxRate).toBe(7.25);
    }
  });
});

describe('deal #345 cash figures', () => {
  test('Lehi 7.45% on $25,645 + $397 is $1,940.13 tax', () => {
    const st = computeStructure({ salePrice: 25645, docFee: 397, taxRate: 7.45 });
    expect(st.taxableAmount).toBe(26042);
    expect(st.taxAmount).toBe(1940.13);
    expect(st.amountFinanced).toBe(27982.13);
  });
});

describe('lead seed', () => {
  test('a linked Lehi customer seeds 7.45% instead of the settings default', () => {
    const seed = dealSeedFromLead(
      { firstName: 'Pat', lastName: 'Buyer', phone: '8015550100' },
      null,
      { address: { street: '1 Center', city: 'Lehi', state: 'UT', postalCode: '84043' } },
      { defaultTaxRate: 7.25, defaultDocFee: 397 },
    );
    expect(seed.fourSquare).toMatchObject({ taxRate: 7.45, taxRateSource: 'buyer-locality', taxLocality: 'Lehi' });
  });
});

describe('address parsing', () => {
  test('a street line with Lehi UT 84043 is enough', () => {
    const address = addressFromDeal({ customer: { address: { street: '100 State St, Lehi, UT 84043' } } });
    expect(resolveBuyerLocalityTax(address, DEFAULT).taxLocality).toBe('Lehi');
    expect(resolveBuyerLocalityTax(addressFromDeal({ customer: { address: { street: '55 W Center St, Lehi UT' } } }), DEFAULT).taxRate).toBe(7.45);
  });
});
