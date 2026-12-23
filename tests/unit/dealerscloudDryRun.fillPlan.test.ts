import { parseSnapshot } from '../../src/workers/dealerscloudDryRun/snapshot';
import { buildFillPlan, sectionsInPlan } from '../../src/workers/dealerscloudDryRun/fillPlan';
import { DC_HANDOFF_SECTIONS } from '../../src/workers/dealerscloudDryRun/types';
import { assertPlanNeverTargetsSave } from '../../src/workers/dealerscloudDryRun/safety';

function financeSnapshot(overrides: Record<string, unknown> = {}) {
  return parseSnapshot({
    buyer: {
      name: 'Dana Cole',
      cell: '+18015550142',
      email: 'dana@example.com',
      address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101' },
    },
    coBuyer: {
      name: 'Riley Cole',
      cell: '+18015550199',
      email: 'riley@example.com',
      relationship: 'Spouse',
      address: { street: '10 S Main', city: 'Salt Lake City', state: 'UT', zip: '84101' },
    },
    salesperson: 'Sam Sales',
    leadSource: 'Website',
    vehicle: { stock: 'A2201', vin: '1HGBH41JXMN109186', year: 2021, make: 'Honda', model: 'Accord', mileage: 34021 },
    trades: [{ vin: '1FAHP3F22CL000001', ymm: '2012 Ford Focus', mileage: 88012, allowance: 4200, payoff: 1800, lienholder: 'Credit Union One' }],
    sellingPrice: 21450,
    fees: { docFee: 399, otherFees: 125 },
    cashDown: 1500,
    rebates: [{ name: 'Military', amount: 500 }],
    lender: 'Example Credit Union',
    rate: 6.49,
    term: 72,
    payment: 347.18,
    amountFinanced: 19640,
    cashDeal: false,
    backendProducts: [
      { name: 'GAP', price: 895, cost: 310 },
      { name: 'VSC', price: 1495, cost: 700 },
    ],
    ...overrides,
  });
}

describe('DealersCloud dry-run fill plan', () => {
  test('covers all 11 sections for a finance deal with co-buyer, trade, rebate, and backend products', () => {
    const plan = buildFillPlan(financeSnapshot());
    expect(sectionsInPlan(plan)).toEqual([...DC_HANDOFF_SECTIONS]);
    expect(plan.neverSave).toBe(true);
    expect(plan.saveAction.planned).toBe(false);
    expect(plan.cashDeal).toBe(false);
    expect(plan.fields.some((f) => f.field === 'dealType' && f.value === 'Finance')).toBe(true);
    expect(plan.fields.some((f) => f.field === 'lender' && f.value === 'Example Credit Union')).toBe(true);
    expect(plan.fields.some((f) => f.field === 'coBuyer.enabled' && f.value === true)).toBe(true);
    expect(plan.fields.some((f) => f.field === 'trade1.vin')).toBe(true);
    expect(plan.fields.some((f) => f.field === 'rebate1.amount' && f.value === '500.00')).toBe(true);
    expect(plan.fields.some((f) => f.field === 'product1.name' && f.value === 'GAP')).toBe(true);
    expect(plan.fields.some((f) => f.field === 'product2.name' && f.value === 'VSC')).toBe(true);
    expect(plan.fields.some((f) => f.field === 'dealStatus' && f.value === 'Prospect')).toBe(true);
    expect(plan.fields.some((f) => f.selectorKey === 'mainSave')).toBe(false);
    assertPlanNeverTargetsSave(plan);
  });

  test('maps a cash deal without lender, rate, term, or payment', () => {
    const plan = buildFillPlan(
      financeSnapshot({
        cashDeal: true,
        lender: 'Cash',
        rate: null,
        term: null,
        payment: null,
        amountFinanced: null,
        coBuyer: null,
      }),
    );
    expect(plan.cashDeal).toBe(true);
    expect(plan.fields.find((f) => f.field === 'dealType')?.value).toBe('Cash');
    expect(plan.fields.find((f) => f.field === 'rate')?.planStatus).toBe('skipped_empty');
    expect(plan.fields.find((f) => f.field === 'term')?.planStatus).toBe('skipped_empty');
    expect(plan.fields.find((f) => f.field === 'payment')?.planStatus).toBe('skipped_empty');
    expect(plan.fields.find((f) => f.section === 'co_buyer' && f.field === 'coBuyer')?.planStatus).toBe('skipped_empty');
  });

  test('plans duplicate customer search by phone, email, and name before filling', () => {
    const plan = buildFillPlan(financeSnapshot());
    expect(plan.customerSearch.purpose).toBe('detect_duplicates_before_fill');
    expect(plan.customerSearch.queries.map((q) => q.by)).toEqual(['phone', 'email', 'name']);
    expect(plan.customerSearch.queries.every((q) => q.present)).toBe(true);
    const searchFields = plan.fields.filter((f) => f.section === 'customer_search').map((f) => f.field);
    expect(searchFields).toEqual([
      'openBuyer',
      'selectBuyer',
      'search.phone',
      'search.email',
      'search.name',
      'search.submit',
      'search.close',
    ]);
  });

  test('marks missing optional fields skipped_empty and never plans SSN/DOB/DL fills', () => {
    const plan = buildFillPlan(
      financeSnapshot({
        buyer: { name: 'Dana Cole', cell: null, email: null, address: null },
        salesperson: null,
        leadSource: null,
        vehicle: { stock: 'A2201', vin: null, year: null, make: null, model: null, mileage: null },
        trades: [],
        rebates: [],
        backendProducts: [],
        fees: { docFee: null, otherFees: null },
        cashDown: null,
      }),
    );
    expect(plan.fields.find((f) => f.field === 'search.phone')?.planStatus).toBe('skipped_empty');
    expect(plan.fields.find((f) => f.field === 'leadSource')?.planStatus).toBe('skipped_empty');
    expect(plan.fields.find((f) => f.field === 'trades')?.planStatus).toBe('skipped_empty');
    expect(plan.fields.find((f) => f.field === 'buyer.ssn')?.planStatus).toBe('not_implemented');
    expect(plan.fields.find((f) => f.field === 'buyer.dob')?.planStatus).toBe('not_implemented');
    expect(plan.fields.find((f) => f.field === 'buyer.dl')?.planStatus).toBe('not_implemented');
    expect(plan.fields.find((f) => f.field === 'save')?.planStatus).toBe('not_implemented');
  });
});
