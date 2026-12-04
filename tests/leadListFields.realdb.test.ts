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
import { getAllLeads, getLeadById } from '../src/controllers/lead.controller';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const adminId = new mongoose.Types.ObjectId();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60000);
const HEAVY_FIELDS = ['parsedContent', 'comments', 'notes', 'aiSummary', 'body'];
const SORTS = ['newest', 'latest_activity', 'customer_activity', 'waiting_longest'];

function fakeRes() {
  const res: any = {};
  res.status = (code: number) => { res.code = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

async function listed(query: Record<string, string> = {}) {
  const res = fakeRes();
  await getAllLeads({ orgId: ORG, query: { limit: '50', ...query } } as any, res);
  expect(res.code ?? 200).toBe(200);
  return (res.body?.data?.leads || []) as any[];
}

async function opened(leadId: unknown) {
  const res = fakeRes();
  await getLeadById({ orgId: ORG, params: { id: String(leadId) } } as any, res);
  expect(res.code ?? 200).toBe(200);
  return res.body?.data;
}

const byName = (leads: any[], firstName: string) => leads.find((lead) => lead.firstName === firstName);

let heavyId: unknown;

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
  ]);
}

describe('Real-DB: the leads list leaves out the heavy fields (local test DB only)', () => {
  beforeAll(async () => {
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name)) throw new Error('Local test DB only');
    await cleanup();
    await Organization.collection.insertOne({ _id: orgId, name: 'List Motors', slug: `list-${orgId}`, status: 'active', metadata: { aiAgentModes: { sms: 'off', email: 'off', webchat: 'off' } } } as any);
    const base = { organizationId: orgId, createdBy: adminId, source: 'Manual Entry', channel: 'email', isRead: true };
    await Lead.collection.insertMany([
      {
        ...base,
        firstName: 'Heavy',
        status: 'Not a Lead',
        email: 'heavy.list@example.com',
        subject: 'Question about the truck',
        body: '<html>'.padEnd(5000, 'b'),
        parsedContent: 'Full email text '.repeat(200),
        comments: 'Is the truck still available?',
        aiSummary: 'Customer asked about the truck.',
        aiSummaryGeneratedAt: minutesAgo(30),
        notes: [
          { _id: new mongoose.Types.ObjectId(), text: 'Called, no answer', authorType: 'user', authorName: 'Ada Admin', createdAt: minutesAgo(50) },
          { _id: new mongoose.Types.ObjectId(), text: 'Vendor, not a buyer', authorType: 'user', authorName: 'Ada Admin', createdAt: minutesAgo(40) },
        ],
        statusHistory: [
          { _id: new mongoose.Types.ObjectId(), from: 'New', to: 'Contacted', changedAt: minutesAgo(45) },
          { _id: new mongoose.Types.ObjectId(), from: 'Contacted', to: 'Not a Lead', reason: 'Vendor or partner', changedAt: minutesAgo(35) },
        ],
        createdAt: minutesAgo(60),
        updatedAt: minutesAgo(35),
        followUp: { lastCustomerActivityAt: minutesAgo(60) },
      },
      {
        ...base,
        firstName: 'Plain',
        status: 'New',
        email: 'plain.list@example.com',
        createdAt: minutesAgo(20),
        updatedAt: minutesAgo(20),
        followUp: { lastCustomerActivityAt: minutesAgo(20) },
      },
    ] as any[]);
    heavyId = (await Lead.findOne({ organizationId: orgId, firstName: 'Heavy' }).lean())?._id;
  });

  afterAll(cleanup);

  it.each(SORTS)('1. sorted by %s, a row has no email text, comments, notes or AI summary, and only the latest status change', async (sortBy) => {
    const heavy = byName(await listed({ sortBy, status: 'Not a Lead' }), 'Heavy');
    expect(heavy).toBeTruthy();
    for (const field of HEAVY_FIELDS) expect(heavy).not.toHaveProperty(field);
    expect(heavy.statusHistory).toHaveLength(1);
    expect(heavy.statusHistory[0]).toMatchObject({ from: 'Contacted', to: 'Not a Lead', reason: 'Vendor or partner' });
    expect(heavy).toMatchObject({ firstName: 'Heavy', status: 'Not a Lead', subject: 'Question about the truck' });
    expect(heavy.aiSummaryGeneratedAt).toBeTruthy();
    expect(heavy.updatedAt).toBeTruthy();
  });

  it.each(SORTS)('2. sorted by %s, a lead with no status changes still lists without any history', async (sortBy) => {
    const plain = byName(await listed({ sortBy }), 'Plain');
    expect(plain).toBeTruthy();
    expect(plain.statusHistory ?? []).toEqual([]);
    for (const field of HEAVY_FIELDS) expect(plain).not.toHaveProperty(field);
  });

  it('3. include=comments adds the comments and nothing else that is heavy', async () => {
    const heavy = byName(await listed({ include: 'comments', status: 'Not a Lead' }), 'Heavy');
    expect(heavy.comments).toBe('Is the truck still available?');
    for (const field of HEAVY_FIELDS.filter((name) => name !== 'comments')) expect(heavy).not.toHaveProperty(field);
    expect(heavy.statusHistory).toHaveLength(1);
    const other = byName(await listed({ include: 'notes', status: 'Not a Lead' }), 'Heavy');
    expect(other).not.toHaveProperty('comments');
    expect(other).not.toHaveProperty('notes');
  });

  it('4. opening the lead still returns the email text, comments, every note, the full status history and the AI summary', async () => {
    const lead = await opened(heavyId);
    expect(lead.parsedContent).toBe('Full email text '.repeat(200));
    expect(lead.comments).toBe('Is the truck still available?');
    expect(lead.notes.map((note: any) => note.text)).toEqual(['Called, no answer', 'Vendor, not a buyer']);
    expect(lead.statusHistory.map((entry: any) => entry.to)).toEqual(['Contacted', 'Not a Lead']);
    expect(lead.aiSummary).toBe('Customer asked about the truck.');
  });

  it('5. the list row is much smaller than the opened lead', async () => {
    const row = byName(await listed({ status: 'Not a Lead' }), 'Heavy');
    const full = await opened(heavyId);
    expect(JSON.stringify(row).length).toBeLessThan(JSON.stringify(full).length / 3);
  });
});
