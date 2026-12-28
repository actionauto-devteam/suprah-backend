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
import CrmLocation from '../../src/models/CrmLocation.model';
import DealersCloudClosedDeal from '../../src/models/DealersCloudClosedDeal.model';
import DealersCloudEmployee from '../../src/models/DealersCloudEmployee.model';
import Lead from '../../src/models/lead.model';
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

describe('DealersCloud flag-gated Sales closed-deal credit', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let seller: any;
  let partner: any;
  let finance: any;
  let wholesale: any;
  let online: any;
  let tester: any;
  let webdev: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Board Admin');
    seller = await makeCrm(orgId, 'employee', 'Alex Rivera');
    partner = await makeCrm(orgId, 'employee', 'Jordan Hale');
    finance = await makeCrm(orgId, 'employee', 'Steena Berry', { department: 'FundingTeam' });
    wholesale = await makeCrm(orgId, 'employee', 'Marielle Babano');
    online = await makeCrm(orgId, 'employee', 'Online Closer', { department: 'OnlineTeam' });
    tester = await makeCrm(orgId, 'employee', 'Customer Test');
    webdev = await makeCrm(orgId, 'employee', 'Charl Narvaez', { department: 'WebDev' });
    const actor = { userId: String(admin._id), name: 'Board Admin', role: 'admin' };
    await CrmLocation.create({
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
    });
    const soldAt = new Date();
    await Lead.create({
      organizationId: orgId,
      firstName: 'Lead',
      lastName: 'Owner',
      phone: '8015550111',
      email: 'lead.owner@example.test',
      channel: 'web',
      source: 'Website Inquiry',
      status: 'Sold',
      createdBy: finance._id,
      assignedTo: finance._id,
      statusHistory: [{ from: 'Working', to: 'Sold', changedAt: soldAt, changedBy: finance._id }],
    });
    await DealersCloudEmployee.create([
      { organizationId: orgId, businessId: '1', name: 'Alex Rivera', designation: 'Sales Representative', roles: ['Sales Rep'], isSalesRep: true, isFinanceRep: false, syncedAt: soldAt },
      { organizationId: orgId, businessId: '2', name: 'Jordan Hale', designation: 'Sales Representative', roles: ['Sales Rep'], isSalesRep: true, isFinanceRep: false, syncedAt: soldAt },
      { organizationId: orgId, businessId: '3', name: 'Steena Berry', designation: 'F&I Manager', roles: ['F&I'], isSalesRep: false, isFinanceRep: true, syncedAt: soldAt },
      { organizationId: orgId, businessId: '4', name: 'Marielle Babano', designation: 'Wholesale', roles: ['Wholesale'], isSalesRep: false, isFinanceRep: false, syncedAt: soldAt },
    ]);
    await DealersCloudClosedDeal.create([
      {
        organizationId: orgId,
        dealId: 'dc-solo',
        storeCode: 'lehi',
        soldAtId: '1359428',
        dealDate: soldAt,
        dealDateText: '12/23/2026',
        vin: '1HGCM82633A00DC01',
        stockNumber: 'L9001',
        vehicleId: '501',
        salePrice: 20000,
        dealTypeText: 'Finance',
        dealStatusText: 'Contracted',
        sellerName: 'Alex Rivera',
        secondSellerName: null,
        signerName: 'Steena Berry',
        leadSourceName: 'Website',
        vgp: 1000,
        netPl: 800,
        sellerMatch: { userId: null, crmUserId: String(seller._id), name: 'Alex Rivera', source: 'exact-name' },
        signerMatch: { userId: null, crmUserId: String(finance._id), name: 'Steena Berry', source: 'exact-name' },
        syncedAt: soldAt,
      },
      {
        organizationId: orgId,
        dealId: 'dc-split',
        storeCode: 'lehi',
        soldAtId: '1359428',
        dealDate: soldAt,
        dealDateText: '12/23/2026',
        vin: '1HGCM82633A00DC02',
        stockNumber: 'L9002',
        salePrice: 10000,
        dealTypeText: 'Cash',
        dealStatusText: 'Funded',
        sellerName: 'Alex Rivera',
        secondSellerName: 'Jordan Hale',
        signerName: 'Steena Berry',
        leadSourceName: 'Cars.com',
        sellerMatch: { userId: null, crmUserId: String(seller._id), name: 'Alex Rivera', source: 'exact-name' },
        secondSellerMatch: { userId: null, crmUserId: String(partner._id), name: 'Jordan Hale', source: 'exact-name' },
        syncedAt: soldAt,
      },
      {
        organizationId: orgId,
        dealId: 'dc-wholesale',
        storeCode: 'lehi',
        soldAtId: '1359428',
        dealDate: soldAt,
        dealTypeText: 'Wholesale',
        dealStatusText: 'Funded',
        sellerName: 'Marielle Babano',
        signerName: 'Steena Berry',
        salePrice: 8000,
        syncedAt: soldAt,
      },
    ]);
    mockSignIn.crmUser = admin;
    mockSignIn.orgId = String(orgId);
  });

  afterAll(async () => {
    delete process.env.DEALERSCLOUD_SALES_LEADERBOARD_ENABLED;
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      CrmLocation.deleteMany({ organizationId: String(orgId) }),
      Lead.deleteMany({ organizationId: orgId }),
      DealersCloudClosedDeal.deleteMany({ organizationId: orgId }),
      DealersCloudEmployee.deleteMany({ organizationId: orgId }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('keeps finance staff off the in-person Sales board while the DealersCloud switch is off', async () => {
    delete process.env.DEALERSCLOUD_SALES_LEADERBOARD_ENABLED;
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(res.status).toBe(200);
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).not.toContain('Steena Berry');
    expect(names).not.toContain('Online Closer');
    expect(names).not.toContain('Customer Test');
    expect(names).not.toContain('Charl Narvaez');
    expect(res.body.data.totals.units).toBe(0);
  });

  it('credits only in-person retail SellerName/SecondSellerName deals and keeps non-reps off the board', async () => {
    process.env.DEALERSCLOUD_SALES_LEADERBOARD_ENABLED = 'true';
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(res.status).toBe(200);
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).toEqual(expect.arrayContaining(['Alex Rivera', 'Jordan Hale']));
    expect(names).not.toEqual(expect.arrayContaining(['Steena Berry', 'Marielle Babano', 'Online Closer', 'Customer Test', 'Charl Narvaez']));
    const alex = res.body.data.rows.find((row: any) => row.name === 'Alex Rivera');
    const jordan = res.body.data.rows.find((row: any) => row.name === 'Jordan Hale');
    expect(alex.units).toBe(1.5);
    expect(jordan.units).toBe(0.5);
    expect(alex.revenue).toBe(25000);
    expect(jordan.revenue).toBe(5000);
    expect(res.body.data.totals.units).toBe(2);
    expect(res.body.data.totals.revenue).toBe(30000);
    delete process.env.DEALERSCLOUD_SALES_LEADERBOARD_ENABLED;
  });
});
