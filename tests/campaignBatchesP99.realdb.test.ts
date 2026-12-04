process.env.SMS_CAMPAIGN_BATCH_PER_TICK = '300';
process.env.EMAIL_CAMPAIGN_BATCH_PER_TICK = '300';

const mockSendStaffSms = jest.fn();
const mockSendCampaignEmail = jest.fn();

jest.mock('../src/services/communication.service', () => ({ sendStaffAttributedSms: mockSendStaffSms }));
jest.mock('../src/services/email.service', () => {
  const actual = jest.requireActual('../src/services/email.service');
  return { ...actual, __esModule: true, default: { ...actual.default, sendCampaignEmail: mockSendCampaignEmail } };
});
jest.mock('../src/utils/sendingWindow', () => ({
  ...jest.requireActual('../src/utils/sendingWindow'),
  isWithinSendingHours: () => true,
}));
jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
  streamLogToAdmins: jest.fn(),
}));

import mongoose from 'mongoose';
import Lead from '../src/models/lead.model';
import Organization from '../src/models/Organization.model';
import SmsCampaign from '../src/models/SmsCampaign.model';
import SmsCampaignRecipient from '../src/models/SmsCampaignRecipient.model';
import EmailCampaign from '../src/models/EmailCampaign.model';
import EmailCampaignRecipient from '../src/models/EmailCampaignRecipient.model';
import { createCampaign as createSmsCampaign, cancelCampaign as cancelSmsCampaign, getAudienceCount as smsAudienceCount } from '../src/controllers/smsCampaign.controller';
import { createCampaign as createEmailCampaign, getAudienceCount as emailAudienceCount } from '../src/controllers/emailCampaign.controller';
import { runSmsCampaignSweep } from '../src/schedulers/smsCampaign.scheduler';
import { runEmailCampaignSweep } from '../src/schedulers/emailCampaign.scheduler';
import { nextSendingDayStart } from '../src/utils/sendingWindow';
import { LEFT_AUDIENCE_REASON } from '../src/constants/campaignBatches';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const admin = { _id: new mongoose.Types.ObjectId(), role: 'admin', fullName: 'Ada Admin' };
let phoneSerial = 0;

function call(fn: any, req: any): Promise<{ status: number; body: any; error?: any }> {
  return new Promise((resolve) => {
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json(body: any) { resolve({ status: this.statusCode, body }); return this; },
    };
    fn({ orgId: ORG, crmUser: admin, params: {}, query: {}, ...req }, res, (error: any) => resolve({ status: error?.statusCode || 500, body: null, error }));
  });
}

async function seedLeads(count: number, status: string, extra: (index: number) => Record<string, unknown> = () => ({})) {
  const start = Date.parse('2025-01-01T00:00:00.000Z') + phoneSerial * 60_000;
  const docs = Array.from({ length: count }, (_, index) => {
    phoneSerial += 1;
    return {
      organizationId: orgId,
      firstName: `Lead${phoneSerial}`,
      phone: `+1385${String(2000000 + phoneSerial)}`,
      source: 'Manual Entry',
      status,
      createdAt: new Date(start + index * 60_000),
      ...extra(index),
    };
  });
  await Lead.collection.insertMany(docs as any[]);
  return docs;
}

async function sweepSms(times = 12) {
  for (let i = 0; i < times; i += 1) await runSmsCampaignSweep();
}

async function sweepEmail(times = 6) {
  for (let i = 0; i < times; i += 1) await runEmailCampaignSweep();
}

async function passTheNight(model: any, id: unknown) {
  const moved = await model.updateOne({ _id: id, nextBatchAt: { $ne: null } }, { $set: { nextBatchAt: new Date(Date.now() - 1000) } });
  expect(moved.modifiedCount).toBe(1);
}

