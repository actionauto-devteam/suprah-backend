const mockSendSms = jest.fn();
const mockAiEmail = jest.fn();
const mockProcessAlexTurn = jest.fn();
const mockStoreMedia = jest.fn();

jest.mock('../src/services/textMedia.service', () => ({
  ...jest.requireActual('../src/services/textMedia.service'),
  storeIncomingTextMedia: (...args: unknown[]) => mockStoreMedia(...args),
}));

jest.mock('../src/services/telnyx.service', () => ({
  COMPANY_NUMBER: '+18015550999',
  sendSms: mockSendSms,
  verifyWebhookSignature: jest.fn(() => true),
  playMissedAndHangup: jest.fn().mockResolvedValue(undefined),
  hangupCall: jest.fn().mockResolvedValue(undefined),
  speakIvr: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));
jest.mock('../src/services/aiEmailReply.service', () => ({ triggerAiEmailReplyForNewInquiry: mockAiEmail }));
jest.mock('../src/services/aiAgent.service', () => ({
  ...jest.requireActual('../src/services/aiAgent.service'),
  processAlexTurn: mockProcessAlexTurn,
}));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import LeadInquiry from '../src/models/LeadInquiry.model';
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import IntakeClaim from '../src/models/IntakeClaim.model';
import DealershipPhoneNumber from '../src/models/DealershipPhoneNumber.model';
import { CommunicationMessage, Conversation } from '../src/models/communication.model';
import { handleInboundSms } from '../src/services/communication.service';
import { setLeadIntakeMode, clearLeadIntakeModeCache } from '../src/services/leadIntakeControl.service';
import { resolveLeadReview } from '../src/services/leadIntakeReview.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ownerId = new mongoose.Types.ObjectId();
const adminId = new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;
const savedEnv: Record<string, string | undefined> = {};
const alexRuns: Promise<unknown>[] = [];
let serial = 0;
const nextPhone = () => `+1385201${String(1000 + (++serial)).slice(-4)}`;
const smsId = () => `sms-${new mongoose.Types.ObjectId()}`;

async function closedLead(phone: string, status: string, closedAgoMs: number, extra: Record<string, unknown> = {}) {
  return Lead.create({
    organizationId: orgId,
    createdBy: ownerId,
    firstName: 'Pat',
    lastName: 'Lee',
    phone,
    source: 'Manual Entry',
    channel: 'sms',
    status,
    isRead: true,
    statusHistory: [{ from: 'New', to: status, changedAt: new Date(Date.now() - closedAgoMs) }],
    ...extra,
  });
}

async function text(phone: string, body: string, extra: Record<string, unknown> = {}) {
  const message: any = await handleInboundSms({ from: phone, to: '+18015550999', text: body, id: smsId(), ...extra }, ORG);
  const inquiry = await waitFor(
    () => LeadInquiry.findOne({ 'sourceIds.communicationMessageId': message._id }).lean(),
    (doc: any) => Boolean(doc) && !['received', 'processing'].includes(doc.association?.state),
  );
  await Promise.allSettled(alexRuns.splice(0));
  return { message: await CommunicationMessage.findById(message._id).lean() as any, inquiry: inquiry as any };
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  let value = await read();
  while (!done(value) && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

const leadsFor = (phone: string) => Lead.countDocuments({ organizationId: orgId, phone });
const alexCalls = () => mockProcessAlexTurn.mock.calls.length;

describe('Real-DB P99: texts that come in after a lead is closed (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    for (const key of ['COMM_ORG_ID', 'AI_AGENT_ENABLED', 'LOCAL_UI_ACCEPTANCE_MODE', 'LOCAL_ATTENTION_MOCK_CLASSIFIER']) savedEnv[key] = process.env[key];
    process.env.COMM_ORG_ID = ORG;
    process.env.AI_AGENT_ENABLED = 'true';
    process.env.LOCAL_UI_ACCEPTANCE_MODE = 'true';
    process.env.LOCAL_ATTENTION_MOCK_CLASSIFIER = 'true';
    await Promise.all([Lead.createIndexes(), LeadInquiry.init(), LeadIntakeControl.init(), LeadIntakeAudit.init(), IntakeClaim.init(), DealershipPhoneNumber.init()]);
    await Organization.collection.insertOne({
      _id: orgId, name: 'Closed Lead Dealer', slug: `p99-${orgId}`, status: 'active',
      metadata: { aiAgentName: 'Anna', aiAgentEnabled: true, aiAgentModes: { sms: 'live', webchat: 'live', email: 'off' } },
    } as any);
    await User.collection.insertOne({ _id: ownerId, name: 'Olivia Owner', email: `p99-owner-${orgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: orgId, isActive: true } as any);
    await CrmUser.collection.insertOne({ _id: adminId, organizationId: orgId, fullName: 'Ada Admin', username: `p99-${adminId}`, email: `p99-admin-${orgId}@example.com`, role: 'admin', isActive: true, password: 'x' } as any);
    await setLeadIntakeMode({ organizationId: ORG, mode: 'active', reason: 'p99 test', actor: { userId: String(adminId), name: 'Ada Admin' } });
    clearLeadIntakeModeCache();
  });

  beforeEach(() => {
    clearLeadIntakeModeCache();
    mockSendSms.mockReset();
    mockSendSms.mockResolvedValue({ id: `out-${new mongoose.Types.ObjectId()}` });
    mockAiEmail.mockReset();
    mockAiEmail.mockResolvedValue(undefined);
    mockStoreMedia.mockReset();
    mockStoreMedia.mockResolvedValue([]);
    mockProcessAlexTurn.mockReset();
    mockProcessAlexTurn.mockImplementation((ctx: any) => {
      const run = ctx.send('Happy to help with that!');
      alexRuns.push(run.catch(() => undefined));
      return run;
    });
  });

  afterEach(async () => {
    await Promise.allSettled(alexRuns.splice(0));
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('keeps a thank-you text on a lead closed 2 days ago: no new lead, no review, no AI reply, status unchanged', async () => {
    const phone = nextPhone();
    const closed = await closedLead(phone, 'Bought Elsewhere', 2 * DAY);

    const { message, inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'resolved', outcome: 'dismissed', reason: 'courtesy_reply_after_close' });
    expect(String(message.leadId)).toBe(String(closed._id));
    expect(await leadsFor(phone)).toBe(1);
    const after: any = await Lead.findById(closed._id).lean();
    expect(after.status).toBe('Bought Elsewhere');
    expect(after.isRead).toBe(true);
    expect(alexCalls()).toBe(0);
    expect(mockSendSms).not.toHaveBeenCalled();
    const conversation: any = await Conversation.findById(message.conversationId).lean();
    expect(conversation.aiAttentionPendingIds || []).not.toContain(String(message._id));
  });

  it('treats a thumbs-up reaction to the dealership message the same way', async () => {
    const phone = nextPhone();
    const closed = await closedLead(phone, 'Sold', 1 * DAY);

    const { message, inquiry } = await text(phone, 'Liked “Thanks again for choosing us!”');

    expect(inquiry.association.reason).toBe('courtesy_reply_after_close');
    expect(String(message.leadId)).toBe(String(closed._id));
    expect(await leadsFor(phone)).toBe(1);
  });

  it('sends any other text within 7 days to Needs review instead of making a duplicate lead', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Bought Elsewhere', 3 * DAY);

    const { message, inquiry } = await text(phone, 'Thanks, actually do you still have the white truck?');

    expect(inquiry.association).toMatchObject({ state: 'pending_review', reason: 'sms_after_lead_closed' });
    expect(message.leadId ?? null).toBeNull();
    expect(await leadsFor(phone)).toBe(1);
    expect(alexCalls()).toBe(0);
    expect(mockSendSms).not.toHaveBeenCalled();
  });

  it('opens a fresh lead for a text 8 days after the close, as before', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Bought Elsewhere', 8 * DAY);

    const { inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'associated', reason: 'previous_lead_finished' });
    expect(await leadsFor(phone)).toBe(2);
  });

  it('saves the text on the most recently closed lead when the customer had two', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Bought Elsewhere', 5 * DAY);
    const newer = await closedLead(phone, 'Sold', 1 * DAY);

    const { message } = await text(phone, 'ok 👍');

    expect(String(message.leadId)).toBe(String(newer._id));
    expect(await leadsFor(phone)).toBe(2);
  });

  it('leaves the old behavior for a lead closed as Not a Lead', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Not a Lead', 1 * DAY);

    const { inquiry } = await text(phone, 'Thank you!');

    expect(['courtesy_reply_after_close', 'sms_after_lead_closed']).not.toContain(inquiry.association.reason);
  });

  it('leaves the old behavior when the close time is only a guess from the last edit', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Bought Elsewhere', 1 * DAY, { statusHistory: [] });

    const { inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'associated', reason: 'previous_lead_finished' });
    expect(await leadsFor(phone)).toBe(2);
  });

  it('never saves the text on a closed lead that was combined into another lead', async () => {
    const phone = nextPhone();
    const kept = await closedLead(phone, 'Sold', 4 * DAY);
    const combined = await closedLead(phone, 'Sold', 1 * DAY);
    await Lead.collection.updateOne({ _id: combined._id }, { $set: { combinedInto: { leadId: kept._id, at: new Date() } } });

    const { message } = await text(phone, 'Thank you!');

    expect(String(message.leadId ?? '')).not.toBe(String(combined._id));
  });

  it('leaves texts from one of the dealership numbers alone', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Sold', 1 * DAY);
    await DealershipPhoneNumber.collection.insertOne({
      organizationId: orgId, number: phone, label: 'Front desk', kind: 'department', createdBy: adminId, updatedBy: adminId, createdAt: new Date(), updatedAt: new Date(),
    } as any);

    const { inquiry } = await text(phone, 'Thank you!');

    expect(['courtesy_reply_after_close', 'sms_after_lead_closed']).not.toContain(inquiry.association.reason);
  });

  it('sends a thank-you that comes with a photo to Needs review', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Bought Elsewhere', 2 * DAY);
    mockStoreMedia.mockResolvedValueOnce([{ key: `text-media/${ORG}/photo-1.jpg`, name: 'photo-1.jpg', contentType: 'image/jpeg', size: 1200, kind: 'image' }]);

    const { message, inquiry } = await text(phone, 'Thank you!', { media: [{ url: 'https://example.com/photo-1.jpg', content_type: 'image/jpeg' }] });

    expect(message.media).toHaveLength(1);
    expect(inquiry.association).toMatchObject({ state: 'pending_review', reason: 'sms_after_lead_closed' });
    expect(await leadsFor(phone)).toBe(1);
  });

  it('keeps "thank you" plus the first name of someone on the team on the closed lead', async () => {
    const phone = nextPhone();
    const closed = await closedLead(phone, 'Sold', 1 * DAY);

    const { message, inquiry } = await text(phone, 'Thank you Ada!');

    expect(inquiry.association).toMatchObject({ state: 'resolved', outcome: 'dismissed', reason: 'courtesy_reply_after_close' });
    expect(String(message.leadId)).toBe(String(closed._id));
  });

  it('sends "thanks" plus any other word to Needs review', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Sold', 1 * DAY);

    const { inquiry } = await text(phone, 'Thanks, tomorrow');

    expect(inquiry.association).toMatchObject({ state: 'pending_review', reason: 'sms_after_lead_closed' });
  });

  it('lets staff add a text from Needs review to the closed lead it came after, and the lead stays closed', async () => {
    const phone = nextPhone();
    const closed = await closedLead(phone, 'Bought Elsewhere', 3 * DAY);
    const { message, inquiry } = await text(phone, 'Can you send me the paperwork?');
    expect(inquiry.review.candidateLeadIds.map(String)).toContain(String(closed._id));

    const result = await resolveLeadReview({ organizationId: ORG, inquiryId: String(inquiry._id), resolution: 'associate', leadId: String(closed._id), actor: { userId: String(adminId), name: 'Ada Admin' } });

    expect(result.leadId).toBe(String(closed._id));
    const saved: any = await waitFor(() => CommunicationMessage.findById(message._id).lean(), (doc: any) => Boolean(doc?.leadId));
    expect(String(saved.leadId)).toBe(String(closed._id));
    const after: any = await Lead.findById(closed._id).lean();
    expect(after.status).toBe('Bought Elsewhere');
    const resolved: any = await LeadInquiry.findById(inquiry._id).lean();
    expect(resolved.association).toMatchObject({ state: 'associated', outcome: 'appended', reason: 'staff_review' });
    expect(String(resolved.association.leadId)).toBe(String(closed._id));
    expect(resolved.review.state).toBe('resolved');
    expect(await leadsFor(phone)).toBe(1);
    expect(alexCalls()).toBe(0);
    expect(mockSendSms).not.toHaveBeenCalled();
    const chat: any = await Conversation.findById(message.conversationId).lean();
    expect(String(chat.leadId)).toBe(String(closed._id));
    expect(resolved.sideEffects.conversationRecord.state).toBe('done');
  });

  it('leaves the chat with a newer open lead when staff add the text to the closed lead', async () => {
    const phone = nextPhone();
    const closed = await closedLead(phone, 'Sold', 3 * DAY);
    const { message, inquiry } = await text(phone, 'Can you send me the paperwork?');
    const open = await Lead.create({
      organizationId: orgId,
      createdBy: ownerId,
      firstName: 'Pat',
      lastName: 'Lee',
      phone,
      source: 'Manual Entry',
      channel: 'phone',
      status: 'New',
    });
    await Conversation.updateOne({ _id: message.conversationId }, { $set: { leadId: open._id } });

    await resolveLeadReview({ organizationId: ORG, inquiryId: String(inquiry._id), resolution: 'associate', leadId: String(closed._id), actor: { userId: String(adminId), name: 'Ada Admin' } });

    const chat: any = await Conversation.findById(message.conversationId).lean();
    expect(String(chat.leadId)).toBe(String(open._id));
    const saved: any = await CommunicationMessage.findById(message._id).lean();
    expect(String(saved.leadId)).toBe(String(closed._id));
    const after: any = await Lead.findById(closed._id).lean();
    expect(after.status).toBe('Sold');
  });

  it('counts the 7 days from the last close when the lead went from one closed status to another', async () => {
    const phone = nextPhone();
    const lead = await closedLead(phone, 'Sold', 14 * DAY, {
      statusHistory: [
        { from: 'New', to: 'No Longer Interested', changedAt: new Date(Date.now() - 14 * DAY) },
        { from: 'No Longer Interested', to: 'Sold', changedAt: new Date(Date.now() - 1 * DAY) },
      ],
    });

    const { message, inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'resolved', outcome: 'dismissed', reason: 'courtesy_reply_after_close' });
    expect(String(message.leadId)).toBe(String(lead._id));
    expect(await leadsFor(phone)).toBe(1);
  });

  it('keeps a text on the closed lead when the lead moved to another closed status after the text came in', async () => {
    const phone = nextPhone();
    const lead = await closedLead(phone, 'Bought Elsewhere', 2 * DAY, {
      statusHistory: [
        { from: 'New', to: 'No Longer Interested', changedAt: new Date(Date.now() - 2 * DAY) },
        { from: 'No Longer Interested', to: 'Bought Elsewhere', changedAt: new Date(Date.now() + 60 * 60 * 1000) },
      ],
    });

    const { message, inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'resolved', outcome: 'dismissed', reason: 'courtesy_reply_after_close' });
    expect(String(message.leadId)).toBe(String(lead._id));
    expect(await leadsFor(phone)).toBe(1);
  });

  it('does not restart the 7 days when a combine on a lead closed long ago is undone', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Sold', 60 * DAY, {
      statusHistory: [
        { from: 'New', to: 'Sold', changedAt: new Date(Date.now() - 60 * DAY) },
        { from: 'Sold', to: 'Closed', changedAt: new Date(Date.now() - 5 * DAY), reason: `Combined into lead ${new mongoose.Types.ObjectId()}` },
        { from: 'Closed', to: 'Sold', changedAt: new Date(Date.now() - 1 * DAY), reason: 'Combine undone' },
      ],
    });

    const { inquiry } = await text(phone, 'Do you have any trucks under 20k?');

    expect(inquiry.association).toMatchObject({ state: 'associated', reason: 'previous_lead_finished' });
    expect(await leadsFor(phone)).toBe(2);
  });

  it('counts from the real recent close when a combine of the lead was undone afterwards', async () => {
    const phone = nextPhone();
    const lead = await closedLead(phone, 'Sold', 30 * DAY, {
      statusHistory: [
        { from: 'New', to: 'Missed Opportunity', changedAt: new Date(Date.now() - 30 * DAY) },
        { from: 'Missed Opportunity', to: 'Sold', changedAt: new Date(Date.now() - 3 * DAY) },
        { from: 'Sold', to: 'Closed', changedAt: new Date(Date.now() - 2 * DAY), reason: `Merged into lead ${new mongoose.Types.ObjectId()} by Beth` },
        { from: 'Closed', to: 'Sold', changedAt: new Date(Date.now() - 1 * DAY), reason: 'Combine undone' },
      ],
    });

    const { message, inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'resolved', outcome: 'dismissed', reason: 'courtesy_reply_after_close' });
    expect(String(message.leadId)).toBe(String(lead._id));
    expect(await leadsFor(phone)).toBe(1);
  });

  it('still sees a close before the text when the lead changed again after the text came in', async () => {
    const phone = nextPhone();
    const lead = await closedLead(phone, 'Closed', 30 * DAY, {
      statusHistory: [
        { from: 'New', to: 'Missed Opportunity', changedAt: new Date(Date.now() - 30 * DAY) },
        { from: 'Missed Opportunity', to: 'Sold', changedAt: new Date(Date.now() - 3 * DAY) },
        { from: 'Sold', to: 'Closed', changedAt: new Date(Date.now() + 60 * 60 * 1000) },
      ],
    });

    const { message, inquiry } = await text(phone, 'Thank you!');

    expect(inquiry.association).toMatchObject({ state: 'resolved', outcome: 'dismissed', reason: 'courtesy_reply_after_close' });
    expect(String(message.leadId)).toBe(String(lead._id));
    expect(await leadsFor(phone)).toBe(1);
  });

  it('sends "No thank you" to Needs review instead of filing it quietly', async () => {
    const phone = nextPhone();
    const closed = await closedLead(phone, 'Bought Elsewhere', 2 * DAY);
    const { inquiry } = await text(phone, 'No thank you');
    expect(inquiry.association).toMatchObject({ state: 'pending_review', reason: 'sms_after_lead_closed' });
    expect(inquiry.review.candidateLeadIds.map(String)).toContain(String(closed._id));
    expect(await leadsFor(phone)).toBe(1);
  });

  it('still refuses a closed lead that was not one of the matches', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Bought Elsewhere', 3 * DAY);
    const stranger = await closedLead(nextPhone(), 'Sold', 2 * DAY);
    const { inquiry } = await text(phone, 'Can you send me the paperwork?');

    await expect(resolveLeadReview({ organizationId: ORG, inquiryId: String(inquiry._id), resolution: 'associate', leadId: String(stranger._id), actor: { userId: String(adminId), name: 'Ada Admin' } }))
      .rejects.toMatchObject({ statusCode: 409 });
    const still: any = await LeadInquiry.findById(inquiry._id).lean();
    expect(still.review.state).toBe('pending');
  });

  it('keeps the open-lead rule for other review reasons, even when the closed lead is listed', async () => {
    const closed = await closedLead(nextPhone(), 'Sold', 1 * DAY);
    const inquiryId = new mongoose.Types.ObjectId();
    await LeadInquiry.collection.insertOne({
      _id: inquiryId,
      organizationId: orgId,
      kind: 'provider_inquiry',
      version: 0,
      association: { state: 'pending_review', reason: 'email_after_lead_closed', candidateLeadIds: [closed._id] },
      review: { state: 'pending', kind: 'unassigned', reason: 'email_after_lead_closed', candidateLeadIds: [closed._id] },
      createdAt: new Date(),
    } as any);

    await expect(resolveLeadReview({ organizationId: ORG, inquiryId: String(inquiryId), resolution: 'associate', leadId: String(closed._id), actor: { userId: String(adminId), name: 'Ada Admin' } }))
      .rejects.toMatchObject({ statusCode: 409 });
    await LeadInquiry.collection.deleteOne({ _id: inquiryId });
  });

  it('still handles YES as a keyword reply, not as a new lead or a review', async () => {
    const phone = nextPhone();
    await closedLead(phone, 'Sold', 1 * DAY);

    const { inquiry } = await text(phone, 'YES');

    expect(inquiry.association).toMatchObject({ state: 'resolved', reason: 'sms_keyword' });
    expect(await leadsFor(phone)).toBe(1);
  });
});
