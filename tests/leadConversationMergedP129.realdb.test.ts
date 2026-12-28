const mockThreadsGet = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    gmail: jest.fn(() => ({ users: { threads: { get: mockThreadsGet }, messages: { get: jest.fn(), list: jest.fn(), send: jest.fn(), modify: jest.fn() } } })),
    auth: { OAuth2: jest.fn().mockImplementation(() => ({ setCredentials: jest.fn(), on: jest.fn(), generateAuthUrl: jest.fn(), getToken: jest.fn() })) },
    calendar: jest.fn(() => ({})),
    oauth2: jest.fn(() => ({})),
    drive: jest.fn(() => ({})),
    people: jest.fn(() => ({})),
  },
}));
jest.mock('../src/controllers/lead.controller', () => ({
  ...jest.requireActual('../src/controllers/lead.controller'),
  getCentralOAuth2Client: jest.fn().mockResolvedValue({}),
}));
jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn().mockResolvedValue({ id: 'out-1' }),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import OrgLeadConfig from '../src/models/OrgLeadConfig.model';
import Lead from '../src/models/lead.model';
import LeadInquiry from '../src/models/LeadInquiry.model';
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import LeadCombineRecord from '../src/models/LeadCombineRecord.model';
import WebChatSession from '../src/models/WebChatSession.model';
import WebChatMessage from '../src/models/WebChatMessage.model';
import { CallLog, CommunicationMessage, Conversation } from '../src/models/communication.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadRoutes from '../src/routes/lead.route';
import leadIntakeRoutes from '../src/routes/leadIntake.routes';
import { encrypt } from '../src/utils/crypto';
import { clearLeadIntakeModeCache } from '../src/services/leadIntakeControl.service';
import { buildLeadConversation, leadsMergedInto, loadConversationItems } from '../src/services/leadConversation.service';

