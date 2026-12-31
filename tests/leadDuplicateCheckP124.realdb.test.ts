process.env.LEADS_DB_NAME = 'task9_dupleads_test';

jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/services/leadNoticeRouting.service', () => ({
  ...jest.requireActual('../src/services/leadNoticeRouting.service'),
  notifyLeadPeople: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/communication.service', () => ({
  ...jest.requireActual('../src/services/communication.service'),
  triggerAiReplyForNewInquiry: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/aiEmailReply.service', () => ({
  ...jest.requireActual('../src/services/aiEmailReply.service'),
  triggerAiEmailReplyForNewInquiry: jest.fn().mockResolvedValue(undefined),
}));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import CrmUser from '../src/models/CrmUser.model';
import User from '../src/models/User.model';
import Lead from '../src/models/lead.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import LeadCombineRecord from '../src/models/LeadCombineRecord.model';
import { createInquiry } from '../src/controllers/lead.controller';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadIntakeRoutes from '../src/routes/leadIntake.routes';
import { MAX_POSSIBLE_DUPLICATES } from '../src/services/leadDuplicateCombine.service';

const orgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const adminId = new mongoose.Types.ObjectId();
const repId = new mongoose.Types.ObjectId();
const inactiveId = new mongoose.Types.ObjectId();
const ritaId = new mongoose.Types.ObjectId();
const samId = new mongoose.Types.ObjectId();

