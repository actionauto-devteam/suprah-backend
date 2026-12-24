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
import User from '../../src/models/User.model';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { DealDeskSettings } from '../../src/models/DealDeskSupport.model';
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
    department: 'SalesAndFinance',
    ...extras,
  });
}

function signIn(user: any) {
  mockSignIn.crmUser = user;
  mockSignIn.orgId = String(user.organizationId);
}

describe('performance leaderboard finance roster', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let salesRep: any;
  let titledFinance: any;
  let fundingStaff: any;
  let assignedFm: any;
  let listedFm: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Roster Admin');
    salesRep = await makeCrm(orgId, 'employee', 'Floor Seller');
    titledFinance = await makeCrm(orgId, 'employee', 'Titled Desk');
    fundingStaff = await makeCrm(orgId, 'employee', 'Funding Clerk', { department: 'FundingTeam' });
    assignedFm = await makeCrm(orgId, 'employee', 'Assigned Closer');
    listedFm = await makeCrm(orgId, 'employee', 'Listed Manager');
    await makeCrm(orgId, 'employee', 'Customer Test', { department: 'FundingTeam' });
    await makeCrm(orgId, 'employee', 'Wholesale Buyer', { department: 'WholesaleTeam' });
    await makeCrm(orgId, 'employee', 'Lot Recon', { department: 'Recon' });
    await makeCrm(orgId, 'employee', 'Online Setter', { department: 'OnlineTeam' });
    await makeCrm(orgId, 'employee', 'Site Dev', { department: 'WebDevTeam' });

    await User.create({
      name: 'Titled Desk',
      email: titledFinance.email,
      password: 'password12',
      role: 'employee',
      organizationId: orgId,
      isActive: true,
      personalInfo: { department: 'SalesAndFinance', jobTitle: 'Finance Manager' },
    });

    await DealDeskSettings.create({
      organizationId: orgId,
      financeManagerIds: [listedFm._id],
    });

    const signedAt = new Date();
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9201,
      source: 'supra',
      stage: 'funded',
      stageEnteredAt: signedAt,
      stageHistory: [{ stage: 'funded', enteredAt: signedAt, actorName: 'Assigned Closer' }],
      financeManager: { id: assignedFm._id, name: 'Assigned Closer' },
      salesperson: { id: salesRep._id, name: 'Floor Seller' },
      createdBy: { id: salesRep._id, name: 'Floor Seller' },
      customer: { firstName: 'Fi', lastName: 'Roster' },
      vehicle: { dealerCity: 'Lehi' },
      fourSquare: { salePrice: 18000, backendProducts: 1200, purchaseType: 'finance' },
      timestamps: { signedAt, fundedAt: signedAt },
      lastActivityAt: signedAt,
    });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      User.deleteMany({ organizationId: orgId }),
      DealDeskDeal.deleteMany({ organizationId: orgId }),
      DealDeskSettings.deleteMany({ organizationId: orgId }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('excludes idle SalesAndFinance reps and keeps Finance staff plus assigned F&I deals', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).not.toContain('Floor Seller');
    expect(names).not.toContain('Roster Admin');
    expect(names).not.toContain('Customer Test');
    expect(names).not.toContain('Wholesale Buyer');
    expect(names).not.toContain('Lot Recon');
    expect(names).not.toContain('Online Setter');
    expect(names).not.toContain('Site Dev');
    expect(names).toEqual(expect.arrayContaining(['Titled Desk', 'Funding Clerk', 'Assigned Closer', 'Listed Manager']));

    const assigned = res.body.data.rows.find((row: any) => row.name === 'Assigned Closer');
    expect(assigned.units).toBe(1);
    expect(assigned.rawDeals).toBe(1);
    const titled = res.body.data.rows.find((row: any) => row.name === 'Titled Desk');
    expect(titled.units).toBe(0);
    const funding = res.body.data.rows.find((row: any) => row.name === 'Funding Clerk');
    expect(funding.units).toBe(0);
    const listed = res.body.data.rows.find((row: any) => row.name === 'Listed Manager');
    expect(listed.units).toBe(0);

    expect(res.body.data.totals.activeRepCount).toBe(res.body.data.rows.filter((row: any) => names.includes(row.name)).length);
    expect(res.body.data.salesTop.every((row: any) => names.includes(row.name))).toBe(true);
    expect(res.body.data.performanceTop.every((row: any) => names.includes(row.name))).toBe(true);
    expect(res.body.data.salesBottom.every((row: any) => names.includes(row.name))).toBe(true);
    expect(res.body.data.performanceBottom.every((row: any) => names.includes(row.name))).toBe(true);
    expect(res.body.data.totals.dataNotes.some((note: string) => note.includes('stay on the board so their deals are not dropped'))).toBe(true);
    expect(res.body.data.defaultLane).toBe('sales');
  });

  it('still defaults FundingTeam viewers to the finance lane', async () => {
    signIn(fundingStaff);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(res.status).toBe(200);
    expect(res.body.data.defaultLane).toBe('finance');
    expect(res.body.data.lane).toBe('sales');
  });

  it('keeps idle Finance staff and test accounts off the sales board', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(res.status).toBe(200);
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).toContain('Floor Seller');
    expect(names).not.toContain('Funding Clerk');
    expect(names).not.toContain('Titled Desk');
    expect(names).not.toContain('Customer Test');
    expect(names).not.toContain('Wholesale Buyer');
    expect(names).not.toContain('Site Dev');
    expect(names).not.toContain('Online Setter');
    expect(names).not.toContain('Lot Recon');
  });
});
