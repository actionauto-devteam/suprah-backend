jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => ({ to: () => ({ emit: jest.fn() }) }),
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import { DealDeskSettings } from '../src/models/DealDeskSupport.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadRoutes from '../src/routes/lead.route';
import { forgetRepSlots } from '../src/utils/leadRepSlot';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const ids = {
  adminUser: new mongoose.Types.ObjectId(), adminCrm: new mongoose.Types.ObjectId(),
  mgrCrmUser: new mongoose.Types.ObjectId(), mgrCrm: new mongoose.Types.ObjectId(),
  mgrOrgUser: new mongoose.Types.ObjectId(), mgrOrgCrm: new mongoose.Types.ObjectId(),
  ownerUser: new mongoose.Types.ObjectId(), ownerCrm: new mongoose.Types.ObjectId(),
  deskMgrUser: new mongoose.Types.ObjectId(), deskMgrCrm: new mongoose.Types.ObjectId(),
  reviewerUser: new mongoose.Types.ObjectId(), reviewerCrm: new mongoose.Types.ObjectId(),
  fmUser: new mongoose.Types.ObjectId(), fmCrm: new mongoose.Types.ObjectId(),
  samUser: new mongoose.Types.ObjectId(), samCrm: new mongoose.Types.ObjectId(),
  sueUser: new mongoose.Types.ObjectId(), sueCrm: new mongoose.Types.ObjectId(),
  ollyUser: new mongoose.Types.ObjectId(), ollyCrm: new mongoose.Types.ObjectId(),
};
const tokens = new Map<string, string>();
let serial = 0;
const nextPhone = () => `+1801554${String(1000 + (++serial)).slice(-4)}`;
const ALL_NAMES = ['ClosedOther', 'Free', 'LegacyMissing', 'Mine', 'SueFresh', 'SueWaited'];
const SAM_SEES = ['Free', 'LegacyMissing', 'Mine', 'SueWaited'];
const CLOSED = ['Sold', 'Not a Lead', 'Bought Elsewhere', 'Closed', 'No Longer Interested', 'Do Not Contact', 'Declined', 'Missed Opportunity'];

async function seedPeople() {
  const email = (key: string) => `${key}-${orgId}@example.com`;
  const users: Array<[string, mongoose.Types.ObjectId, string, string]> = [
    ['admin', ids.adminUser, 'admin', 'admin'],
    ['mgrcrm', ids.mgrCrmUser, 'employee', 'member'],
    ['mgrorg', ids.mgrOrgUser, 'employee', 'manager'],
    ['owner', ids.ownerUser, 'admin', 'owner'],
    ['deskmgr', ids.deskMgrUser, 'employee', 'member'],
    ['reviewer', ids.reviewerUser, 'employee', 'member'],
    ['fm', ids.fmUser, 'employee', 'member'],
    ['sam', ids.samUser, 'employee', 'member'],
    ['sue', ids.sueUser, 'employee', 'member'],
    ['olly', ids.ollyUser, 'employee', 'member'],
  ];
  await User.collection.insertMany(users.map(([key, id, role, organizationRole]) => ({
    _id: id, name: key, email: email(key), password: 'x', role, organizationId: orgId, organizationRole, isActive: true,
  })) as any[]);
  const crm: Array<[string, mongoose.Types.ObjectId, string, string?]> = [
    ['admin', ids.adminCrm, 'admin'],
    ['mgrcrm', ids.mgrCrm, 'manager'],
    ['mgrorg', ids.mgrOrgCrm, 'employee'],
    ['owner', ids.ownerCrm, 'employee'],
    ['deskmgr', ids.deskMgrCrm, 'employee'],
    ['reviewer', ids.reviewerCrm, 'employee'],
    ['fm', ids.fmCrm, 'employee'],
    ['sam', ids.samCrm, 'employee', 'Sales'],
    ['sue', ids.sueCrm, 'employee'],
    ['olly', ids.ollyCrm, 'employee', 'OnlineTeam'],
  ];
  await CrmUser.collection.insertMany(crm.map(([key, id, role, department]) => ({
    _id: id, organizationId: orgId, fullName: key, username: `${key}-${orgId}`, email: email(key), role, isActive: true, password: 'x',
    ...(department ? { department } : {}),
  })) as any[]);
  for (const [key, id] of crm.map(([key, id]) => [key, id] as const)) tokens.set(key, generateCrmToken(String(id)));
  await DealDeskSettings.collection.insertOne({
    organizationId: orgId,
    managerIds: [ids.deskMgrCrm],
    reviewerIds: [ids.reviewerCrm],
    financeManagerIds: [ids.fmCrm],
  } as any);
}