const app = express();
app.use(express.json());
app.post('/api/leads', (req: any, _res, next) => {
  req.orgId = String(orgId);
  req.crmUser = { _id: repId, fullName: 'Remy Rep' };
  next();
}, createInquiry);
app.use('/api/crm/lead-intake', leadIntakeRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const tokens: Record<string, string> = {};
let serial = 0;
const phoneDigits = () => `801555${String(6000 + (++serial)).slice(-4)}`;
const email = () => `dupe${++serial}@example.com`;

async function makeLead(extra: Record<string, unknown>, org = orgId) {
  return Lead.create({
    organizationId: org,
    createdBy: adminId,
    firstName: 'Dana',
    lastName: 'Dupe',
    source: 'Email Inquiry',
    channel: 'email',
    status: 'Contacted',
    isRead: true,
    ...extra,
  } as any);
}

const addLead = (extra: Record<string, unknown>) =>
  request(app).post('/api/leads').send({ firstName: 'Nina', lastName: 'New', email: '', phone: '', ...extra });

const duplicatesOf = (leadId: unknown, who = 'rep') =>
  request(app).get(`/api/crm/lead-intake/leads/${leadId}/possible-duplicates`).set({ Authorization: `Bearer ${tokens[who]}` });

const countFor = (filter: Record<string, unknown>) => Lead.countDocuments({ organizationId: orgId, ...filter });

describe('Real-DB: duplicate check on Add Lead and the possible duplicate chip (Phase 124 Task 9, local MongoDB only)', () => {
  afterAll(async () => {
    if (Lead.db.name === 'task9_dupleads_test') await Lead.db.dropDatabase();
  });

  beforeAll(async () => {
    await Promise.all([Lead.createIndexes(), LeadIntakeAudit.init(), LeadCombineRecord.init()]);
    await Organization.collection.insertMany([
      { _id: orgId, name: 'Dupe Motors', slug: `dupe-${orgId}`, status: 'active', metadata: {} },
      { _id: otherOrgId, name: 'Other Motors', slug: `dupe-${otherOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    const crm = (_id: mongoose.Types.ObjectId, fullName: string, role: string, extra: Record<string, unknown> = {}) => ({
      _id, organizationId: orgId, fullName, username: `dupe-${_id}`, email: `dupe-${_id}@example.com`, role, isActive: true, password: 'x', ...extra,
    });
    await CrmUser.collection.insertMany([
      crm(adminId, 'Ada Admin', 'admin'),
      crm(repId, 'Remy Rep', 'employee'),
      crm(inactiveId, 'Ivy Inactive', 'employee', { isActive: false }),
    ] as any[]);
    await User.collection.insertMany([
      { _id: ritaId, name: 'Rita Rep', email: `rita-${ritaId}@example.com`, role: 'employee', organizationId: orgId, isActive: true },
      { _id: samId, name: 'Sam Seller', email: `sam-${samId}@example.com`, role: 'employee', organizationId: orgId, isActive: true },
    ] as any[]);
    tokens.rep = generateCrmToken(String(repId));
    tokens.admin = generateCrmToken(String(adminId));
    tokens.inactive = generateCrmToken(String(inactiveId));
  });

  it('stops Add Lead when an open card has the same phone, and names the rep on that card', async () => {
    const digits = phoneDigits();
    const existing = await makeLead({ phone: `+1${digits}`, assignedTo: ritaId, status: 'Appointment Set' });
    const before = await countFor({});

    const res = await addLead({ phone: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`, duplicateCheck: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('possible_duplicate');
    expect(res.body.matches).toEqual([
      { id: String(existing._id), name: 'Dana Dupe', status: 'Appointment Set', assignedRepName: 'Rita Rep', matchedOn: 'phone' },
    ]);
    expect(await countFor({})).toBe(before);
  });

  it('matches by email too, ignores case and spaces, and shows no rep when the card has none', async () => {
    const address = email();
    const existing = await makeLead({ email: address, status: 'New' });
    const res = await addLead({ email: `  ${address.toUpperCase()} `, duplicateCheck: true });
    expect(res.status).toBe(409);
    expect(res.body.matches).toEqual([
      { id: String(existing._id), name: 'Dana Dupe', status: 'New', assignedRepName: null, matchedOn: 'email' },
    ]);
  });

  it('lists a card once even when both the phone and the email match, newest first, and at most five cards', async () => {
    const digits = phoneDigits();
    const address = email();
    const both = await makeLead({ phone: digits, email: address, assignedTo: samId, createdAt: new Date(Date.now() - 60_000) });
    const res = await addLead({ phone: digits, email: address, duplicateCheck: true });
    expect(res.status).toBe(409);
    expect(res.body.matches).toHaveLength(1);
    expect(res.body.matches[0]).toMatchObject({ id: String(both._id), matchedOn: 'phone', assignedRepName: 'Sam Seller' });

    const crowded = phoneDigits();
    const made: any[] = [];
    for (let i = 0; i < MAX_POSSIBLE_DUPLICATES + 2; i += 1) {
      made.push(await makeLead({ phone: crowded, firstName: `Card${i}`, createdAt: new Date(Date.now() - (10 - i) * 60_000) }));
    }
    const many = await addLead({ phone: crowded, duplicateCheck: true });
    expect(many.status).toBe(409);
    expect(many.body.matches).toHaveLength(MAX_POSSIBLE_DUPLICATES);
    expect(many.body.matches[0].id).toBe(String(made[made.length - 1]._id));
  });

  it('adds the lead when the rep presses Add anyway', async () => {
    const digits = phoneDigits();
    const existing = await makeLead({ phone: digits, assignedTo: ritaId });
    const res = await addLead({ phone: digits, duplicateCheck: true, addAnyway: true, note: 'Wife of the first customer' });
    expect(res.status).toBe(201);
    expect(String(res.body.data._id)).not.toBe(String(existing._id));
    expect(await countFor({ normalizedPhone: `+1${digits}` })).toBe(2);
  });

  it('does not stop Add Lead for closed, sold, lost, Not a Lead or merged cards, or for another dealership', async () => {
    const digits = phoneDigits();
    const keeper = await makeLead({ email: email() });
    await makeLead({ phone: digits, status: 'Closed' });
    await makeLead({ phone: digits, status: 'Sold' });
    await makeLead({ phone: digits, status: 'In Finance' });
    await makeLead({ phone: digits, status: 'Bought Elsewhere' });
    await makeLead({ phone: digits, status: 'Missed Opportunity' });
    await makeLead({ phone: digits, status: 'Not a Lead' });
    await makeLead({ phone: digits, status: 'Contacted' }, otherOrgId);
    const merged = await makeLead({ phone: digits, status: 'Contacted' });
    await Lead.updateOne({ _id: merged._id }, { $set: { combinedInto: { leadId: keeper._id, at: new Date(), previousStatus: 'Contacted' } } });

    const res = await addLead({ phone: digits, duplicateCheck: true });
    expect(res.status).toBe(201);
  });

  it('leaves other ways of creating a lead exactly as before', async () => {
    const digits = phoneDigits();
    await makeLead({ phone: digits, assignedTo: ritaId });
    const noFlag = await addLead({ phone: digits, source: 'Phone Call' });
    expect(noFlag.status).toBe(201);
    const stringFlag = await addLead({ phone: digits, duplicateCheck: 'true' });
    expect(stringFlag.status).toBe(201);
    expect(await countFor({ normalizedPhone: `+1${digits}` })).toBe(3);

    const missing = await addLead({ phone: '', email: '', duplicateCheck: true });
    expect(missing.status).toBe(400);
  });

  it('does not treat a placeholder phone or email as a match', async () => {
    await makeLead({ phone: '8015555555', email: 'none@none.com' });
    const res = await addLead({ phone: '(801) 555-5555', email: 'none@none.com', duplicateCheck: true });
    expect(res.status).toBe(201);
  });

  it('finds other open cards for the chip, with the rep name, and skips merged, closed, unverified and other dealership cards', async () => {
    const digits = phoneDigits();
    const address = email();
    const open = await makeLead({ phone: digits, email: address });
    const byPhone = await makeLead({ phone: `+1${digits}`, firstName: 'Phil', assignedTo: ritaId, createdAt: new Date(Date.now() - 120_000) });
    const byEmail = await makeLead({ email: address.toUpperCase(), firstName: 'Emma', status: 'Pending', createdAt: new Date(Date.now() - 60_000) });
    await makeLead({ phone: digits, status: 'Sold' });
    await makeLead({ phone: digits, status: 'Not a Lead' });
    await makeLead({ phone: digits, intakeIdentity: 'unverified', channel: 'webchat' });
    await makeLead({ phone: digits }, otherOrgId);
    const merged = await makeLead({ phone: digits });
    await Lead.updateOne({ _id: merged._id }, { $set: { status: 'Closed', combinedInto: { leadId: open._id, at: new Date(), previousStatus: 'Contacted' } } });

    const res = await duplicatesOf(open._id);
    expect(res.status).toBe(200);
    expect(res.body.data.matches).toEqual([
      { id: String(byEmail._id), name: 'Emma Dupe', status: 'Pending', assignedRepName: null, matchedOn: 'email' },
      { id: String(byPhone._id), name: 'Phil Dupe', status: 'Contacted', assignedRepName: 'Rita Rep', matchedOn: 'phone' },
    ]);

    const fromOther = await duplicatesOf(byPhone._id);
    expect(fromOther.body.data.matches.map((match: any) => match.id)).toEqual([String(open._id)]);
  });

  it('shows no chip on a card that is closed, merged or an unverified chat, and none after the merge', async () => {
    const digits = phoneDigits();
    const keep = await makeLead({ phone: digits });
    const closed = await makeLead({ phone: digits, status: 'Closed' });
    const chat = await makeLead({ phone: digits, intakeIdentity: 'unverified', channel: 'webchat' });
    const other = await makeLead({ phone: digits, status: 'New' });

    expect((await duplicatesOf(closed._id)).body.data.matches).toEqual([]);
    expect((await duplicatesOf(chat._id)).body.data.matches).toEqual([]);
    expect((await duplicatesOf(keep._id)).body.data.matches.map((match: any) => match.id)).toEqual([String(other._id)]);

    const merge = await request(app)
      .post(`/api/crm/lead-intake/leads/${keep._id}/merge`)
      .set({ Authorization: `Bearer ${tokens.rep}` })
      .send({ mergeLeadId: String(other._id) });
    expect(merge.status).toBe(200);
    expect((await duplicatesOf(keep._id)).body.data.matches).toEqual([]);
    expect((await duplicatesOf(other._id)).body.data.matches).toEqual([]);
    const kept: any = await Lead.findById(keep._id).lean();
    expect(kept.notes || []).toEqual([]);
  });

  it('uses the same sign-in rules as merging, and refuses unknown or other dealership cards', async () => {
    const lead = await makeLead({ phone: phoneDigits() });
    const foreign = await makeLead({ phone: phoneDigits() }, otherOrgId);
    expect((await duplicatesOf(lead._id, 'admin')).status).toBe(200);
    expect((await request(app).get(`/api/crm/lead-intake/leads/${lead._id}/possible-duplicates`)).status).toBe(401);
    expect((await duplicatesOf(lead._id, 'inactive')).status).toBe(403);
    expect((await duplicatesOf(foreign._id)).status).toBe(404);
    expect((await duplicatesOf('not-an-id')).status).toBe(404);
  });
});
