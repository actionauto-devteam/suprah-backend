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
import DealersCloudClosedDeal from '../../src/models/DealersCloudClosedDeal.model';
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
      DealersCloudClosedDeal.deleteMany({ organizationId: orgId }),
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

  it('counts a contracted deal once on the first sign, keeps Follow Up, and drops dead, cancelled, and a later funding date', async () => {
    const firstSigned = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const resigned = new Date();
    const fundedLater = new Date();
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9310,
      source: 'supra',
      stage: 'follow_up',
      followUpFromStatus: 'signed',
      stageEnteredAt: resigned,
      stageHistory: [
        { stage: 'signed', enteredAt: firstSigned, actorName: 'Dakota Dollar' },
        { stage: 'in_fi', enteredAt: resigned, actorName: 'Dakota Dollar' },
        { stage: 'signed', enteredAt: resigned, actorName: 'Dakota Dollar' },
        { stage: 'follow_up', enteredAt: resigned, actorName: 'Dakota Dollar' },
      ],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Fi', lastName: 'FollowUp' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9310' },
      fourSquare: { salePrice: 16000, backendProducts: 600, purchaseType: 'finance' },
      timestamps: { signedAt: resigned, firstSignedAt: firstSigned },
      lastActivityAt: resigned,
    });
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9311,
      source: 'supra',
      stage: 'funded',
      stageEnteredAt: fundedLater,
      stageHistory: [
        { stage: 'signed', enteredAt: firstSigned, actorName: 'Dakota Dollar' },
        { stage: 'funded', enteredAt: fundedLater, actorName: 'Dakota Dollar' },
      ],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Fi', lastName: 'FundedLater' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9311' },
      fourSquare: { salePrice: 16000, backendProducts: 900, purchaseType: 'finance' },
      timestamps: { signedAt: firstSigned, firstSignedAt: firstSigned, fundedAt: fundedLater },
      lastActivityAt: fundedLater,
    });
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9312,
      source: 'supra',
      stage: 'signed',
      stageEnteredAt: resigned,
      stageHistory: [{ stage: 'signed', enteredAt: resigned, actorName: 'Dakota Dollar' }],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Fi', lastName: 'DeadDeal' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9312' },
      fourSquare: { salePrice: 16000, backendProducts: 700, purchaseType: 'finance' },
      timestamps: { signedAt: resigned, firstSignedAt: resigned },
      dead: { at: resigned, reason: 'test', fromStage: 'signed' },
      lastActivityAt: resigned,
    });
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9313,
      source: 'supra',
      stage: 'cancelled',
      stageEnteredAt: resigned,
      stageHistory: [
        { stage: 'signed', enteredAt: resigned, actorName: 'Dakota Dollar' },
        { stage: 'cancelled', enteredAt: resigned, actorName: 'Dakota Dollar' },
      ],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Fi', lastName: 'Cancelled' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9313' },
      fourSquare: { salePrice: 16000, backendProducts: 700, purchaseType: 'finance' },
      timestamps: { signedAt: resigned, firstSignedAt: resigned, cancelledAt: resigned },
      lastActivityAt: resigned,
    });

    signIn(admin);
    const today = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(today.status).toBe(200);
    const dakotaToday = today.body.data.rows.find((row: any) => row.name === 'Dakota Dollar');
    expect(dakotaToday.units).toBe(2);
    expect(dakotaToday.contractedDeals).toBe(2);
    expect(dakotaToday.backendProfit).toBe(2716);
    expect(dakotaToday.backendTotal).toBe(2716);

    const week = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=last_7_days');
    const dakotaWeek = week.body.data.rows.find((row: any) => row.name === 'Dakota Dollar');
    expect(dakotaWeek.units).toBe(4);
    expect(dakotaWeek.backendProfit).toBe(2716 + 600 + 900);
  });

  it('dedupes the same stock and customer, and credits the FM from signing', async () => {
    const signedAt = new Date();
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9320,
      source: 'supra',
      stage: 'signed',
      stageEnteredAt: signedAt,
      stageHistory: [{ stage: 'signed', enteredAt: signedAt, actorName: 'Andre Mendes' }],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      signedFinanceManager: { id: andre._id, name: 'Andre Mendes' },
      signedConfirmation: { confirmedBy: { id: andre._id, name: 'Andre Mendes' }, confirmedAt: signedAt, financeManager: { id: andre._id, name: 'Andre Mendes' } },
      salesperson: { id: andre._id, name: 'Andre Mendes' },
      createdBy: { id: andre._id, name: 'Andre Mendes' },
      customer: { firstName: 'Sam', lastName: 'Buyer' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9320' },
      fourSquare: { salePrice: 15000, backendProducts: 500, purchaseType: 'finance' },
      timestamps: { signedAt, firstSignedAt: signedAt },
      lastActivityAt: signedAt,
    });
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9321,
      source: 'crm',
      stage: 'funded',
      stageEnteredAt: signedAt,
      stageHistory: [{ stage: 'signed', enteredAt: signedAt, actorName: 'Andre Mendes' }],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      signedFinanceManager: { id: andre._id, name: 'Andre Mendes' },
      salesperson: { id: andre._id, name: 'Andre Mendes' },
      createdBy: { id: andre._id, name: 'Andre Mendes' },
      customer: { firstName: 'Sam', lastName: 'Buyer' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9320' },
      fourSquare: { salePrice: 15000, backendProducts: 500, purchaseType: 'finance' },
      timestamps: { signedAt, firstSignedAt: signedAt, fundedAt: signedAt },
      lastActivityAt: signedAt,
    });

    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    const andreRow = res.body.data.rows.find((row: any) => row.name === 'Andre Mendes');
    const dakotaRow = res.body.data.rows.find((row: any) => row.name === 'Dakota Dollar');
    expect(andreRow.units).toBe(5);
    expect(andreRow.backendProfit).toBe(1300);
    expect(dakotaRow.units).toBe(2);
  });

  it('uses DealersCloud back-end profit when the closed-deal row has it, and counts blank Products as missing', async () => {
    const signedAt = new Date();
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9330,
      source: 'supra',
      stage: 'signed',
      stageEnteredAt: signedAt,
      stageHistory: [{ stage: 'signed', enteredAt: signedAt, actorName: 'Dakota Dollar' }],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Dc', lastName: 'Profit' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9330' },
      fourSquare: { salePrice: 15000, backendProducts: 200, purchaseType: 'finance' },
      timestamps: { signedAt, firstSignedAt: signedAt },
      dcDealNumber: 4401,
      lastActivityAt: signedAt,
    });
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9331,
      source: 'supra',
      stage: 'signed',
      stageEnteredAt: signedAt,
      stageHistory: [{ stage: 'signed', enteredAt: signedAt, actorName: 'Dakota Dollar' }],
      financeManager: { id: dakota._id, name: 'Dakota Dollar' },
      salesperson: { id: dakota._id, name: 'Dakota Dollar' },
      createdBy: { id: dakota._id, name: 'Dakota Dollar' },
      customer: { firstName: 'Blank', lastName: 'Products' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9331' },
      fourSquare: { salePrice: 15000, purchaseType: 'finance' },
      timestamps: { signedAt, firstSignedAt: signedAt },
      lastActivityAt: signedAt,
    });
    await DealersCloudClosedDeal.create({
      organizationId: orgId,
      dealId: '4401',
      storeCode: 'lehi',
      soldAtId: '1359428',
      stockNumber: 'L9330',
      buyerName: 'Dc Profit',
      dealStatusText: 'Contracted',
      backendGross: 1450,
      vgp: 2200,
      syncedAt: signedAt,
    });

    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    const dakotaRow = res.body.data.rows.find((row: any) => row.name === 'Dakota Dollar');
    expect(dakotaRow.units).toBe(4);
    expect(dakotaRow.backendProfit).toBe(2716 + 1450);
    expect(dakotaRow.pvr).toBe(1041.5);
    expect(dakotaRow.missingBackendCount).toBe(1);
    expect(dakotaRow.backendSource).toEqual({ dc: 1, desk: 2, missing: 1 });
    expect(res.body.data.totals.missingBackendCount).toBe(1);
  });

  it('does not count DealersCloud retail prices as back-end profit', async () => {
    const signedAt = new Date();
    const retailFm = await makeCrm(orgId, 'employee', 'Retail Only FM');
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9340,
      source: 'supra',
      stage: 'signed',
      stageEnteredAt: signedAt,
      stageHistory: [{ stage: 'signed', enteredAt: signedAt, actorName: 'Retail Only FM' }],
      financeManager: { id: retailFm._id, name: 'Retail Only FM' },
      salesperson: { id: retailFm._id, name: 'Retail Only FM' },
      createdBy: { id: retailFm._id, name: 'Retail Only FM' },
      customer: { firstName: 'Retail', lastName: 'Only' },
      vehicle: { dealerCity: 'Lehi', stockNumber: 'L9340' },
      fourSquare: { salePrice: 15000, purchaseType: 'finance' },
      timestamps: { signedAt, firstSignedAt: signedAt },
      dcDealNumber: 4402,
      lastActivityAt: signedAt,
    });
    await DealersCloudClosedDeal.create({
      organizationId: orgId,
      dealId: '4402',
      storeCode: 'lehi',
      soldAtId: '1359428',
      stockNumber: 'L9340',
      buyerName: 'Retail Only',
      dealStatusText: 'Contracted',
      amPrice: 1800,
      vscPrice: 1200,
      vtrPrice: 300,
      syncedAt: signedAt,
    });

    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    const retailRow = res.body.data.rows.find((row: any) => row.name === 'Retail Only FM');
    expect(retailRow.backendProfit).toBe(0);
    expect(retailRow.missingBackendCount).toBe(1);
    expect(retailRow.backendSource).toEqual({ dc: 0, desk: 0, missing: 1 });
    expect(retailRow.dcAftermarketRetail).toBe(1800);
  });
});