describe('Real-DB P99: campaigns over 500 go out 500 a day (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/test/i.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    await Organization.collection.insertOne({
      _id: orgId, name: 'Batch Dealer', slug: `p99-batch-${orgId}`, status: 'active', metadata: { physicalMailingAddress: '123 Main St, Orem, UT' },
    } as any);
  });

  beforeEach(async () => {
    mockSendStaffSms.mockReset();
    mockSendStaffSms.mockImplementation(async () => ({ message: { providerMessageId: `pm-${new mongoose.Types.ObjectId()}` } }));
    mockSendCampaignEmail.mockReset();
    mockSendCampaignEmail.mockResolvedValue(true);
    await Promise.all([
      Lead.collection.deleteMany({ organizationId: orgId }),
      SmsCampaign.collection.deleteMany({}),
      SmsCampaignRecipient.collection.deleteMany({}),
      EmailCampaign.collection.deleteMany({}),
      EmailCampaignRecipient.collection.deleteMany({}),
    ]);
  });

  it('texts 1,201 leads as 500, then 500, then 201, a day apart, oldest leads first, skipping a lead whose status changed', async () => {
    const leads = await seedLeads(1201, 'New');
    await seedLeads(30, 'Sold');

    const created = await call(createSmsCampaign, { body: { name: 'Still interested', message: 'Are you still interested in a vehicle? Reply STOP to opt out.', statuses: ['New'] } });
    expect(created.status).toBe(201);
    const campaignId = created.body.data.campaign._id;
    expect(created.body.data.campaign).toMatchObject({ totalRecipients: 1201, batchCount: 3, currentBatch: 1 });

    await sweepSms();
    expect(mockSendStaffSms).toHaveBeenCalledTimes(500);
    let campaign: any = await SmsCampaign.findById(campaignId).lean();
    expect(campaign).toMatchObject({ status: 'sending', currentBatch: 1, sentCount: 500 });
    expect(campaign.nextBatchAt.toISOString()).toBe(nextSendingDayStart(new Date()).toISOString());
    const firstPhones = new Set(mockSendStaffSms.mock.calls.map(([opts]) => opts.toPhone));
    expect(leads.slice(0, 500).every((lead) => firstPhones.has(lead.phone))).toBe(true);

    await sweepSms(3);
    expect(mockSendStaffSms).toHaveBeenCalledTimes(500);

    const movedLead = leads[700];
    await Lead.collection.updateOne({ phone: movedLead.phone, organizationId: orgId }, { $set: { status: 'Sold' } });
    await passTheNight(SmsCampaign, campaignId);
    await sweepSms();
    expect(mockSendStaffSms).toHaveBeenCalledTimes(999);
    campaign = await SmsCampaign.findById(campaignId).lean();
    expect(campaign).toMatchObject({ status: 'sending', currentBatch: 2, sentCount: 999, skippedCount: 1 });
    expect(campaign.nextBatchAt).toBeTruthy();
    const skipped: any = await SmsCampaignRecipient.findOne({ campaignId, phone: movedLead.phone }).lean();
    expect(skipped).toMatchObject({ status: 'skipped', failureReason: LEFT_AUDIENCE_REASON });

    await passTheNight(SmsCampaign, campaignId);
    await sweepSms();
    expect(mockSendStaffSms).toHaveBeenCalledTimes(1200);
    campaign = await SmsCampaign.findById(campaignId).lean();
    expect(campaign).toMatchObject({ status: 'completed', currentBatch: 3, sentCount: 1200, skippedCount: 1 });
    expect(await SmsCampaignRecipient.countDocuments({ campaignId, status: 'pending' })).toBe(0);
    const sentPhones = mockSendStaffSms.mock.calls.map(([opts]) => opts.toPhone);
    expect(new Set(sentPhones).size).toBe(1200);
  });

  it('stops the waiting batches when the campaign is cancelled', async () => {
    await seedLeads(600, 'New');
    const created = await call(createSmsCampaign, { body: { name: 'Cancel me', message: 'Hi! Reply STOP to opt out.', statuses: ['New'] } });
    const campaignId = created.body.data.campaign._id;

    await sweepSms();
    expect(mockSendStaffSms).toHaveBeenCalledTimes(500);

    const cancelled = await call(cancelSmsCampaign, { params: { id: campaignId } });
    expect(cancelled.status).toBe(200);
    expect(await SmsCampaignRecipient.countDocuments({ campaignId, status: 'skipped', failureReason: 'Campaign cancelled' })).toBe(100);

    await passTheNight(SmsCampaign, campaignId);
    await sweepSms(3);
    expect(mockSendStaffSms).toHaveBeenCalledTimes(500);
    expect((await SmsCampaign.findById(campaignId).lean() as any).status).toBe('cancelled');
  });

  it('does not let campaigns waiting for tomorrow hold up a newer campaign', async () => {
    const future = new Date(Date.now() + 12 * 60 * 60 * 1000);
    for (let i = 0; i < 5; i += 1) {
      const waitingId = new mongoose.Types.ObjectId();
      await SmsCampaign.collection.insertOne({
        _id: waitingId, organizationId: ORG, name: `Waiting ${i}`, message: 'Hi! Reply STOP to opt out.', audienceStatuses: [], status: 'sending',
        totalRecipients: 501, sentCount: 500, failedCount: 0, skippedCount: 0, batchCount: 2, currentBatch: 1, nextBatchAt: future,
        createdBy: admin._id, createdByName: 'Ada Admin', createdAt: new Date(Date.now() - (10 - i) * 60_000), updatedAt: new Date(),
      } as any);
      await SmsCampaignRecipient.collection.insertOne({
        campaignId: waitingId, organizationId: ORG, leadId: new mongoose.Types.ObjectId(), phone: `+1385300000${i}`, customerName: 'Wait', status: 'pending', batchNumber: 2,
      } as any);
    }
    await seedLeads(3, 'New');
    const created = await call(createSmsCampaign, { body: { name: 'Fresh', message: 'Hi! Reply STOP to opt out.', statuses: ['New'] } });

    await sweepSms(2);

    expect(mockSendStaffSms).toHaveBeenCalledTimes(3);
    expect((await SmsCampaign.findById(created.body.data.campaign._id).lean() as any).status).toBe('completed');
    expect(await SmsCampaignRecipient.countDocuments({ batchNumber: 2, status: 'pending' })).toBe(5);
  });

  it('emails 503 leads as 500 then 3 the next day, sending a repeated address only once and skipping a lead whose status changed', async () => {
    const leads = await seedLeads(503, 'Contacted', (index) => ({ email: `lead${index}@example.com` }));
    await seedLeads(1, 'Contacted', () => ({ email: 'LEAD0@Example.com' }));

    const created = await call(createEmailCampaign, {
      body: { name: 'Still interested', subject: 'Still looking?', greetingText: 'Hi {firstName}', bodyText: 'Are you still interested in a vehicle?', statuses: ['Contacted'] },
    });
    expect(created.status).toBe(201);
    const campaignId = created.body.data.campaign._id;
    expect(created.body.data.campaign).toMatchObject({ totalRecipients: 503, batchCount: 2 });

    await sweepEmail();
    expect(mockSendCampaignEmail).toHaveBeenCalledTimes(500);
    const waiting: any = await EmailCampaign.findById(campaignId).lean();
    expect(waiting).toMatchObject({ status: 'sending', currentBatch: 1, sentCount: 500 });
    expect(waiting.nextBatchAt.toISOString()).toBe(nextSendingDayStart(new Date()).toISOString());
    await sweepEmail(3);
    expect(mockSendCampaignEmail).toHaveBeenCalledTimes(500);

    await Lead.collection.updateOne({ phone: leads[501].phone, organizationId: orgId }, { $set: { status: 'Sold' } });
    await passTheNight(EmailCampaign, campaignId);
    await sweepEmail();
    expect(mockSendCampaignEmail).toHaveBeenCalledTimes(502);
    expect((await EmailCampaign.findById(campaignId).lean() as any)).toMatchObject({ status: 'completed', currentBatch: 2, sentCount: 502, skippedCount: 1 });
    expect(await EmailCampaignRecipient.findOne({ campaignId, email: 'lead501@example.com' }).lean()).toMatchObject({ status: 'skipped', failureReason: LEFT_AUDIENCE_REASON });
    const addresses = mockSendCampaignEmail.mock.calls.map(([opts]) => String(opts.to).toLowerCase());
    expect(addresses.filter((address) => address === 'lead0@example.com')).toHaveLength(1);
  });

  it('the audience count says how many leads are left once repeated phone numbers and emails are skipped', async () => {
    await seedLeads(4, 'Working', (index) => ({ email: `same${index % 2}@example.com` }));
    await seedLeads(2, 'Working', () => ({ phone: '+13852999001', email: 'Same0@Example.com' }));
    await seedLeads(1, 'Sold', () => ({ email: 'sold@example.com' }));

    const sms = await call(smsAudienceCount, { query: { statuses: 'Working' } });
    expect(sms.body.data).toMatchObject({ count: 6, recipients: 5, batches: 1, sendsPerMinute: 300 });
    const email = await call(emailAudienceCount, { query: { statuses: 'Working' } });
    expect(email.body.data).toMatchObject({ count: 6, recipients: 2, batches: 1, sendsPerMinute: 300 });

    const created = await call(createSmsCampaign, { body: { name: 'Check', message: 'Hi! Reply STOP to opt out.', statuses: ['Working'] } });
    expect(created.body.data.campaign.totalRecipients).toBe(5);
  });

  it('refuses an audience over 5,000 and saves nothing', async () => {
    await seedLeads(5001, 'New');
    const created = await call(createSmsCampaign, { body: { name: 'Too big', message: 'Hi! Reply STOP to opt out.', statuses: ['New'] } });
    expect(created.status).toBe(400);
    expect(created.error.message).toContain('5,001');
    expect(await SmsCampaign.countDocuments({})).toBe(0);
    expect(await SmsCampaignRecipient.countDocuments({})).toBe(0);
  });
});
