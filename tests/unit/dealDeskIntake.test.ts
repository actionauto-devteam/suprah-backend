/**
 * Minimum Deal Desk intake: submit with a name, a phone or email, and a
 * salesperson; list what is still missing; keep Structured / Ready for F&I /
 * In F&I closed until that packet is filled; and mount Start Deal.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

import express from 'express';
import request from 'supertest';
import {
  applyPendingSet,
  creditAppReceived,
  fiAdvanceProblems,
  fiGateMessage,
  isAdvancingIntoFiGate,
  missingItems,
  submitProblems,
} from '../../src/services/dealDesk/completeness';
import { toDealSummary } from '../../src/services/dealDesk/serialize';
import dealDeskRouter from '../../src/routes/dealDesk.routes';

const named = {
  customer: { firstName: 'Dana', lastName: 'Cole', phone: '+18015550142' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
};

const codes = (deal: any) => missingItems(deal).map((item) => item.code);

const completeFinance = {
  ...named,
  vehicle: { year: 2020, make: 'Honda', model: 'Civic', stockNumber: 'H2201', vin: '1HGCM82633A004352' },
  fourSquare: { purchaseType: 'finance', downPayment: 1000, salePrice: 18995 },
  creditApp: { creditScore: 710, grossMonthlyIncome: 4200, consent: { granted: true } },
  documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }],
};

describe('submit minimum', () => {
  test('the intake gate needs vehicle, payment, down payment, credit app, and score', () => {
    expect(submitProblems(completeFinance, true)).toEqual([]);
    expect(submitProblems({ ...completeFinance, customer: { ...completeFinance.customer, phone: '', email: 'dana@example.com' } })).toEqual([]);
  });

  test('price, income, authorization, and the license do not block submit', () => {
    const problems = submitProblems({
      ...completeFinance,
      fourSquare: { purchaseType: 'finance', downPayment: 0 },
      creditApp: { creditScore: 680 },
      documents: [{ kind: 'credit_app' }],
    }, true);
    expect(problems).toEqual([]);
    expect(problems.join(' ')).not.toMatch(/price|income|authorization|license/i);
  });

  test('each missing minimum is named, and a blank name does not count', () => {
    expect(submitProblems({ customer: { firstName: ' ', lastName: 'Cole', email: 'a@b.co' }, salesperson: { name: 'Sam' } })).toEqual(expect.arrayContaining(['Customer name']));
    expect(submitProblems({ customer: { firstName: 'Dana', lastName: 'Cole' }, salesperson: { name: 'Sam' } })).toEqual(expect.arrayContaining(['Customer phone or email']));
    expect(submitProblems({ customer: { firstName: 'Dana', lastName: 'Cole', phone: '1' } })).toEqual(expect.arrayContaining(['Salesperson']));
    expect(submitProblems({ ...named, customer: { lastName: 'Cole', phone: '1' } })).toEqual(expect.arrayContaining(['Customer name']));
  });
});

describe('missing items', () => {
  test('lists finance gaps and drops each one as it is added', () => {
    const deal: any = { ...named, vehicle: {}, fourSquare: {}, creditApp: {}, documents: [] };
    expect(codes(deal)).toEqual(expect.arrayContaining([
      'vehicle',
      'vehicle_id',
      'stock_number',
      'sale_price',
      'purchase_type',
      'down_payment',
      'gross_monthly_income',
      'credit_authorization',
      'credit_app',
      'credit_score',
      'drivers_license',
    ]));
    expect(missingItems(deal).find((item) => item.code === 'stock_number')).toMatchObject({ blocksSubmit: false, blocksFi: false });
    expect(missingItems(deal).find((item) => item.code === 'vehicle_id')).toMatchObject({ blocksSubmit: true });

    deal.vehicle = { year: 2020, make: 'Honda', model: 'Civic' };
    expect(codes(deal)).not.toContain('vehicle');
    expect(codes(deal)).toContain('stock_number');
    expect(codes(deal)).toContain('vehicle_id');

    deal.vehicle.stockNumber = 'H2201';
    expect(codes(deal)).not.toContain('stock_number');
    expect(codes(deal)).not.toContain('vehicle_id');

    deal.vehicle.price = 18995;
    expect(codes(deal)).not.toContain('sale_price');

    deal.fourSquare = { purchaseType: 'finance', downPayment: 1000, salePrice: 18995 };
    deal.creditApp = { grossMonthlyIncome: 4200, consent: { granted: true }, creditScore: 700 };
    expect(codes(deal)).not.toEqual(expect.arrayContaining(['gross_monthly_income', 'credit_authorization', 'down_payment', 'credit_score', 'purchase_type']));

    deal.documents = [{ kind: 'credit_app' }, { kind: 'drivers_license' }];
    expect(missingItems(deal)).toEqual([]);
  });

  test('a VIN counts as the vehicle, and a cash deal asks for payment instead of credit', () => {
    const cash: any = {
      ...named,
      vehicle: { vin: '1HGCM82633A004352', stockNumber: 'C1', price: 9000 },
      fourSquare: { purchaseType: 'cash', salePrice: 9000 },
      creditApp: {},
      documents: [],
    };
    expect(codes(cash)).toEqual(['payment_method', 'drivers_license', 'cash_trade_confirm']);
    cash.fourSquare.downPaymentMethod = 'cash';
    cash.documents = [{ kind: 'drivers_license' }];
    expect(missingItems(cash).map((item) => item.code)).toEqual(['cash_trade_confirm']);
    expect(missingItems(cash)[0]).toMatchObject({ blocksSubmit: false, blocksFi: false });
  });

  test('summary and socket payloads carry the list and the credit-app badge', () => {
    const summary = toDealSummary({
      _id: '507f1f77bcf86cd799439011',
      dealNumber: 42,
      source: 'crm',
      stage: 'submitted',
      salesperson: named.salesperson,
      customer: named.customer,
      worksheet: { leadSource: 'Third-Party Lead', sourceProvider: 'DealersCloud' },
      vehicle: {},
      fourSquare: {},
      documents: [],
    });
    expect(summary.creditAppReceived).toBe(false);
    expect(summary.missingItems.map((item) => item.code)).toEqual(expect.arrayContaining(['vehicle', 'gross_monthly_income', 'credit_score', 'drivers_license']));
    expect(summary.missingItems.map((item) => item.code)).not.toContain('customer_name');
    // Source still waives the uploaded credit-app submit item.
    expect(summary.missingItems.map((item) => item.code)).not.toContain('credit_app');
  });
});

describe('credit app received', () => {
  test('a DealersCloud source with blank credit fields is not evidence', () => {
    expect(creditAppReceived({ source: 'dealerscloud' })).toBe(false);
    expect(creditAppReceived({ source: 'DealersCloud' })).toBe(false);
    expect(creditAppReceived({
      source: 'dealerscloud',
      creditApp: { employer: '', grossMonthlyIncome: undefined, housingStatus: undefined, creditScore: undefined, consent: { granted: false } },
      documents: [],
    })).toBe(false);
    expect(creditAppReceived({ source: 'crm', worksheet: { leadSource: 'ADF Lead (DealersCloud)' } })).toBe(false);
    expect(creditAppReceived({ source: 'crm', worksheet: { sourceProvider: 'DealersCloud', leadSource: 'Third-Party Lead' } })).toBe(false);
    expect(creditAppReceived({ source: 'credit_app' })).toBe(false);
    expect(creditAppReceived({ source: 'crm', worksheet: { leadSource: 'Credit Application' } })).toBe(false);
  });

  test('a DealersCloud deal with income and authorization counts', () => {
    expect(creditAppReceived({
      source: 'dealerscloud',
      creditApp: { grossMonthlyIncome: 4200, consent: { granted: true } },
    })).toBe(true);
  });

  test('an uploaded credit_app document counts', () => {
    expect(creditAppReceived({
      source: 'dealerscloud',
      documents: [{ kind: 'credit_app' }],
    })).toBe(true);
    expect(creditAppReceived({
      source: 'crm',
      documents: [{ kind: 'credit_app' }],
    })).toBe(true);
  });

  test('a public website credit-app form counts', () => {
    // dealDeskPublic.controller.ts requires grossMonthlyIncome and consent.
    expect(creditAppReceived({
      source: 'web',
      creditApp: {
        employer: 'Action Auto',
        grossMonthlyIncome: 5100,
        housingStatus: 'rent',
        consent: { granted: true },
      },
    })).toBe(true);
  });

  test('income without authorization, or authorization without income, is not enough', () => {
    expect(creditAppReceived({ source: 'web', creditApp: { grossMonthlyIncome: 5100 } })).toBe(false);
    expect(creditAppReceived({ source: 'web', creditApp: { consent: { granted: true } } })).toBe(false);
  });

  test('does not badge an ordinary desk deal or a credit-approval note', () => {
    expect(creditAppReceived({ source: 'supra' })).toBe(false);
    expect(creditAppReceived({ source: 'web' })).toBe(false);
    expect(creditAppReceived({ source: 'crm', worksheet: { leadSource: 'Cars.com' } })).toBe(false);
    expect(creditAppReceived({ source: 'crm', worksheet: { leadSource: 'Credit approval received' } })).toBe(false);
    expect(creditAppReceived({})).toBe(false);
  });
});

describe('F&I stage gate', () => {
  const thin = {
    ...named,
    vehicle: {},
    fourSquare: {},
    creditApp: {},
    documents: [],
  };

  test('forward moves into structured, ready for F&I, and in F&I are blocked', () => {
    expect(isAdvancingIntoFiGate('picked_up', 'structured')).toBe(true);
    expect(isAdvancingIntoFiGate('processing', 'structured')).toBe(true);
    expect(isAdvancingIntoFiGate('structured', 'ready_for_fi')).toBe(true);
    expect(isAdvancingIntoFiGate('working', 'in_fi')).toBe(true);
    expect(isAdvancingIntoFiGate('offered', 'in_fi')).toBe(true);

    const message = fiGateMessage(thin, 'picked_up', 'structured');
    expect(message).toMatch(/^This deal can't move to Structured until these are complete: Vehicle, Sale price/);
    // Stock number is on missingItems and is not what stops the stage.
    expect(message).not.toMatch(/Stock number/);
    expect(message).toMatch(/Sale price/);
    expect(message).toMatch(/Gross monthly income/);
    expect(message).toMatch(/Credit authorization/);
    expect(message).toMatch(/Credit application/);
    expect(message).toMatch(/Driver's license/);
    expect(fiAdvanceProblems(thin).map((item) => item.code)).not.toContain('stock_number');
  });

  test('submit, a step back, and Working / Deposit are not this gate', () => {
    expect(fiGateMessage(thin, 'draft', 'submitted')).toBeNull();
    expect(fiGateMessage(thin, 'ready_for_fi', 'structured')).toBeNull();
    expect(fiGateMessage(thin, 'in_fi', 'structured')).toBeNull();
    expect(fiGateMessage(thin, 'offered', 'working')).toBeNull();
    expect(fiGateMessage(thin, 'signed', 'in_fi')).toBeNull();
    expect(isAdvancingIntoFiGate('ready_for_fi', 'offered')).toBe(false);
  });

  test('fields filled by the Deal Builder in the same save clear the gate', () => {
    const deal = {
      ...named,
      vehicle: { vin: '1HGCM82633A004352', stockNumber: 'H1', price: 18000 },
      fourSquare: { salePrice: 18000 },
      creditApp: {},
      documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }],
    };
    expect(fiGateMessage(deal, 'processing', 'structured')).toMatch(/Gross monthly income, Credit authorization/);
    const pending = applyPendingSet(deal, {
      'creditApp.grossMonthlyIncome': 5100,
      'creditApp.consent': { granted: true },
    });
    expect(pending.creditApp.grossMonthlyIncome).toBe(5100);
    expect(fiGateMessage(deal, 'processing', 'structured', {
      'creditApp.grossMonthlyIncome': 5100,
      'creditApp.consent': { granted: true },
    })).toBeNull();
  });

  test('a complete finance packet can advance', () => {
    const ready = {
      ...named,
      vehicle: { year: 2019, make: 'Honda', model: 'Civic', stockNumber: 'C9', price: 16000 },
      fourSquare: { salePrice: 16000 },
      creditApp: { grossMonthlyIncome: 4800, consent: { granted: true } },
      documents: [{ kind: 'credit_app' }, { kind: 'drivers_license' }],
    };
    expect(fiGateMessage(ready, 'structured', 'ready_for_fi')).toBeNull();
    expect(fiGateMessage(ready, 'working', 'in_fi')).toBeNull();
    ready.fourSquare = { salePrice: 16000, purchaseType: 'finance', downPayment: 500 };
    ready.creditApp = { grossMonthlyIncome: 4800, consent: { granted: true }, creditScore: 700 };
    expect(missingItems(ready)).toEqual([]);
  });
});

describe('POST /api/crm/deal-desk/deals/from-lead/:leadId', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/crm/deal-desk', dealDeskRouter);
  app.use((_req, res) => res.status(404).json({ message: 'Route not found' }));
  app.use((error: any, _req: any, res: any, _next: any) => {
    res.status(error.statusCode || 500).json({ message: error.message });
  });

  test('is mounted, so Start Deal is unauthorized instead of not found', async () => {
    const registered = (dealDeskRouter as any).stack.some((layer: any) => layer.route?.path === '/deals/from-lead/:leadId' && layer.route.methods?.post);
    expect(registered).toBe(true);

    const res = await request(app).post('/api/crm/deal-desk/deals/from-lead/507f1f77bcf86cd799439011').send({});
    expect(res.status).toBe(401);
    expect(res.status).not.toBe(404);
    expect(res.body.message).toMatch(/CRM authentication required/);
  });

  test('a lead id that is not an ObjectId still hits the route', async () => {
    const res = await request(app).post('/api/crm/deal-desk/deals/from-lead/not-an-id').send({});
    expect(res.status).toBe(401);
  });
});
