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
import DealersCloudClosedDeal from '../../src/models/DealersCloudClosedDeal.model';
import { errorHandler } from '../../src/middleware/error.middleware';
import dealersCloudClosedDealsRoute from '../../src/routes/dealersCloudClosedDeals.routes';
import { upsertClosedDeals } from '../../src/services/dealersCloudClosedDeals/mongoStore';
import { resolveDealStaff } from '../../src/services/dealersCloudClosedDeals/resolveDeals';

const TEST_URI = process.env.MONGODB_URI_TEST || 'mongodb://127.0.0.1:27018/suprah_unit_test';

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/crm/dealerscloud/closed-deals', dealersCloudClosedDealsRoute);
  server.use(errorHandler);
  return server;
}

async function makeCrm(orgId: mongoose.Types.ObjectId, role: 'admin' | 'manager' | 'employee', label: string) {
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
  });
}

describe('DealersCloud closed-deal manual overrides', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let manager: any;
  let employee: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Override Admin');
    manager = await makeCrm(orgId, 'manager', 'Override Manager');
    employee = await makeCrm(orgId, 'employee', 'Override Seller');
    await DealersCloudClosedDeal.create({
      organizationId: orgId,
      dealId: 'override-1',
      storeCode: 'lehi',
      soldAtId: '1359428',
      dealDate: new Date('2026-12-20T12:00:00.000Z'),
      dealDateText: '12/20/2026',
      vin: '1HGCM82633A00OV01',
      stockNumber: 'L9101',
      salePrice: null,
      vgp: null,
      netPl: null,
      dealTypeText: 'Cash',
      dealStatusText: 'Contracted',
      sellerName: null,
      secondSellerName: null,
      signerName: null,
      missingFields: ['sellerName', 'signerName', 'salePrice', 'vgp', 'netPL'],
      syncedAt: new Date(),
    });
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      DealersCloudClosedDeal.deleteMany({ organizationId: orgId }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('rejects non-admin/non-manager PATCH and clear with 403', async () => {
    mockSignIn.crmUser = employee;
    mockSignIn.orgId = String(orgId);
    const patch = await request(app())
      .patch('/api/crm/dealerscloud/closed-deals/override-1/override')
      .send({ reason: 'fill seller', sellerName: 'Override Seller' });
    expect(patch.status).toBe(403);
    const clear = await request(app())
      .delete('/api/crm/dealerscloud/closed-deals/override-1/override')
      .send({ reason: 'revert' });
    expect(clear.status).toBe(403);
  });

  it('lets admin/manager fill missing fields and updates effective values', async () => {
    mockSignIn.crmUser = manager;
    mockSignIn.orgId = String(orgId);
    const res = await request(app())
      .patch('/api/crm/dealerscloud/closed-deals/override-1/override')
      .send({
        reason: 'DealersCloud omitted seller and money fields',
        sellerName: 'Override Seller',
        signerName: 'Desk Finance',
        salePrice: 15000,
        vgp: 1200,
        netPl: 800,
        sellerCrmUserId: String(employee._id),
      });
    expect(res.status).toBe(200);
    expect(res.body.data.deal.effectiveSellerName).toBe('Override Seller');
    expect(res.body.data.deal.sellerName).toBeNull();
    expect(res.body.data.deal.hasManualOverride).toBe(true);
    expect(res.body.data.deal.missingFields).not.toEqual(expect.arrayContaining(['sellerName', 'signerName', 'salePrice']));
    expect(JSON.stringify(res.body)).not.toMatch(/customer|phone|email|address/i);
  });

  it('re-sync updates raw DealersCloud fields without clobbering overrides or history', async () => {
    const before = await DealersCloudClosedDeal.findOne({ organizationId: orgId, dealId: 'override-1' }).lean();
    const resolved = resolveDealStaff([{
      dealId: 'override-1',
      storeCode: 'lehi',
      soldAtId: '1359428',
      dealDate: new Date('2026-12-21T12:00:00.000Z'),
      dealDateText: '12/21/2026',
      vehicleId: '1',
      vin: '1HGCM82633A00OV01',
      stockNumber: 'L9101',
      modelYear: 2020,
      make: 'Honda',
      model: 'Civic',
      mileage: 1000,
      salePrice: 15100,
      saleTotal: 15100,
      balanceDue: 0,
      typeOfDeal: '1',
      dealTypeText: 'Cash',
      dealStatusId: '4',
      dealStatusText: 'Funded',
      sellerName: null,
      secondSellerName: null,
      signerName: null,
      lienHolderName: null,
      leadSourceName: 'Website',
      paymentModeText: 'Cash',
      bankName: null,
      lastFundedDateAddText: null,
      totalCostPlusPackFee: null,
      vgp: 1300,
      netPl: 850,
      commissionPaid: null,
      amountFinanced: null,
    }], {}, []);
    await upsertClosedDeals(String(orgId), resolved);
    const after = await DealersCloudClosedDeal.findOne({ organizationId: orgId, dealId: 'override-1' }).lean();
    expect(after?.dealStatusText).toBe('Funded');
    expect(after?.salePrice).toBe(15100);
    expect(after?.manualOverride?.sellerName).toBe('Override Seller');
    expect(after?.overrideHistory?.length).toBe(before?.overrideHistory?.length);
    expect(after?.effectiveSellerName).toBe('Override Seller');
    expect(after?.effectiveSalePrice).toBe(15000);
  });

  it('clears an override, reverts to the raw DealersCloud value, and logs history', async () => {
    mockSignIn.crmUser = admin;
    mockSignIn.orgId = String(orgId);
    const res = await request(app())
      .delete('/api/crm/dealerscloud/closed-deals/override-1/override')
      .send({ reason: 'Raw DealersCloud seller is now present', fields: ['salePrice'] });
    expect(res.status).toBe(200);
    expect(res.body.data.deal.effectiveSalePrice).toBe(15100);
    expect(res.body.data.deal.overrideHistory.some((entry: any) => entry.action === 'clear' && entry.field === 'salePrice')).toBe(true);
    const listed = await request(app()).get('/api/crm/dealerscloud/closed-deals?hasOverride=true');
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toMatch(/"Customer"|phone|email|address/i);
  });
});
