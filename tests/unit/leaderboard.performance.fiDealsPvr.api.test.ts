const mockSignIn = { crmUser: null as any, orgId: '' };
jest.mock('../../src/middleware/crmAuth.middleware', () => ({
  __esModule: true,
  default: () => (req: any, _res: any, next: any) => {
    req.crmUser = mockSignIn.crmUser;
    req.orgId = mockSignIn.orgId;
    next();
  },
}));

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import CrmUser from '../../src/models/CrmUser.model';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import analyticsRoute from '../../src/routes/analytics.routes';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/analytics', analyticsRoute);
  server.use(errorHandler);
  return server;
}

async function makeCrm(orgId: mongoose.Types.ObjectId, role: 'admin' | 'employee', label: string, extras: Record<string, unknown> = {}) {
  const slug = `${label.toLowerCase().replace(/\s+/g, '.')}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  return CrmUser.create({
    organizationId: orgId,
    fullName: label,
    username: slug,
    email: `${slug}@example.test`,
    password: 'password12',
    role,
    isActive: true,
    department: 'FundingTeam',
    ...extras,
  });
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

async function createClosedDeal(input: {
  orgId: mongoose.Types.ObjectId;
  dealNumber: number;
  finance: any;
  backendProducts: number;
  salePrice: number;
}) {
  const signedAt = new Date();
  return DealDeskDeal.create({
    organizationId: input.orgId,
    dealNumber: input.dealNumber,
    source: 'supra',
    stage: 'funded',
    stageEnteredAt: signedAt,
    stageHistory: [{ stage: 'funded', enteredAt: signedAt, actorName: input.finance.fullName }],
    financeManager: { id: input.finance._id, name: input.finance.fullName },
    salesperson: { id: input.finance._id, name: input.finance.fullName },
    createdBy: { id: input.finance._id, name: input.finance.fullName },
    customer: { firstName: 'Fi', lastName: `Buyer${input.dealNumber}` },
    vehicle: { dealerCity: 'Lehi' },
    fourSquare: { salePrice: input.salePrice, backendProducts: input.backendProducts, purchaseType: 'finance' },
    timestamps: { signedAt, fundedAt: signedAt },
    lastActivityAt: signedAt,
  });
}

describe('performance leaderboard F&I Deals & PVR ranking', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let andre: any;
  let dakota: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Pvr Admin', { department: 'SalesAndFinance' });
    andre = await makeCrm(orgId, 'employee', 'Andre Mendes');
    dakota = await makeCrm(orgId, 'employee', 'Dakota Dollar');

    await createClosedDeal({ orgId, dealNumber: 9301, finance: andre, backendProducts: 0, salePrice: 18000 });
    await createClosedDeal({ orgId, dealNumber: 9302, finance: andre, backendProducts: 0, salePrice: 19000 });
    await createClosedDeal({ orgId, dealNumber: 9303, finance: dakota, backendProducts: 1716, salePrice: 21000 });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      DealDeskDeal.deleteMany({ organizationId: orgId }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('ranks F&I Deals & PVR by back-end gross and PVR, and returns those fields with deals', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);

    const andreRow = res.body.data.rows.find((row: any) => row.name === 'Andre Mendes');
    const dakotaRow = res.body.data.rows.find((row: any) => row.name === 'Dakota Dollar');
    expect(andreRow).toEqual(expect.objectContaining({
      units: 2,
      primaryMetric: 2,
      rawDeals: 2,
      backendTotal: 0,
      avgBackendPerDeal: 0,
    }));
    expect(dakotaRow).toEqual(expect.objectContaining({
      units: 1,
      primaryMetric: 1,
      rawDeals: 1,
      backendTotal: 1716,
      avgBackendPerDeal: 1716,
    }));
    expect(dakotaRow.salesRank).toBe(1);
    expect(andreRow.salesRank).toBe(2);
    expect(res.body.data.salesTop[0].name).toBe('Dakota Dollar');
    expect(res.body.data.salesTop.map((row: any) => row.name)).toContain('Andre Mendes');
  });

  it('counts one Deal Desk document once even when signedAt and fundedAt are both in the period', async () => {
    const signedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const fundedAt = new Date();
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9304,
      source: 'supra',
      stage: 'funded',
      stageEnteredAt: fundedAt,
      stageHistory: [
        { stage: 'signed', enteredAt: signedAt, actorName: 'Dakota Dollar' },
        { stage: 'funded', enteredAt: fundedAt, actorName: 'Dakota Dollar' },
      ],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Fi', lastName: 'SignedFunded' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9304', vin: 'VIN9304SIGNEDFUNDED' },
      fourSquare: { salePrice: 20000, backendProducts: 1000, purchaseType: 'finance' },
      timestamps: { signedAt, fundedAt },
      lastActivityAt: fundedAt,
    });

    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    const dakotaRow = res.body.data.rows.find((row: any) => row.name === 'Dakota Dollar');
    expect(dakotaRow.units).toBe(2);
    expect(dakotaRow.backendTotal).toBe(2716);
    expect(dakotaRow.avgBackendPerDeal).toBe(1358);
    expect(res.body.data.totals.units).toBe(4);
  });

  it('counts two Deal Desk documents separately even when they share a stock number', async () => {
    const signedAt = new Date();
    for (const dealNumber of [9305, 9306]) {
      await DealDeskDeal.create({
        organizationId: orgId,
        dealNumber,
        source: dealNumber === 9305 ? 'crm' : 'dealerscloud',
        stage: 'funded',
        stageEnteredAt: signedAt,
        stageHistory: [{ stage: 'funded', enteredAt: signedAt, actorName: 'Andre Mendes' }],
        financeManager: { id: andre._id, name: 'Andre Mendes' },
        salesperson: { id: andre._id, name: 'Andre Mendes' },
        createdBy: { id: andre._id, name: 'Andre Mendes' },
        customer: { firstName: 'Fi', lastName: `Dup${dealNumber}` },
        vehicle: { dealerCity: 'Lehi', stockNumber: 'L9999', vin: 'VINDUPLICATESTOCK' },
        fourSquare: { salePrice: 15000, backendProducts: dealNumber === 9305 ? 800 : 0, purchaseType: 'finance' },
        timestamps: { signedAt, fundedAt: signedAt },
        lastActivityAt: signedAt,
      });
    }

    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    const andreRow = res.body.data.rows.find((row: any) => row.name === 'Andre Mendes');
    expect(andreRow.units).toBe(4);
    expect(andreRow.backendTotal).toBe(800);
    expect(andreRow.avgBackendPerDeal).toBe(200);
  });
});
