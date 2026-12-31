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

async function soldLead(orgId: mongoose.Types.ObjectId, seller: any, extras: Record<string, unknown> = {}) {
  const soldAt = new Date();
  return Lead.create({
    organizationId: orgId,
    firstName: 'Buyer',
    lastName: String(seller.fullName || 'Lead'),
    phone: `801555${Math.floor(1000 + Math.random() * 8999)}`,
    email: `buyer.${seller._id}.${Math.random().toString(16).slice(2)}@example.test`,
    channel: 'web',
    source: 'Website Inquiry',
    status: 'Sold',
    location: 'Lehi',
    createdBy: seller._id,
    assignedTo: seller._id,
    statusHistory: [{ from: 'Working', to: 'Sold', changedAt: soldAt, changedBy: seller._id }],
    vehicle: { year: '2018', make: 'Honda', model: 'Civic' },
    ...extras,
  });
}

function namesOf(payload: any): string[] {
  return [
    ...(payload.salesTop || []),
    ...(payload.performanceTop || []),
    ...(payload.salesBottom || []),
    ...(payload.performanceBottom || []),
    ...(payload.rows || []),
    payload.biggestClimber,
    payload.self,
  ].filter(Boolean).map((row: any) => row.name);
}

describe('performance leaderboard sales and online lanes', () => {
  const orgId = new mongoose.Types.ObjectId();
  let admin: any;
  let candice: any;
  let keaton: any;
  let floorThree: any;
  let floorFour: any;
  let floorFive: any;
  let beth: any;
  let onlineTwo: any;
  let financeMgr: any;
  let recon: any;
  let accountingAdmin: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(TEST_URI);
    admin = await makeCrm(orgId, 'admin', 'Lane Admin', { department: 'OperationsTeam' });
    candice = await makeCrm(orgId, 'employee', 'Candice Saligumba');
    keaton = await makeCrm(orgId, 'employee', 'Keaton Pierce');
    floorThree = await makeCrm(orgId, 'employee', 'Floor Three');
    floorFour = await makeCrm(orgId, 'employee', 'Floor Four');
    floorFive = await makeCrm(orgId, 'employee', 'Floor Five');
    beth = await makeCrm(orgId, 'employee', 'Beth Reyes', { department: 'OnlineTeam' });
    onlineTwo = await makeCrm(orgId, 'employee', 'Online Two', { department: 'OnlineTeam' });
    financeMgr = await makeCrm(orgId, 'employee', 'Finance Desk', { department: 'FundingTeam' });
    recon = await makeCrm(orgId, 'employee', 'Lot Recon', { department: 'Recon' });
    accountingAdmin = await makeCrm(orgId, 'admin', 'Books Admin', { department: 'Accounting' });
    await makeCrm(orgId, 'employee', 'Support Bot', { department: 'SalesAndFinance', isBot: true });
    await CrmLocation.create({
      organizationId: String(orgId),
      code: 'lehi',
      name: 'Lehi',
      aliases: ['Lehi'],
      aliasKeys: ['lehi'],
      stockPrefixes: [],
      status: 'active',
      revision: 1,
      createdBy: { userId: String(admin._id), name: 'Lane Admin', role: 'admin' },
      updatedBy: { userId: String(admin._id), name: 'Lane Admin', role: 'admin' },
    });

    await soldLead(orgId, candice);
    await soldLead(orgId, candice);
    await soldLead(orgId, keaton);
    await soldLead(orgId, floorThree);
    await soldLead(orgId, floorFour);
    await soldLead(orgId, floorFive);
    await soldLead(orgId, beth, { onlineRep: beth._id, location: 'Online' });
    await soldLead(orgId, beth, { onlineRep: beth._id, location: 'Online' });
    await soldLead(orgId, onlineTwo, { onlineRep: onlineTwo._id, location: 'Online' });
    await soldLead(orgId, financeMgr);
    await soldLead(orgId, recon);
    await soldLead(orgId, accountingAdmin);
    await soldLead(orgId, admin);
  });

  afterAll(async () => {
    await Promise.all([
      CrmUser.deleteMany({ organizationId: orgId }),
      Lead.deleteMany({ organizationId: orgId }),
      CrmLocation.deleteMany({ organizationId: String(orgId) }),
    ]);
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  });

  it('returns only in-person salespeople for lane=sales', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    expect(res.status).toBe(200);
    expect(res.body.data.lane).toBe('sales');
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).toEqual(expect.arrayContaining(['Candice Saligumba', 'Keaton Pierce', 'Floor Three', 'Floor Four', 'Floor Five']));
    for (const excluded of ['Beth Reyes', 'Online Two', 'Finance Desk', 'Lot Recon', 'Books Admin', 'Lane Admin', 'Support Bot']) {
      expect(names).not.toContain(excluded);
    }
    expect(res.body.data.rows.every((row: any) => row.roleLabel === 'Sales')).toBe(true);
    expect(res.body.data.salesTop.every((row: any) => names.includes(row.name))).toBe(true);
    expect(res.body.data.performanceTop.every((row: any) => names.includes(row.name))).toBe(true);
    for (const excluded of ['Beth Reyes', 'Finance Desk', 'Lot Recon', 'Books Admin', 'Lane Admin']) {
      expect(namesOf(res.body.data)).not.toContain(excluded);
    }
    expect(res.body.data.rows.length).toBeGreaterThan(3);
    const fourthSales = [...res.body.data.rows].sort((a: any, b: any) => a.salesRank - b.salesRank).slice(3);
    const fourthPerf = [...res.body.data.rows].sort((a: any, b: any) => a.performanceRank - b.performanceRank).slice(3);
    expect(fourthSales.every((row: any) => row.department === 'SalesAndFinance')).toBe(true);
    expect(fourthPerf.every((row: any) => row.department === 'SalesAndFinance')).toBe(true);
  });

  it('returns only online salespeople for lane=online', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=online&period=today');
    expect(res.status).toBe(200);
    expect(res.body.data.lane).toBe('online');
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).toEqual(expect.arrayContaining(['Beth Reyes', 'Online Two']));
    for (const excluded of ['Candice Saligumba', 'Keaton Pierce', 'Finance Desk', 'Lot Recon', 'Books Admin', 'Lane Admin']) {
      expect(names).not.toContain(excluded);
    }
    expect(res.body.data.rows.every((row: any) => row.roleLabel === 'Online')).toBe(true);
    expect(res.body.data.salesTop.length).toBeGreaterThan(0);
    expect(res.body.data.performanceTop.length).toBeGreaterThan(0);
    expect(res.body.data.totals.activeRepCount).toBe(2);
    for (const excluded of ['Candice Saligumba', 'Finance Desk', 'Lot Recon']) {
      expect(namesOf(res.body.data)).not.toContain(excluded);
    }
    const bethRow = res.body.data.rows.find((row: any) => row.name === 'Beth Reyes');
    expect(bethRow.units).toBe(2);
  });

  it('treats lane=sales&store=online as the Online Sales lane', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&store=online&period=today');
    expect(res.status).toBe(200);
    expect(res.body.data.lane).toBe('online');
    expect(res.body.data.storeFilter).toBe('online');
    const names = res.body.data.rows.map((row: any) => row.name);
    expect(names).toEqual(expect.arrayContaining(['Beth Reyes', 'Online Two']));
    expect(names).not.toContain('Candice Saligumba');
    expect(names).not.toContain('Finance Desk');
  });

  it('keeps non-salespeople with deals off the podium and #4+ lists', async () => {
    signIn(admin);
    const sales = await request(app()).get('/api/analytics/leaderboard/performance?lane=sales&period=today');
    const online = await request(app()).get('/api/analytics/leaderboard/performance?lane=online&period=today');
    expect(sales.status).toBe(200);
    expect(online.status).toBe(200);
    for (const payload of [sales.body.data, online.body.data]) {
      const ranked = namesOf(payload);
      expect(ranked).not.toContain('Finance Desk');
      expect(ranked).not.toContain('Lot Recon');
      expect(ranked).not.toContain('Books Admin');
      expect(ranked).not.toContain('Lane Admin');
      expect(ranked).not.toContain('Support Bot');
    }
    expect(sales.body.data.salesTop.map((row: any) => row.name)).not.toContain('Beth Reyes');
    expect(online.body.data.salesTop.map((row: any) => row.name)).not.toContain('Candice Saligumba');
  });

  it('defaults OnlineTeam viewers to the online lane and still accepts finance', async () => {
    signIn(beth);
    const onlineViewer = await request(app()).get('/api/analytics/leaderboard/performance?lane=online&period=today');
    expect(onlineViewer.status).toBe(200);
    expect(onlineViewer.body.data.defaultLane).toBe('online');
    expect(onlineViewer.body.data.self?.name).toBe('Beth Reyes');

    signIn(financeMgr);
    const financeViewer = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(financeViewer.status).toBe(200);
    expect(financeViewer.body.data.lane).toBe('finance');
    expect(financeViewer.body.data.defaultLane).toBe('finance');
    expect(financeViewer.body.data.self?.name).toBe('Finance Desk');

    signIn(admin);
    const finance = await request(app()).get('/api/analytics/leaderboard/performance?lane=finance&period=today');
    expect(finance.status).toBe(200);
    expect(finance.body.data.lane).toBe('finance');
    expect(finance.body.data.rows.map((row: any) => row.name)).toContain('Finance Desk');
    expect(finance.body.data.rows.map((row: any) => row.name)).not.toContain('Candice Saligumba');
  });

  it('rejects unknown lanes', async () => {
    signIn(admin);
    const res = await request(app()).get('/api/analytics/leaderboard/performance?lane=service&period=today');
    expect(res.status).toBe(400);
  });
});
