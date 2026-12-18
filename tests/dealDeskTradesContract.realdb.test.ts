/**
 * Multi-trade and purchase-contract deals against Mongo.
 * Flags are set only inside each test and cleared afterward.
 */
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import DealDeskDeal from '../src/models/DealDeskDeal.model';
import { DealDeskSettings } from '../src/models/DealDeskSupport.model';
import { invalidateSettings } from '../src/services/dealDesk/access';
import { transition } from '../src/services/dealDesk/queue';
import { toDealDetail } from '../src/services/dealDesk/serialize';
import * as c from '../src/controllers/dealDesk.controller';

const MULTI = 'DEAL_DESK_MULTI_TRADE';
const CONTRACT = 'DEAL_DESK_PURCHASE_CONTRACT';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const rep = { _id: new mongoose.Types.ObjectId(), fullName: 'Sam Sales', role: 'employee', email: 'sam-trades@example.com' };

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  req.crmUser = rep;
  req.orgId = ORG;
  next();
});
app.post('/deals', c.createDeal);
app.patch('/deals/:id', c.updateDeal);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || (error.name === 'ZodError' ? 400 : 500)).json({ message: error.message }));

afterEach(() => {
  delete process.env[MULTI];
  delete process.env[CONTRACT];
});

beforeAll(async () => {
  await DealDeskSettings.create({ organizationId: orgId });
  invalidateSettings(ORG);
});

describe('multi-trade persistence', () => {
  test('a legacy trade stays one trade, and a save with two trades keeps both plus the legacy totals', async () => {
    const at = new Date();
    const created = await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 88101,
      source: 'supra',
      stage: 'draft',
      stageEnteredAt: at,
      stageHistory: [{ stage: 'draft', enteredAt: at, actorName: 'Test' }],
      salesperson: { id: rep._id, name: rep.fullName },
      createdBy: { id: rep._id, name: rep.fullName },
      customer: { firstName: 'Dana', lastName: 'Cole', phone: '+18015550142' },
      vehicle: { year: 2020, make: 'Honda', model: 'Civic', price: 18000 },
      tradeIn: { present: true, year: 2012, make: 'Ford', model: 'Focus', vin: '1FAHP3F22CL000001', mileage: 98000, allowance: 4000, payoff: 1500 },
      fourSquare: { salePrice: 18000 },
      lastActivityAt: at,
    });

    const before = toDealDetail(created);
    expect(before.trades).toBeUndefined();
    expect(before.tradeIn).toMatchObject({ present: true, allowance: 4000, payoff: 1500 });

    process.env[MULTI] = 'true';
    const projected = toDealDetail(created);
    expect(projected.trades).toHaveLength(1);
    expect(projected.tradeValue).toBe(4000);
    expect(projected.netTradeEquity).toBe(2500);
    expect(projected.trades[0]).toMatchObject({ vin: '1FAHP3F22CL000001', mileage: 98000, value: 4000 });

    const res = await request(app).patch(`/deals/${created._id}`).send({
      trades: [
        { year: 2014, make: 'Ford', model: 'F-150', vin: '1FTFW1ET5EFC12345', mileage: 120000, allowance: 8000, payoff: 6000 },
        { year: 2012, make: 'Honda', model: 'Civic', miles: 90000, acv: 4500, payoff: 1000 },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.deal.trades).toHaveLength(2);
    expect(res.body.data.deal.tradeValue).toBe(12500);
    expect(res.body.data.deal.tradePayoff).toBe(7000);
    expect(res.body.data.deal.netTradeEquity).toBe(5500);
    expect(res.body.data.deal.tradeIn).toMatchObject({ present: true, make: 'Ford', allowance: 12500, payoff: 7000 });

    const stored = await DealDeskDeal.findById(created._id).lean();
    expect(stored?.trades).toHaveLength(2);
    expect(stored?.tradeIn).toMatchObject({ present: true, allowance: 12500, payoff: 7000, vin: '1FTFW1ET5EFC12345' });
    expect((stored?.trades as any)?.[1].mileage).toBe(90000);
    expect((stored?.trades as any)?.[1].acv).toBe(4500);
  });
});

describe('purchase contract gate', () => {
  test('structured does not wait on a credit app, and it does wait on rate, term, and payment', async () => {
    process.env[CONTRACT] = 'true';
    const at = new Date();
    const deal = await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 88102,
      source: 'crm',
      stage: 'picked_up',
      stageEnteredAt: at,
      stageHistory: [{ stage: 'picked_up', enteredAt: at, actorName: 'Test' }],
      salesperson: { id: rep._id, name: rep.fullName },
      customer: { firstName: 'Ivy', lastName: 'Lane', phone: '+18015550177' },
      vehicle: { year: 2018, make: 'Kia', model: 'Soul', stockNumber: 'K18', price: 14000 },
      fourSquare: { purchaseType: 'purchase_contract', salePrice: 14000, downPayment: 500 },
      creditApp: { grossMonthlyIncome: 3600 },
      documents: [{ kind: 'drivers_license', name: 'id.jpg', key: 'k-lic', mime: 'image/jpeg', size: 10, uploadedAt: at }],
      worksheet: { sourceProvider: 'DealersCloud', leadSource: 'Credit Application' },
      lastActivityAt: at,
    });

    const detail = toDealDetail(deal);
    expect(detail.purchaseType).toBe('purchase_contract');
    expect(detail.creditAppReceived).toBe(false);
    expect(detail.missingItems.map((item: { code: string }) => item.code)).toEqual(['rate', 'term', 'monthly_payment']);
    expect(detail.contract).toMatchObject({ downPayment: 500, rate: null, term: null, monthlyPayment: null });

    await expect(transition(deal, 'structured', null)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/Rate, Term, Monthly payment/),
    });
    expect((await DealDeskDeal.findById(deal._id))?.stage).toBe('picked_up');

    deal.set({ fourSquare: { purchaseType: 'purchase_contract', salePrice: 14000, downPayment: 500, rate: 15, term: 48, monthlyPayment: 360 } });
    await deal.save();
    const moved = await transition(deal, 'structured', { id: String(rep._id), name: rep.fullName, role: 'employee', orgId: ORG });
    expect(moved?.stage).toBe('structured');
    expect(toDealDetail(moved).missingItems).toEqual([]);
    expect(toDealDetail(moved).contract).toMatchObject({ rate: 15, term: 48, monthlyPayment: 360, downPayment: 500 });
  });
});
