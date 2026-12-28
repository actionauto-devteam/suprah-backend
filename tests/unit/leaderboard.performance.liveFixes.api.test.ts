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
import Lead from '../../src/models/lead.model';
import CrmLocation from '../../src/models/CrmLocation.model';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import CustomerPurchase from '../../src/models/CustomerPurchase.model';
import Vehicle from '../../src/models/Vehicle.model';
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

describe('performance leaderboard live store and totals fixes', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let seller: any;
  let finance: any;
  let soldLead: any;
  let unassignedLead: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Live Admin');
    seller = await makeCrm(orgId, 'employee', 'Live Seller');
    finance = await makeCrm(orgId, 'employee', 'Live Finance', { department: 'FundingTeam' });
    const actor = { userId: String(admin._id), name: 'Live Admin', role: 'admin' };
    await CrmLocation.create([
      {
        organizationId: String(orgId),
        code: 'aa-orem',
        name: 'Action Auto - Orem',
        aliases: ['Orem'],
        aliasKeys: ['action auto orem', 'orem'],
        stockPrefixes: ['M'],
        status: 'active',
        revision: 1,
        createdBy: actor,
        updatedBy: actor,
      },
      {
        organizationId: String(orgId),
        code: 'aa-lehi',
        name: 'Action Auto - Lehi',
        aliases: ['Lehi'],
        aliasKeys: ['action auto lehi', 'lehi'],
        stockPrefixes: ['L'],
        status: 'active',
        revision: 1,
        createdBy: actor,
        updatedBy: actor,
      },
    ]);

    const soldAt = new Date();
    const inventory = await Vehicle.create({
      vin: `LIVEVIN${Date.now()}`,
      year: 2019,
      make: 'Toyota',
      modelName: 'Camry',
      stockNumber: 'L8801',
      dealerCity: 'Lehi',
      organizationId: String(orgId),
    });

    soldLead = await Lead.create({
      organizationId: orgId,
      firstName: 'Stock',
      lastName: 'Buyer',
      phone: '8015550191',
      email: 'stock.buyer@example.test',
      channel: 'web',
      source: 'Website Inquiry',
      status: 'Sold',
      createdBy: seller._id,
      assignedTo: seller._id,
      vehicleId: inventory._id,
      vehicle: { year: '2019', make: 'Toyota', model: 'Camry', stock: 'L8801' },
      statusHistory: [{ from: 'Working', to: 'Sold', changedAt: soldAt, changedBy: seller._id }],
    });
    unassignedLead = await Lead.create({
      organizationId: orgId,
      firstName: 'Loose',
      lastName: 'Buyer',
      phone: '8015550192',
      email: 'loose.buyer@example.test',
      channel: 'web',
      source: 'Website Inquiry',
      status: 'Sold',
      createdBy: seller._id,
      assignedTo: seller._id,
      vehicle: { year: '2016', make: 'Ford', model: 'Focus' },
      statusHistory: [{ from: 'Working', to: 'Sold', changedAt: soldAt, changedBy: seller._id }],
    });

    await CustomerPurchase.create({
      organizationId: String(orgId),
      leadId: soldLead._id,
      salePrice: 18000,
      soldAt,
      source: 'lead_sold',
      vehicle: { label: 'Camry', year: '2019', make: 'Toyota', model: 'Camry', trim: '', vin: '', stock: 'L8801' },
      createdBy: { userId: String(seller._id), name: 'Live Seller' },
    });
    await CustomerPurchase.create({
      organizationId: String(orgId),
      leadId: unassignedLead._id,
      salePrice: 19995,
      soldAt,
      source: 'lead_sold',
      vehicle: { label: 'Focus', year: '2016', make: 'Ford', model: 'Focus', trim: '', vin: '', stock: '' },
      createdBy: { userId: String(seller._id), name: 'Live Seller' },
    });

    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9101,
      source: 'supra',
      stage: 'funded',
      stageEnteredAt: soldAt,
      stageHistory: [{ stage: 'funded', enteredAt: soldAt, actorName: 'Live Finance' }],
      financeManager: { id: finance._id, name: 'Live Finance' },
      salesperson: { id: seller._id, name: 'Live Seller' },
      createdBy: { id: seller._id, name: 'Live Seller' },
      customer: { firstName: 'Fi', lastName: 'One', leadId: soldLead._id },
      vehicle: { stockNumber: 'M3301' },
      fourSquare: { salePrice: 22000, backendProducts: 2500, purchaseType: 'finance' },
      timestamps: { signedAt: soldAt, fundedAt: soldAt },
      lastActivityAt: soldAt,
    });
    await DealDeskDeal.create({
      organizationId: orgId,
      dealNumber: 9102,
      source: 'supra',
      stage: 'signed',
      stageEnteredAt: soldAt,
      stageHistory: [{ stage: 'signed', enteredAt: soldAt, actorName: 'Live Finance' }],
      financeManager: { id: finance._id, name: 'Live Finance' },
      salesperson: { id: seller._id, name: 'Live Seller' },
      createdBy: { id: seller._id, name: 'Live Seller' },
      customer: { firstName: 'Fi', lastName: 'Two' },
      vehicle: {},
      fourSquare: { salePrice: 21145, backendProducts: 1800, purchaseType: 'cash' },
      timestamps: { signedAt: soldAt },
      lastActivityAt: soldAt,
    });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      Lead.deleteMany({ organizationId: orgId }),
      CrmLocation.deleteMany({ organizationId: String(orgId) }),
      DealDeskDeal.deleteMany({ organizationId: orgId }),
      CustomerPurchase.deleteMany({ organizationId: String(orgId) }),
      Vehicle.deleteMany({ organizationId: String(orgId) }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('accepts orem and lehi filters against full store names with non-standard codes', async () => {
    signIn(admin);
    const orem = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today&store=orem');
    expect(orem.status).toBe(200);
    expect(orem.body.data.storeFilter).toBe('aa-orem');
    const lehi = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today&store=lehi');
    expect(lehi.status).toBe(200);
    expect(lehi.body.data.storeFilter).toBe('aa-lehi');
  });

  it('counts unresolved sales deals in totals and labels the bucket Unassigned', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(res.status).toBe(200);
    expect(res.body.data.standingsNote).toBe('Daily, Weekly & Monthly standings at 3 PM MT');
    expect(res.body.data.totals.units).toBe(2);
    expect(res.body.data.totals.revenue).toBe(41995);
    const unassigned = res.body.data.stores.find((store: any) => store.code === 'unassigned');
    expect(unassigned).toEqual(expect.objectContaining({ label: 'Unassigned', units: 1, revenue: 19995 }));
    const sellerRow = res.body.data.rows.find((row: any) => row.name === 'Live Seller');
    expect(sellerRow.stores.some((store: any) => store.label === 'Unassigned')).toBe(true);
    expect(sellerRow.stores.some((store: any) => String(store.label).toLowerCase().includes('unknown'))).toBe(false);
    const lehi = res.body.data.stores.find((store: any) => store.code === 'aa-lehi');
    expect(lehi.units).toBe(1);
  });

  it('counts F&I deals missing dealerCity in units, backend, and average PVR', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(res.status).toBe(200);
    expect(res.body.data.totals.units).toBe(2);
    expect(res.body.data.totals.backendTotal).toBe(4300);
    expect(res.body.data.totals.avgBackendPerDeal).toBe(2150);
    const financeRow = res.body.data.rows.find((row: any) => row.name === 'Live Finance');
    expect(financeRow.units).toBe(2);
    expect(res.body.data.totals.units).toBe(financeRow.units);
    const orem = res.body.data.stores.find((store: any) => store.code === 'aa-orem');
    expect(orem.units).toBe(1);
    const unassigned = res.body.data.stores.find((store: any) => store.code === 'unassigned');
    expect(unassigned).toEqual(expect.objectContaining({ label: 'Unassigned', units: 1 }));
    expect(financeRow.stores.some((store: any) => store.label === 'Unassigned')).toBe(true);
    expect(financeRow.stores.map((store: any) => store.code)).not.toContain('unknown');
  });
});
