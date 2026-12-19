/**
 * Utah dealer-location sales tax: Lehi/Orem lots, manual keep, flag off.
 */
import { computeStructure } from '../../src/services/dealDesk/calc';
import { dealSeedFromLead } from '../../src/services/dealDesk/fromLead';
import {
  dealerCityFromDeal,
  resolveDealerLocationTax,
  syncDealLocalityTax,
} from '../../src/services/dealDesk/localityTax';
import { UTAH_SALES_TAX_SOURCE } from '../../src/services/dealDesk/utahSalesTaxRates';

const FLAG = 'DEAL_DESK_LOCALITY_TAX';
const DEFAULT = 7.25;

afterEach(() => {
  delete process.env[FLAG];
});

describe('Utah dealer-location tax lookup', () => {
  test('cites the Tax Commission 2026 Q4 combined chart', () => {
    expect(UTAH_SALES_TAX_SOURCE.quarter).toBe('2026 Q4');
    expect(UTAH_SALES_TAX_SOURCE.effective).toBe('2026-10-01');
    expect(UTAH_SALES_TAX_SOURCE.url).toContain('26q4combined');
  });

  test('a Lehi-lot sale is 7.45% whatever the buyer city', () => {
    const deal = {
      customer: { address: { city: 'Salt Lake City', state: 'UT', zip: '84101' } },
      vehicle: { stockNumber: 'L23108', dealerCity: 'Lehi' },
    };
    expect(resolveDealerLocationTax(deal, DEFAULT)).toEqual({
      taxRate: 7.45,
      taxRateSource: 'dealer-location',
      taxLocality: 'Lehi',
    });
  });

  test('an Orem-lot sale uses Orem, including stock prefix M', () => {
    expect(dealerCityFromDeal({ vehicle: { stockNumber: 'M1234' } })).toBe('Orem');
    expect(resolveDealerLocationTax({ vehicle: { stockNumber: 'M1234' } }, DEFAULT)).toEqual({
      taxRate: 7.45,
      taxRateSource: 'dealer-location',
      taxLocality: 'Orem',
    });
    expect(resolveDealerLocationTax({ vehicle: { dealerCity: 'Orem' } }, DEFAULT).taxLocality).toBe('Orem');
  });

  test('no lot signal falls back to the Lehi dealer-city setting', () => {
    expect(resolveDealerLocationTax({ vehicle: {} }, DEFAULT)).toEqual({
      taxRate: 7.45,
      taxRateSource: 'dealer-location',
      taxLocality: 'Lehi',
    });
  });

  test('the flag turns dealer-location lookup off', () => {
    process.env[FLAG] = 'false';
    expect(resolveDealerLocationTax({ vehicle: { stockNumber: 'L100' } }, DEFAULT)).toEqual({
      taxRate: 7.25,
      taxRateSource: 'settings-default',
      taxLocality: null,
    });
  });
});

describe('syncDealLocalityTax', () => {
  test('an open Lehi-lot deal picks up 7.45% from the copied settings default', () => {
    const deal: any = {
      stage: 'structured',
      customer: { address: { city: 'Provo', state: 'UT' } },
      vehicle: { stockNumber: 'L889' },
      fourSquare: { salePrice: 25645, docFee: 397, taxRate: 7.25 },
    };
    expect(syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT })).toBe(true);
    expect(deal.fourSquare).toMatchObject({ taxRate: 7.45, taxRateSource: 'dealer-location', taxLocality: 'Lehi' });
  });

  test('a staff override is kept on a Lehi-lot deal', () => {
    const deal: any = {
      stage: 'working',
      vehicle: { stockNumber: 'L100', dealerCity: 'Lehi' },
      fourSquare: { taxRate: 7.45, taxRateSource: 'dealer-location', taxLocality: 'Lehi' },
    };
    syncDealLocalityTax(deal, {
      defaultTaxRate: DEFAULT,
      previousTaxRate: 7.45,
      previousSource: 'dealer-location',
      incomingTaxRate: 8,
      taxRateProvided: true,
    });
    expect(deal.fourSquare.taxRate).toBe(8);
    expect(deal.fourSquare.taxRateSource).toBe('manual');

    deal.vehicle.stockNumber = 'M200';
    expect(syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT, previousTaxRate: 8, previousSource: 'manual' })).toBe(false);
    expect(deal.fourSquare.taxRate).toBe(8);
    expect(deal.fourSquare.taxRateSource).toBe('manual');
  });

  test('echoing the stored rate is not treated as a manual override', () => {
    const deal: any = {
      stage: 'draft',
      vehicle: { stockNumber: 'L100' },
      fourSquare: { taxRate: 7.25 },
    };
    syncDealLocalityTax(deal, {
      defaultTaxRate: DEFAULT,
      previousTaxRate: 7.25,
      incomingTaxRate: 7.25,
      taxRateProvided: true,
    });
    expect(deal.fourSquare.taxRate).toBe(7.45);
    expect(deal.fourSquare.taxRateSource).toBe('dealer-location');
  });

  test('funded, cancelled, and dead deals are left alone', () => {
    for (const deal of [
      { stage: 'funded', vehicle: { stockNumber: 'L100' }, fourSquare: { taxRate: 7.25 } },
      { stage: 'cancelled', vehicle: { stockNumber: 'L100' }, fourSquare: { taxRate: 7.25 } },
      { stage: 'structured', dead: { at: new Date() }, vehicle: { stockNumber: 'L100' }, fourSquare: { taxRate: 7.25 } },
    ]) {
      expect(syncDealLocalityTax(deal, { defaultTaxRate: DEFAULT })).toBe(false);
      expect(deal.fourSquare.taxRate).toBe(7.25);
    }
  });
});

describe('deal #345 cash figures', () => {
  test('Lehi lot 7.45% on $25,645 + $397 is $1,940.13 tax', () => {
    const st = computeStructure({ salePrice: 25645, docFee: 397, taxRate: 7.45 });
    expect(st.taxableAmount).toBe(26042);
    expect(st.taxAmount).toBe(1940.13);
    expect(st.amountFinanced).toBe(27982.13);
  });
});

describe('lead seed', () => {
  test('inventory dealerCity Lehi seeds 7.45% even when the buyer lives elsewhere', () => {
    const seed = dealSeedFromLead(
      { firstName: 'Pat', lastName: 'Buyer', phone: '8015550100', vehicle: { stock: 'L100', vin: '1HGCM82633A004352' } },
      { vin: '1HGCM82633A004352', stockNumber: 'L100', dealerCity: 'Lehi', price: 25645 },
      { address: { street: '1 Center', city: 'Ogden', state: 'UT', postalCode: '84401' } },
      { defaultTaxRate: 7.25, defaultDocFee: 397 },
    );
    expect(seed.vehicle.dealerCity).toBe('Lehi');
    expect(seed.fourSquare).toMatchObject({ taxRate: 7.45, taxRateSource: 'dealer-location', taxLocality: 'Lehi' });
  });
});
