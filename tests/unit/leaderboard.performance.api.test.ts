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
import Lead from '../../src/models/lead.model';
import CrmLocation from '../../src/models/CrmLocation.model';
import LeaderboardAccess from '../../src/models/LeaderboardAccess.model';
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

async function makeCrm(orgId: mongoose.Types.ObjectId, role: 'admin' | 'manager' | 'employee', label: string, extras: Record<string, unknown> = {}) {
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

describe('performance leaderboard API', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let employee: any;
  let seller: any;
  let partner: any;
  let finance: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Board Admin');
    employee = await makeCrm(orgId, 'employee', 'Lot Seller');
    seller = employee;
    partner = await makeCrm(orgId, 'employee', 'Split Partner');
    finance = await makeCrm(orgId, 'employee', 'Desk Finance', { department: 'FundingTeam' });
    await User.create({
      name: 'Lot Seller',
      email: seller.email,
      password: 'password12',
      role: 'employee',
      organizationId: orgId,
      isActive: true,
    });
    await CrmLocation.create({
      organizationId: String(orgId),
      code: 'lehi',
      name: 'Lehi',
      aliases: ['Lehi'],
      aliasKeys: ['lehi'],
      stockPrefixes: [],
      status: 'active',
      revision: 1,
      createdBy: { userId: String(admin._id), name: 'Board Admin', role: 'admin' },
      updatedBy: { userId: String(admin._id), name: 'Board Admin', role: 'admin' },
    });
    const soldAt = new Date();
    await Lead.create({
      organizationId: orgId,
      firstName: 'Buyer',
      lastName: 'One',
      phone: '8015550101',
      email: 'buyer.one@example.test',
      channel: 'web',
      source: 'Website Inquiry',
      status: 'Sold',
      location: 'Lehi',
      createdBy: seller._id,
      assignedTo: seller._id,
      splitRep: { userId: partner._id, markedAt: soldAt },
      soldCredit: { sellerId: seller._id, partnerId: partner._id, savedAt: soldAt },
      statusHistory: [{ from: 'Working', to: 'Sold', changedAt: soldAt, changedBy: seller._id }],
      vehicle: { year: '2018', make: 'Honda', model: 'Civic' },
    });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      User.deleteMany({ organizationId: orgId }),
      Lead.deleteMany({ organizationId: orgId }),
      CrmLocation.deleteMany({ organizationId: String(orgId) }),
      LeaderboardAccess.deleteMany({ organizationId: String(orgId) }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('lets leadership see full rows and redacts bottom rankings for employees', async () => {
    signIn(admin);
    const adminRes = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.canViewBottom).toBe(true);
    expect(adminRes.body.data.rows.length).toBeGreaterThan(0);
    expect(adminRes.body.data.standingsNote).toBe('Pay period resets 1st & 16th · Daily, Weekly & Monthly standings at 3 PM MT');
    expect(adminRes.body.data.dealDeskPenaltiesPaused).toBe(true);
    expect(adminRes.body.data.weights.sales.inStoreRetailSale).toBe(15);
    expect(adminRes.body.data.defaultLane).toBe('sales');
    expect(adminRes.body.data.preferredLane).toBe('auto');
    expect(adminRes.body.data.lane).toBe('sales');
    const sellerRow = adminRes.body.data.rows.find((row: any) => row.name === 'Lot Seller');
    expect(sellerRow.primaryMetric).toBe(0.5);

    signIn(employee);
    const employeeRes = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(employeeRes.status).toBe(200);
    expect(employeeRes.body.data.canViewBottom).toBe(false);
    expect(employeeRes.body.data.rows).toEqual([]);
    expect(employeeRes.body.data.salesBottom).toEqual([]);
    expect(employeeRes.body.data.performanceBottom).toEqual([]);
    expect(employeeRes.body.data.self?.name).toBe('Lot Seller');
    expect(employeeRes.body.data.salesTop.length).toBeGreaterThan(0);
    expect(employeeRes.body.data.defaultLane).toBe('sales');

    signIn(finance);
    const financeRes = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(financeRes.status).toBe(200);
    expect(financeRes.body.data.lane).toBe('sales');
    expect(financeRes.body.data.defaultLane).toBe('finance');
    expect(financeRes.body.data.preferredLane).toBe('auto');
  });

  it('lets staff save their own default lane and rejects invalid values', async () => {
    signIn(employee);
    const unset = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(unset.status).toBe(200);
    expect(unset.body.data.preferredLane).toBe('auto');
    expect(unset.body.data.defaultLane).toBe('sales');

    const saved = await request(app()).put('/api/analytics/leaderboard/preference').send({ defaultLane: 'finance' });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toEqual({ preferredLane: 'finance', defaultLane: 'finance' });

    const after = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(after.status).toBe(200);
    expect(after.body.data.preferredLane).toBe('finance');
    expect(after.body.data.defaultLane).toBe('finance');
    expect(after.body.data.lane).toBe('sales');

    const invalid = await request(app()).put('/api/analytics/leaderboard/preference').send({ defaultLane: 'service' });
    expect(invalid.status).toBe(400);

    const stored = await CrmUser.findById(employee._id).select('defaultLeaderboardLane').lean();
    expect(stored?.defaultLeaderboardLane).toBe('finance');
    const other = await CrmUser.findById(partner._id).select('defaultLeaderboardLane').lean();
    expect(other?.defaultLeaderboardLane || 'auto').toBe('auto');
  });

  it('keeps existing leaderboard settings routes working and accepts playbook weights', async () => {
    signIn(admin);
    const current = await request(app()).get('/api/analytics/leaderboard/settings');
    expect(current.status).toBe(200);
    expect(current.body.data.columns.employees).toBeDefined();
    expect(current.body.data.scoringWeights.sales.inStoreRetailSale).toBe(15);

    const saved = await request(app()).put('/api/analytics/leaderboard/settings').send({
      scoringWeights: { sales: { inStoreRetailSale: 15 }, dealDeskPenaltiesPaused: true },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.timezone).toBeDefined();

    const bad = await request(app()).put('/api/analytics/leaderboard/settings').send({
      scoringWeights: { sales: { inStoreRetailSale: -4 } },
    });
    expect(bad.status).toBe(400);

    const employees = await request(app()).get('/api/analytics/leaderboard/employees');
    expect(employees.status).toBe(200);
    const locations = await request(app()).get('/api/analytics/leaderboard/locations');
    expect(locations.status).toBe(200);
  });
});