async function makeLead(lastName: string, more: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId, createdBy: ids.adminUser, firstName: lastName === 'SueFresh' ? 'HiddenSue' : 'Pat', lastName,
    phone: lastName === 'SueFresh' ? '+18015540999' : nextPhone(),
    email: `lead${++serial}-${orgId}@example.com`, source: 'Website Inquiry', channel: 'web', status: 'Contacted',
    subject: 'Tacoma', comments: 'Available?', assignedTo: ids.sueUser, assignedAt: new Date(), ...more,
  } as any);
}

const auth = (who: string) => ({ Authorization: `Bearer ${tokens.get(who)}` });
const listAs = (who: string, query: Record<string, string | number> = {}) =>
  request(app).get('/api/leads').query({ limit: 50, listScope: 'inbox', ...query }).set(auth(who)).expect(200);
const namesIn = (res: any) => res.body.data.leads.map((lead: any) => lead.lastName).sort();
const statusCounts = async (who: string) =>
  (await request(app).get('/api/leads/status-counts').query({ listScope: 'inbox' }).set(auth(who)).expect(200)).body.data.counts as Record<string, number>;
const openTotal = (counts: Record<string, number>) =>
  Object.entries(counts).filter(([status]) => !CLOSED.includes(status)).reduce((sum, [, value]) => sum + value, 0);

describe('Real-DB: Lead Inbox full visibility for managers, admins and desk roles (local MongoDB only)', () => {
  beforeAll(async () => {
    const mainDb = mongoose.connection.db?.databaseName || '';
    const leadsDb = Lead.db.db?.databaseName || '';
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mainDb) || !/_test$/.test(leadsDb)) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${mainDb} (leads: ${leadsDb})`);
    }
    await Organization.collection.insertOne({ _id: orgId, name: 'Inbox Motors', slug: `inbox-${orgId}`, status: 'active', metadata: {} } as any);
    await seedPeople();
    forgetRepSlots();
    await makeLead('Mine', { assignedTo: ids.samUser });
    await makeLead('Free', { assignedTo: null, assignedAt: null });
    const missing = await makeLead('LegacyMissing');
    await Lead.collection.updateOne({ _id: missing._id }, { $unset: { assignedTo: '', onlineRep: '', splitRep: '' } });
    await makeLead('SueFresh');
    await makeLead('SueWaited', { followUp: { awaitingReplySince: new Date(Date.now() - 61 * 60_000) } });
    await makeLead('ClosedOther', { status: 'Sold' });
  });

  it('lets CRM managers, admins, website managers, owners, desk roles and the Online Team see every lead', async () => {
    for (const who of ['admin', 'mgrcrm', 'mgrorg', 'owner', 'deskmgr', 'reviewer', 'fm', 'olly']) {
      const res = await listAs(who);
      expect(namesIn(res)).toEqual(ALL_NAMES);
      expect(res.body.data.total).toBe(ALL_NAMES.length);
      const slots = await request(app).get('/api/leads/rep-slots').set(auth(who)).expect(200);
      expect(slots.body.data.limitedInbox).toBe(false);
    }
  });

  it('keeps a sales rep on assigned, unassigned, legacy assignedTo and 1 hour waiting leads only', async () => {
    const res = await listAs('sam');
    expect(namesIn(res)).toEqual(SAM_SEES);
    expect(res.body.data.total).toBe(SAM_SEES.length);
    const slots = await request(app).get('/api/leads/rep-slots').set(auth('sam')).expect(200);
    expect(slots.body.data.limitedInbox).toBe(true);
  });

  it('matches the All Leads open total to the open list for each viewer', async () => {
    for (const who of ['admin', 'mgrorg', 'deskmgr', 'fm', 'sam']) {
      const listed = await listAs(who, { statusGroup: 'open' });
      expect(listed.body.data.total).toBe(openTotal(await statusCounts(who)));
    }
  });

  it('lets a sales rep find any customer by name or phone without widening the default list', async () => {
    expect(namesIn(await listAs('sam', { search: 'HiddenSue' }))).toEqual(['SueFresh']);
    expect(namesIn(await listAs('sam', { search: '8015540999' }))).toEqual(['SueFresh']);
    expect(namesIn(await listAs('sam'))).toEqual(SAM_SEES);
  });
});
