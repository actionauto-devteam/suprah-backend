jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: jest.fn(),
  verifyWebhookSignature: jest.fn(() => true),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import LeadInquiry from '../src/models/LeadInquiry.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import LeadCombineRecord from '../src/models/LeadCombineRecord.model';
import WebChatSession from '../src/models/WebChatSession.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadIntakeRoutes from '../src/routes/leadIntake.routes';
import { combineLeadsManually } from '../src/services/leadDuplicateCombine.service';

const app = express();
app.use(express.json());
app.use('/api/crm/lead-intake', leadIntakeRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const people = {
  admin: new mongoose.Types.ObjectId(),
  manager: new mongoose.Types.ObjectId(),
  rep: new mongoose.Types.ObjectId(),
};
const tokens: Record<string, string> = {};
const as = (who: keyof typeof people) => ({ Authorization: `Bearer ${tokens[who]}` });
let serial = 0;
const phone = () => `+1801556${String(4000 + (++serial)).slice(-4)}`;
const email = () => `chatcombine${++serial}@example.com`;

async function makeLead(extra: Record<string, unknown>) {
  return Lead.create({
    organizationId: orgId,
    createdBy: people.admin,
    firstName: 'Cora',
    lastName: 'Chat',
    source: 'Email Inquiry',
    channel: 'email',
    status: 'Contacted',
    isRead: true,
    ...extra,
  } as any);
}

async function makeChat(contact: { phone?: string; email?: string }, candidates: unknown[] = []) {
  const inquiryId = new mongoose.Types.ObjectId();
  const lead = await makeLead({ ...contact, firstName: 'Visitor', source: 'Website Chat', channel: 'webchat', status: 'New', intakeIdentity: 'unverified', sourceInquiryId: inquiryId });
  await LeadInquiry.collection.insertOne({
    _id: inquiryId,
    organizationId: orgId,
    kind: 'webchat_session',
    intakePolicy: 'isolate',
    receivedAt: new Date(),
    association: { state: 'associated', leadId: lead._id, outcome: 'created_lead' },
    review: candidates.length
      ? { state: 'pending', kind: 'possible_match', reason: 'unverified_contact_kept_separate', candidateLeadIds: candidates, resolution: null }
      : { state: 'none', candidateLeadIds: [] },
    version: 0,
  } as any);
  const sessionId = new mongoose.Types.ObjectId();
  await WebChatSession.collection.insertOne({ _id: sessionId, organizationId: ORG, leadId: lead._id, tokenHash: 'x', visitorName: 'Visitor', createdAt: new Date(), updatedAt: new Date() } as any);
  return { lead, inquiryId, sessionId };
}

const merge = (keep: unknown, body: Record<string, unknown>, who: keyof typeof people = 'manager') =>
  request(app).post(`/api/crm/lead-intake/leads/${keep}/merge`).set(as(who)).send(body);
const undo = (lead: unknown) => request(app).post(`/api/crm/lead-intake/leads/${lead}/undo-combine`).set(as('admin'));

describe('Real-DB: combining website chat cards (Phase 110, local MongoDB only)', () => {
  beforeAll(async () => {
    await Promise.all([Lead.createIndexes(), LeadInquiry.init(), LeadIntakeAudit.init(), LeadCombineRecord.init(), WebChatSession.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Chat Motors', slug: `chat-${orgId}`, status: 'active', metadata: {} } as any);
    const crm = (_id: mongoose.Types.ObjectId, fullName: string, role: string) => ({
      _id, organizationId: orgId, fullName, username: `chat-${_id}`, email: `chat-${_id}@example.com`, role, isActive: true, password: 'x',
    });
    await CrmUser.collection.insertMany([
      crm(people.admin, 'Ada Admin', 'admin'),
      crm(people.manager, 'Max Manager', 'manager'),
      crm(people.rep, 'Remy Rep', 'employee'),
    ] as any[]);
    for (const who of Object.keys(people) as Array<keyof typeof people>) tokens[who] = generateCrmToken(String(people[who]));
  });

  it('merges a website chat card into the card you keep, moves the live chat and settles its Needs Review item', async () => {
    const shared = phone();
    const keep = await makeLead({ phone: shared, email: email() });
    const chat = await makeChat({ phone: shared }, [keep._id]);

    const res = await merge(keep._id, { mergeLeadId: String(chat.lead._id) });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ mainLeadId: String(keep._id), combinedLeadIds: [String(chat.lead._id)] });

    const closed: any = await Lead.findById(chat.lead._id).lean();
    expect(closed.status).toBe('Closed');
    expect(String(closed.combinedInto.leadId)).toBe(String(keep._id));
    const session: any = await WebChatSession.findById(chat.sessionId).lean();
    expect(String(session.leadId)).toBe(String(keep._id));
    const inquiry: any = await LeadInquiry.findById(chat.inquiryId).lean();
    expect(inquiry.review).toMatchObject({ state: 'resolved', resolution: 'associated', resolvedBy: { name: 'Max Manager' } });
    expect(String(inquiry.association.leadId)).toBe(String(chat.lead._id));
    const audit: any = await LeadIntakeAudit.findOne({ organizationId: orgId, inquiryId: chat.inquiryId, event: 'review_resolved' }).lean();
    expect(audit).toMatchObject({ resolution: 'associated', actor: { kind: 'staff', name: 'Max Manager' } });
    const kept: any = await Lead.findById(keep._id).lean();
    expect(kept.intakeIdentity).toBeUndefined();
    expect(kept.status).toBe('Contacted');
  });

  it('keeps a website chat card, confirms it, and the undo puts everything back', async () => {
    const shared = email();
    const other = await makeLead({ email: shared, phone: phone(), status: 'Pending' });
    const chat = await makeChat({ email: shared }, [other._id]);

    const res = await merge(chat.lead._id, { mergeLeadId: String(other._id) }, 'admin');
    expect(res.status).toBe(200);
    const kept: any = await Lead.findById(chat.lead._id).lean();
    expect(kept.intakeIdentity).toBeUndefined();
    expect(kept.phone).toBe(other.phone);
    expect(kept.customerLink?.status).toBeDefined();
    const record: any = await LeadCombineRecord.findOne({ organizationId: orgId, mainLeadId: chat.lead._id }).lean();
    expect(record.mainBefore.intakeIdentity).toBe('unverified');
    expect((await LeadInquiry.findById(chat.inquiryId).lean() as any).review.state).toBe('resolved');

    const undone = await undo(chat.lead._id);
    expect(undone.status).toBe(200);
    expect(undone.body.data.restoredLeadIds).toEqual([String(other._id)]);
    const back: any = await Lead.findById(chat.lead._id).lean();
    expect(back.intakeIdentity).toBe('unverified');
    expect(back.phone).toBeUndefined();
    const restored: any = await Lead.findById(other._id).lean();
    expect(restored.status).toBe('Pending');
    expect(restored.combinedInto).toBeUndefined();
  });

  it('moves the live chat back to the chat card when the merge is undone', async () => {
    const keep = await makeLead({ phone: phone() });
    const chat = await makeChat({ phone: phone() });
    expect((await merge(keep._id, { mergeLeadId: String(chat.lead._id) })).status).toBe(200);
    expect(String((await WebChatSession.findById(chat.sessionId).lean() as any).leadId)).toBe(String(keep._id));
    expect((await undo(keep._id)).status).toBe(200);
    expect(String((await WebChatSession.findById(chat.sessionId).lean() as any).leadId)).toBe(String(chat.lead._id));
    const reopened: any = await Lead.findById(chat.lead._id).lean();
    expect(reopened.status).toBe('New');
    expect(reopened.intakeIdentity).toBe('unverified');
  });

  it('leaves a Needs Review item about a different lead open', async () => {
    const unrelated = await makeLead({ phone: phone() });
    const chat = await makeChat({ phone: phone() }, [unrelated._id]);
    const other = await makeLead({ email: email() });
    expect((await merge(chat.lead._id, { mergeLeadId: String(other._id) })).status).toBe(200);
    const inquiry: any = await LeadInquiry.findById(chat.inquiryId).lean();
    expect(inquiry.review.state).toBe('pending');
    expect(await LeadIntakeAudit.countDocuments({ organizationId: orgId, inquiryId: chat.inquiryId, event: 'review_resolved' })).toBe(0);
  });

  it('works the same way from the extension, and a rep can merge a website chat card too', async () => {
    const repKeep = await makeLead({ phone: phone() });
    const repChat = await makeChat({ phone: phone() });
    expect((await merge(repKeep._id, { mergeLeadId: String(repChat.lead._id) }, 'rep')).status).toBe(200);
    expect(String((await WebChatSession.findById(repChat.sessionId).lean() as any).leadId)).toBe(String(repKeep._id));

    const shared = phone();
    const keep = await makeLead({ phone: shared });
    const chat = await makeChat({ phone: shared }, [keep._id]);
    const result = await combineLeadsManually({
      organizationId: ORG,
      keepLeadId: String(keep._id),
      mergeLeadId: String(chat.lead._id),
      note: 'Combined from the Suprah CRM extension',
      actor: { userId: String(people.manager), name: 'Max Manager' },
    });
    expect(result).toEqual({ mainLeadId: String(keep._id), combinedLeadIds: [String(chat.lead._id)] });
    const closed: any = await Lead.findById(chat.lead._id).lean();
    expect(closed.statusHistory[closed.statusHistory.length - 1].reason).toBe(`Merged into lead ${keep._id} by Max Manager: Combined from the Suprah CRM extension`);
  });

  it('still never combines website chat cards automatically', async () => {
    const { previewDuplicateLeads } = await import('../src/services/leadDuplicateCombine.service');
    const before = await previewDuplicateLeads(ORG);
    const shared = phone();
    await makeLead({ phone: shared });
    await makeChat({ phone: shared });
    const after = await previewDuplicateLeads(ORG);
    expect(after.leads).toBe(before.leads);
  });
});