const app = express();
app.use(express.json());
app.use('/api/leads', leadRoutes);
app.use('/api/crm/lead-intake', leadIntakeRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const otherOrgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const OTHER_ORG = String(otherOrgId);
const ids = { owner: new mongoose.Types.ObjectId(), employee: new mongoose.Types.ObjectId() };
const tokens: Record<string, string> = {};
let serial = 0;
const nextPhone = () => `+1801557${String(2000 + (++serial)).slice(-4)}`;
const nextEmail = () => `merged${++serial}@example.com`;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const b64 = (text: string) => Buffer.from(text, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
const savedAcceptance = process.env.LOCAL_UI_ACCEPTANCE_MODE;
const gmailThreads: Record<string, any[]> = {};

const get = (path: string) => request(app).get(path).set({ Authorization: `Bearer ${tokens.employee}` });
const post = (path: string, body: Record<string, unknown> = {}) => request(app).post(path).set({ Authorization: `Bearer ${tokens.employee}` }).send(body);
const merge = (keep: unknown, other: unknown) => post(`/api/crm/lead-intake/leads/${keep}/merge`, { mergeLeadId: String(other) });
const conversation = async (lead: unknown, query = '') => (await get(`/api/leads/${lead}/conversation${query}`)).body.data;
const bodiesOf = (data: any) => data.items.map((item: any) => item.body);

async function makeLead(contact: { phone?: string; email?: string }, minutes: number, extra: Record<string, unknown> = {}) {
  const lead = await Lead.create({
    organizationId: orgId, createdBy: ids.owner, firstName: 'Pat', lastName: 'Lee', phone: contact.phone, email: contact.email,
    source: 'Website Inquiry', channel: 'web', status: 'New', comments: 'Is the Tacoma available?', ...extra,
  });
  await Lead.collection.updateOne({ _id: lead._id }, { $set: { createdAt: minutesAgo(minutes) } });
  return lead;
}

async function text(lead: any, phone: string, direction: 'inbound' | 'outbound', body: string, minutes: number, org = ORG) {
  const thread = await Conversation.findOneAndUpdate(
    { orgId: org, customerPhone: phone },
    { $setOnInsert: { orgId: org, customerPhone: phone } },
    { upsert: true, new: true },
  );
  const message = await CommunicationMessage.create({
    orgId: org, conversationId: thread!._id, leadId: lead._id, direction, body, from: phone, to: '+18015550999',
    status: direction === 'inbound' ? 'received' : 'delivered',
    ...(direction === 'outbound' ? { sentBy: { userId: String(ids.employee), name: 'Erin' } } : {}),
  });
  await CommunicationMessage.collection.updateOne({ _id: message._id }, { $set: { createdAt: minutesAgo(minutes) } });
  return message;
}

async function call(lead: any, phone: string, minutes: number) {
  const log = await CallLog.create({ orgId: ORG, leadId: lead._id, direction: 'inbound', from: phone, to: '+18015550999', status: 'missed', providerCallControlId: `cc-p129-${++serial}` });
  await CallLog.collection.updateOne({ _id: log._id }, { $set: { createdAt: minutesAgo(minutes), startedAt: minutesAgo(minutes) } });
  return log;
}

async function chat(lead: any, body: string, minutes: number) {
  const session = await WebChatSession.create({ organizationId: ORG, leadId: lead._id, tokenHash: `p129-${++serial}`, visitorName: 'Pat' });
  const message = await WebChatMessage.create({ organizationId: ORG, sessionId: session._id, leadId: lead._id, direction: 'inbound', body });
  await WebChatMessage.collection.updateOne({ _id: message._id }, { $set: { createdAt: minutesAgo(minutes) } });
  return message;
}

function gmail(id: string, threadId: string, from: string, body: string, minutes: number) {
  return { id, threadId, internalDate: String(minutesAgo(minutes).getTime()), payload: { headers: [{ name: 'From', value: from }], mimeType: 'text/plain', body: { data: b64(body) } } };
}

const note = (text: string, minutes: number) => ({ _id: new mongoose.Types.ObjectId(), text, createdAt: minutesAgo(minutes), authorName: 'Erin', authorType: 'user' });

describe('Real-DB: merged leads show in one conversation (Phase 129, local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Promise.all([Lead.createIndexes(), LeadInquiry.init(), LeadIntakeControl.init(), LeadIntakeAudit.init(), LeadCombineRecord.init(), WebChatSession.init()]);
    await Organization.collection.insertMany([
      { _id: orgId, name: 'Merged Motors', slug: `merged-${orgId}`, status: 'active', metadata: {} },
      { _id: otherOrgId, name: 'Other Motors', slug: `merged-${otherOrgId}`, status: 'active', metadata: {} },
    ] as any[]);
    await User.collection.insertOne({ _id: ids.owner, name: 'Olivia Owner', email: `merged-owner-${orgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: orgId, isActive: true } as any);
    await CrmUser.collection.insertOne({
      _id: ids.employee, organizationId: orgId, fullName: 'Erin Employee', username: `merged-${ids.employee}`, email: `merged-emp-${orgId}@example.com`, role: 'admin', isActive: true, password: 'x',
    } as any);
    await OrgLeadConfig.collection.insertOne({
      organizationId: orgId, connectedBy: ids.owner, gmailAddress: 'sales@merged.example.com', accessToken: encrypt('local-test-access'), refreshToken: encrypt('local-test-refresh'),
      expiryDate: Date.now() + 3600000, gmailConnected: true, isActive: true,
    } as any);
    tokens.employee = generateCrmToken(String(ids.employee));
  });

  beforeEach(() => {
    clearLeadIntakeModeCache();
    mockThreadsGet.mockReset();
    mockThreadsGet.mockImplementation(async ({ id }: any) => ({ data: { messages: gmailThreads[id] || [] } }));
  });

  afterAll(async () => {
    if (savedAcceptance === undefined) delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    else process.env.LOCAL_UI_ACCEPTANCE_MODE = savedAcceptance;
    const dbName = mongoose.connection.db?.databaseName || '';
    if (/test/i.test(dbName) && /127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      await mongoose.connection.db!.dropDatabase();
    }
  });

  it('shows the merged lead’s texts, calls, chats, emails, inquiries and notes in the main conversation, and Undo takes them out again', async () => {
    const phone = nextPhone();
    const email = nextEmail();
    const oldThread = `p129-old-${serial}`;
    const mainThread = `p129-main-${serial}`;
    const older = await makeLead({ phone, email }, 500, {
      threadId: oldThread, comments: 'Do you still have the white Tacoma?', notes: [note('Old lead note', 400)],
    });
    const main = await makeLead({ phone, email }, 120, { threadId: mainThread, comments: 'Is the Tundra still for sale?', notes: [note('Main lead note', 30)] });
    await text(older, phone, 'inbound', 'Old lead text', 450);
    await text(older, phone, 'outbound', 'Old reply text', 440);
    await call(older, phone, 420);
    await chat(older, 'Old chat message', 410);
    await text(main, phone, 'inbound', 'Main lead text', 100);
    const trade = await LeadInquiry.create({
      organizationId: orgId, kind: 'provider_inquiry', receivedAt: minutesAgo(300), channel: 'email', source: 'Email Lead', contact: { email },
      comments: 'I also have a trade-in', association: { state: 'associated', outcome: 'appended', leadId: older._id },
    });
    await LeadInquiry.create({
      organizationId: orgId, kind: 'email_reply', receivedAt: minutesAgo(60), channel: 'email', contact: { email, normalizedEmail: email },
      comments: 'Reply that went to the old lead', sourceIds: { gmailMessageId: `g-shared-${serial}`, gmailThreadId: mainThread },
      association: { state: 'associated', leadId: older._id, outcome: 'appended' },
    });
    gmailThreads[oldThread] = [gmail(`g-old-${serial}`, oldThread, email, 'Old email question', 350)];
    gmailThreads[mainThread] = [gmail(`g-shared-${serial}`, mainThread, email, 'Reply that went to the old lead', 60)];

    const before = await conversation(main._id);
    expect(bodiesOf(before)).toEqual(expect.not.arrayContaining(['Old lead text', 'Old chat message', 'Old email question', 'Reply that went to the old lead']));

    expect((await merge(main._id, older._id)).status).toBe(200);
    const after = await conversation(main._id);
    const bodies = bodiesOf(after);
    expect(bodies).toEqual(expect.arrayContaining([
      'Old lead text', 'Old reply text', 'Old chat message', 'I also have a trade-in', 'Old email question',
      'Reply that went to the old lead', 'Do you still have the white Tacoma?', 'Old lead note', 'Main lead text', 'Main lead note',
    ]));
    expect(bodies.filter((body: string) => body === 'Reply that went to the old lead')).toHaveLength(1);
    expect(after.items.filter((item: any) => item.kind === 'call')).toHaveLength(1);
    expect(after.items.find((item: any) => item.id === `inquiry:${trade._id}`)).toBeTruthy();
    const times = after.items.map((item: any) => item.occurredAt);
    expect([...times].sort()).toEqual(times);
    expect(new Set(after.items.map((item: any) => item.id)).size).toBe(after.items.length);
    expect(after.items.find((item: any) => item.body === 'Old lead note').note).toMatchObject({ combined: true });
    expect(after.items.find((item: any) => item.body === 'Main lead note').note.combined).toBeUndefined();
    expect(after.items.find((item: any) => item.id === `inquiry:lead:${main._id}`).inquiry.isOriginal).toBe(true);
    expect(after.items.find((item: any) => item.id === `inquiry:lead:${older._id}`).inquiry.isOriginal).toBe(false);
    expect(after.items.filter((item: any) => item.inquiry?.isOriginal)).toHaveLength(1);
    expect(after.items.every((item: any) => ['message', 'call', 'note', 'inquiry'].includes(item.kind))).toBe(true);
    expect(after.combine).toMatchObject({ combined: { count: 1 }, canUndo: true });
    expect(after.earlier.leads.map((entry: any) => entry._id)).not.toContain(String(older._id));

    expect((await post(`/api/crm/lead-intake/leads/${main._id}/undo-combine`)).status).toBe(200);
    const undone = await conversation(main._id);
    expect(bodiesOf(undone)).toEqual(expect.not.arrayContaining(['Old lead text', 'Old chat message', 'Old email question', 'Old lead note', 'Reply that went to the old lead']));
    expect(bodiesOf(undone)).toEqual(expect.arrayContaining(['Main lead text', 'Main lead note']));
    expect(undone.combine).toBeNull();
  });

  it('follows merges of merges, but leaves out linked chats and other dealerships', async () => {
    const phone = nextPhone();
    const first = await makeLead({ phone }, 600, { comments: 'First request' });
    const second = await makeLead({ phone }, 400, { comments: 'Second request' });
    const main = await makeLead({ phone }, 200, { comments: 'Main request' });
    await text(first, phone, 'inbound', 'First lead text', 590);
    await text(second, phone, 'inbound', 'Second lead text', 390);
    await text(main, phone, 'inbound', 'Main lead text', 190);
    expect((await merge(second._id, first._id)).status).toBe(200);
    expect((await merge(main._id, second._id)).status).toBe(200);

    const linked = await makeLead({ phone }, 300, { comments: 'Linked chat' });
    await Lead.collection.updateOne({ _id: linked._id }, { $set: { status: 'Closed', combinedInto: { leadId: main._id, at: new Date(), previousStatus: 'New', via: 'link' } } });
    await text(linked, phone, 'inbound', 'Linked chat leftover', 290);
    const foreign = await Lead.create({ organizationId: otherOrgId, createdBy: ids.owner, firstName: 'Sam', lastName: 'Other', phone, status: 'Closed', source: 'Website Inquiry' });
    await Lead.collection.updateOne({ _id: foreign._id }, { $set: { combinedInto: { leadId: main._id, at: new Date(), previousStatus: 'New', via: 'combine' } } });
    await text(foreign, phone, 'inbound', 'Other dealer text', 280, OTHER_ORG);

    expect((await leadsMergedInto(ORG, main._id)).map((entry: any) => String(entry._id)).sort()).toEqual([String(first._id), String(second._id)].sort());
    const data = await conversation(main._id);
    const bodies = bodiesOf(data);
    expect(bodies).toEqual(expect.arrayContaining(['First lead text', 'Second lead text', 'Main lead text']));
    expect(bodies).toEqual(expect.not.arrayContaining(['Linked chat leftover', 'Other dealer text', 'Linked chat']));
    const earlierIds = data.earlier.leads.map((entry: any) => entry._id);
    expect(earlierIds).toEqual(expect.not.arrayContaining([String(first._id), String(second._id), String(linked._id), String(foreign._id)]));
    expect(await leadsMergedInto(ORG, main._id, 1)).toHaveLength(1);
  });

  it('pages through the merged conversation in order with no gaps or repeats', async () => {
    const phone = nextPhone();
    const older = await makeLead({ phone }, 400, { notes: [note('Older note', 330)] });
    const main = await makeLead({ phone }, 300, { notes: [note('Main note', 120)] });
    for (let index = 0; index < 12; index += 1) {
      await text(index % 2 ? older : main, phone, index % 3 ? 'inbound' : 'outbound', `Paged text ${index}`, 390 - index * 10);
    }
    await call(older, phone, 385);
    await call(older, phone, 255);
    await call(main, phone, 150);
    await chat(older, 'Paged chat one', 365);
    await chat(older, 'Paged chat two', 345);
    expect((await merge(main._id, older._id)).status).toBe(200);

    const full = await conversation(main._id, '?limit=200');
    expect(full.nextCursor).toBeNull();
    const fullIds = full.items.map((item: any) => item.id);
    expect(bodiesOf(full)).toEqual(expect.arrayContaining(['Paged text 1', 'Paged text 2', 'Paged chat one', 'Older note', 'Main note']));
    expect(fullIds).toContain(`inquiry:lead:${main._id}`);
    expect(fullIds).not.toContain(`inquiry:lead:${older._id}`);

    const first = await conversation(main._id, '?limit=4');
    let collected = first.items.map((item: any) => item.id);
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor && pages < 40) {
      const page = await conversation(main._id, `?limit=4&before=${cursor}`);
      expect(page.earlier).toBeNull();
      collected = [...page.items.map((item: any) => item.id), ...collected];
      cursor = page.nextCursor;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(3);
    expect(cursor).toBeNull();
    expect(new Set(collected).size).toBe(collected.length);
    expect(collected).toEqual(fullIds);
  });

  it('keeps AI drafts and One Room on the lead’s own records only', async () => {
    const phone = nextPhone();
    const older = await makeLead({ phone }, 300);
    const main = await makeLead({ phone }, 100);
    await text(older, phone, 'inbound', 'Only on the older lead', 290);
    await text(main, phone, 'inbound', 'On the main lead', 90);
    expect((await merge(main._id, older._id)).status).toBe(200);

    const inbox = await conversation(main._id);
    expect(bodiesOf(inbox)).toEqual(expect.arrayContaining(['Only on the older lead', 'On the main lead']));

    const oneRoom: any = await buildLeadConversation(ORG, String(main._id), { limit: 40 });
    expect(oneRoom.items.map((item: any) => item.body)).toContain('On the main lead');
    expect(oneRoom.items.map((item: any) => item.body)).not.toContain('Only on the older lead');
    expect(oneRoom.earlier.leads).toEqual(expect.arrayContaining([expect.objectContaining({ _id: String(older._id), combined: true })]));

    const leadDoc: any = await Lead.findById(main._id).lean();
    const ai = await loadConversationItems(ORG, leadDoc, { limit: 60 });
    expect(ai.items.map((item) => item.body)).toContain('On the main lead');
    expect(ai.items.map((item) => item.body)).not.toContain('Only on the older lead');
  });

  it('keeps earlier leads that were not combined, and shows a combined lead’s history inside the lead it went into', async () => {
    const phone = nextPhone();
    const email = nextEmail();
    const sold = await makeLead({ phone, email }, 5000, { status: 'Sold', comments: 'Bought the Civic' });
    const soldDuplicate = await makeLead({ phone, email }, 4900, { status: 'Closed', comments: 'Civic question again' });
    await text(soldDuplicate, phone, 'inbound', 'Text on the sold duplicate', 4890);
    expect((await merge(sold._id, soldDuplicate._id)).status).toBe(200);
    const older = await makeLead({ phone, email }, 300);
    const main = await makeLead({ phone, email }, 100);
    expect((await merge(main._id, older._id)).status).toBe(200);

    const data = await conversation(main._id);
    expect(data.earlier.available).toBe(true);
    expect(data.earlier.leads.map((entry: any) => entry._id)).toEqual([String(sold._id)]);
    expect(data.earlier.leads[0]).toMatchObject({ combined: false, closed: true });

    const soldView = await get(`/api/leads/${main._id}/conversation/earlier/${sold._id}`);
    expect(soldView.status).toBe(200);
    expect(soldView.body.data.items.map((item: any) => item.body)).toContain('Text on the sold duplicate');
  });

  it('shows each real inquiry once and never repeats the same request', async () => {
    const phone = nextPhone();
    const email = nextEmail();
    const mainInquiryId = new mongoose.Types.ObjectId();
    const otherInquiryId = new mongoose.Types.ObjectId();
    const twinInquiryId = new mongoose.Types.ObjectId();
    const main = await makeLead({ phone, email }, 100, { comments: 'Is the RAV4 available?', sourceInquiryId: mainInquiryId });
    const copy = await makeLead({ phone, email }, 120, { comments: 'Is the RAV4 available?' });
    const twin = await makeLead({ phone, email }, 110, { comments: 'Is the RAV4 available?', sourceInquiryId: twinInquiryId });
    const other = await makeLead({ phone, email }, 2000, { comments: 'Looking for a truck under 30k', sourceInquiryId: otherInquiryId });
    const different = await makeLead({ phone, email }, 4000, { comments: 'Do you take trade-ins?' });
    await LeadInquiry.create({
      _id: mainInquiryId, organizationId: orgId, kind: 'provider_inquiry', receivedAt: minutesAgo(100), channel: 'email', source: 'Email Lead', contact: { email },
      comments: 'Is the RAV4 available?', association: { state: 'associated', outcome: 'created_lead', leadId: main._id },
    });
    await LeadInquiry.create({
      _id: otherInquiryId, organizationId: orgId, kind: 'provider_inquiry', receivedAt: minutesAgo(2000), channel: 'email', source: 'Email Lead', contact: { email },
      comments: 'Looking for a truck under 30k', association: { state: 'associated', outcome: 'created_lead', leadId: other._id },
    });
    await LeadInquiry.create({
      _id: twinInquiryId, organizationId: orgId, kind: 'provider_inquiry', receivedAt: minutesAgo(110), channel: 'email', source: 'Email Lead', contact: { email },
      comments: 'Is the RAV4 available?', association: { state: 'associated', outcome: 'created_lead', leadId: twin._id },
    });
    for (const lead of [copy, twin, other, different]) expect((await merge(main._id, lead._id)).status).toBe(200);

    const data = await conversation(main._id);
    const bodies = bodiesOf(data);
    expect(bodies.filter((body: string) => body === 'Is the RAV4 available?')).toHaveLength(1);
    expect(bodies.filter((body: string) => body === 'Looking for a truck under 30k')).toHaveLength(1);
    expect(bodies.filter((body: string) => body === 'Do you take trade-ins?')).toHaveLength(1);
    const itemIds = data.items.map((item: any) => item.id);
    expect(itemIds).toEqual(expect.arrayContaining([`inquiry:${mainInquiryId}`, `inquiry:${otherInquiryId}`, `inquiry:lead:${different._id}`]));
    expect(itemIds).toEqual(expect.not.arrayContaining([`inquiry:lead:${main._id}`, `inquiry:lead:${copy._id}`, `inquiry:lead:${other._id}`, `inquiry:${twinInquiryId}`, `inquiry:lead:${twin._id}`]));
    expect(data.items.filter((item: any) => item.inquiry?.isOriginal).map((item: any) => item.id)).toEqual([`inquiry:${mainInquiryId}`]);
  });
});
