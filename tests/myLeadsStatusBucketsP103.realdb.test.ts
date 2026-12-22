jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/utils/safeNotification', () => ({
  notifyOrgAdmins: jest.fn().mockResolvedValue(undefined),
  notifyUsers: jest.fn().mockResolvedValue(undefined),
  safeCreateNotification: jest.fn().mockResolvedValue(undefined),
}));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import Lead from '../src/models/lead.model';
import User from '../src/models/User.model';
import { getAllLeads, getAssignedNewCount, getLeadStatusCounts } from '../src/controllers/lead.controller';
import { MY_LEADS_CLOSED_STATUSES } from '../src/constants/leadStatus';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const rep = new mongoose.Types.ObjectId();
const otherRep = new mongoose.Types.ObjectId();
const stranger = new mongoose.Types.ObjectId();

const MINE: Array<[string, string]> = [
  ['Nora', 'New'],
  ['Cole', 'Contacted'],
  ['Ava', 'Attempted to Contact'],
  ['Finn', 'Contact in Future'],
  ['Ada', 'Appointment Set'],
  ['Sam', 'Sold'],
  ['Ivy', 'In Finance'],
  ['Ben', 'Bought Elsewhere'],
  ['Dee', 'Do Not Contact'],
  ['Dan', 'Declined'],
  ['Nell', 'No Longer Interested'],
  ['Mia', 'Missed Opportunity'],
  ['Cleo', 'Closed'],
  ['Otto', 'Old Custom Status'],
  ['Nate', 'Not a Lead'],
];
const OPEN_NAMES = ['Ada', 'Ava', 'Cole', 'Finn', 'Nora', 'Olga', 'Opie', 'Otto', 'Sasha'];
const CLOSED_NAMES = ['Ben', 'Cleo', 'Dan', 'Dee', 'Ivy', 'Mia', 'Nell', 'Sam'];

function fakeRes() {
  const res: any = { code: 200 };
  res.status = (code: number) => { res.code = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

async function names(query: Record<string, string>) {
  const res = fakeRes();
  await getAllLeads({ orgId: ORG, query: { limit: '100', ...query } } as any, res);
  expect(res.code).toBe(200);
  return ((res.body?.data?.leads || []) as any[]).map((lead) => lead.firstName).sort();
}

async function statusCounts(viewer: mongoose.Types.ObjectId | null, mine: boolean) {
  const res = fakeRes();
  const crmUser = viewer ? { _id: viewer, role: 'employee', fullName: 'Viewer' } : undefined;
  await getLeadStatusCounts({ orgId: ORG, crmUser, query: mine ? { mine: 'true' } : {} } as any, res);
  expect(res.code).toBe(200);
  return res.body?.data?.counts as Record<string, number>;
}

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
    User.collection.deleteMany({ _id: { $in: [rep, otherRep] } }),
  ]);
}

describe('Real-DB: My Leads open and closed buckets (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await cleanup();
    await Organization.collection.insertOne({ _id: orgId, name: 'Bucket Motors', slug: `bucket-${orgId}`, status: 'active' } as any);
    await User.collection.insertMany([
      { _id: rep, organizationId: orgId, email: `rep-${rep}@example.com`, name: 'Rep One', role: 'employee', isActive: true },
      { _id: otherRep, organizationId: orgId, email: `rep-${otherRep}@example.com`, name: 'Rep Two', role: 'employee', isActive: true },
    ] as any[]);
    const base = { organizationId: orgId, source: 'Manual Entry', channel: 'sms', isRead: true, createdAt: new Date(), updatedAt: new Date() };
    await Lead.collection.insertMany([
      ...MINE.map(([firstName, status]) => ({ ...base, firstName, status, assignedTo: rep })),
      { ...base, firstName: 'Sasha', status: 'Contacted', assignedTo: otherRep, splitRep: { userId: rep, name: 'Rep One' } },
      { ...base, firstName: 'Olga', status: 'Contacted', assignedTo: otherRep, onlineRep: rep },
      { ...base, firstName: 'Opie', status: 'New', onlineRep: rep },
      { ...base, firstName: 'Omar', status: 'Sold', onlineRep: otherRep },
      { ...base, firstName: 'Zed', status: 'Contacted', assignedTo: otherRep },
      { ...base, firstName: 'Zoe', status: 'Sold', assignedTo: otherRep },
      { ...base, firstName: 'Gone', status: 'Contacted', assignedTo: rep, combinedInto: { leadId: new mongoose.Types.ObjectId() } },
    ] as any[]);
  });

  afterAll(cleanup);

  it('uses the agreed wide closed list', () => {
    expect([...MY_LEADS_CLOSED_STATUSES].sort()).toEqual([
      'Bad Lead', 'Bought Elsewhere', 'Closed', 'Declined', 'Do Not Contact', 'In Finance',
      'Missed Opportunity', 'No Longer Interested', 'Online Financing', 'Sold',
    ]);
  });

  it('shows only open leads in the open bucket, including split deals and unknown old statuses', async () => {
    expect(await names({ assignedTo: String(rep), statusGroup: 'open' })).toEqual(OPEN_NAMES);
  });

  it('shows only closed leads in the closed bucket', async () => {
    expect(await names({ assignedTo: String(rep), statusGroup: 'closed' })).toEqual(CLOSED_NAMES);
  });

  it('shows every lead but Not a Lead without a bucket', async () => {
    expect(await names({ assignedTo: String(rep) })).toEqual([...OPEN_NAMES, ...CLOSED_NAMES].sort());
  });

  it('lets one status win over the bucket and keeps the old groups working', async () => {
    expect(await names({ assignedTo: String(rep), status: 'Contacted', statusGroup: 'closed' })).toEqual(['Cole', 'Olga', 'Sasha']);
    expect(await names({ assignedTo: String(rep), statusGroup: 'Sold' })).toEqual(['Ivy', 'Sam']);
    expect(await names({ statusGroup: 'nonsense' })).toEqual([...OPEN_NAMES, ...CLOSED_NAMES, 'Omar', 'Zed', 'Zoe'].sort());
  });

  it('shows leads where I am the online rep, with or without a sales rep', async () => {
    expect(await names({ assignedTo: String(rep), status: 'New' })).toEqual(['Nora', 'Opie']);
    expect(await names({ assignedTo: String(otherRep), statusGroup: 'closed' })).toEqual(['Omar', 'Zoe']);
    expect(await names({ assignedTo: 'unassigned', statusGroup: 'open' })).toEqual(['Opie']);
  });

  it('counts statuses for my leads only when asked', async () => {
    const mine = await statusCounts(rep, true);
    expect(mine.Contacted).toBe(3);
    expect(mine.New).toBe(2);
    expect(mine.Sold).toBe(1);
    expect(mine['Not a Lead']).toBe(1);
    const all = await statusCounts(rep, false);
    expect(all.Contacted).toBe(4);
    expect(all.Sold).toBe(3);
  });

  it('gives empty counts to someone who is not on the team', async () => {
    expect(await statusCounts(stranger, true)).toEqual({});
  });

  it('returns the open total with the My Leads count', async () => {
    const res = fakeRes();
    await getAssignedNewCount({ orgId: ORG, crmUser: { _id: rep, role: 'employee' }, query: {} } as any, res);
    expect(res.code).toBe(200);
    expect(res.body?.data).toMatchObject({ total: OPEN_NAMES.length + CLOSED_NAMES.length, open: OPEN_NAMES.length });
  });
});
