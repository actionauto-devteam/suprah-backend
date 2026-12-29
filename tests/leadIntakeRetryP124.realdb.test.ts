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

import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import Lead from '../src/models/lead.model';
import LeadInquiry from '../src/models/LeadInquiry.model';
import LeadIntakeControl from '../src/models/LeadIntakeControl.model';
import LeadIntakeAudit from '../src/models/LeadIntakeAudit.model';
import { submitLeadInquiry, FAILED_INTAKE_RETRY_MS, LeadIntakeRequest } from '../src/services/leadIntake.service';
import { setLeadIntakeMode, clearLeadIntakeModeCache } from '../src/services/leadIntakeControl.service';
import { recordInquiryEvent, claimInquiryProcessing } from '../src/services/leadInquiry.service';
import { runLeadIntakeRecovery, NEW_INQUIRY_MIN_AGE_MS } from '../src/schedulers/leadIntakeRecovery.scheduler';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const staffId = new mongoose.Types.ObjectId();
let serial = 0;

function inquiry(receivedAt = new Date()): LeadIntakeRequest {
  serial += 1;
  return {
    organizationId: ORG,
    kind: 'provider_inquiry',
    receivedAt,
    channel: 'adf',
    source: 'Third-Party Lead',
    sourceProvider: 'AutoTrader',
    contact: { firstName: `Retry${serial}`, lastName: 'Lee', phone: `+1801556${String(1000 + serial).slice(-4)}`, email: `retry${serial}-${orgId}@example.com` },
    vehicle: { year: '2021', make: 'Toyota', model: 'Tacoma' },
    comments: 'Is it still available?',
    sourceIds: { providerInquiryKey: `autotrader:${new mongoose.Types.ObjectId()}` },
  };
}

const stateOf = async (id: unknown) => (await LeadInquiry.findById(id).lean()) as any;

describe('Phase 124: new leads that hit a snag are tried again sooner', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(dbName) || !/127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    await Promise.all([Lead.createIndexes(), LeadInquiry.init(), LeadIntakeControl.init(), LeadIntakeAudit.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Retry Dealer', slug: `retry-${orgId}`, status: 'active', metadata: {} } as any);
    await setLeadIntakeMode({ organizationId: ORG, mode: 'active', reason: 'test active', actor: { userId: String(new mongoose.Types.ObjectId()), name: 'Ada Admin' } });
  });

  beforeEach(() => clearLeadIntakeModeCache());

  afterAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (/_test$/.test(dbName) && /127\.0\.0\.1|localhost/.test(String(mongoose.connection.host))) {
      await mongoose.connection.db!.dropDatabase();
    }
  });

  it('1. a failed new lead is tried again after 30 seconds, and brand-new ones still wait 2 minutes for the live handler', () => {
    expect(FAILED_INTAKE_RETRY_MS).toBe(30_000);
    expect(NEW_INQUIRY_MIN_AGE_MS).toBe(2 * 60 * 1000);
    const scheduler = fs.readFileSync(path.join(__dirname, '../src/schedulers/leadIntakeRecovery.scheduler.ts'), 'utf8');
    expect(scheduler).toContain("'*/30 * * * * *'");
  });

  it('2. when a new lead cannot be saved, it is kept and set to try again 30 seconds later', async () => {
    const before = Date.now();
    const result = await submitLeadInquiry(inquiry());
    const after = Date.now();
    expect(result.status).toBe('held');
    const saved = await stateOf((result as any).inquiryId);
    expect(saved.processing.state).toBe('failed');
    expect(saved.processing.attempts).toBe(1);
    const next = new Date(saved.processing.nextAttemptAt).getTime();
    expect(next).toBeGreaterThanOrEqual(before + 30_000);
    expect(next).toBeLessThanOrEqual(after + 30_000);
  });

  it('3. the sweep leaves it alone until the 30 seconds are up, then makes the lead', async () => {
    const failed = await LeadInquiry.findOne({ organizationId: ORG, 'processing.state': 'failed' }).lean() as any;
    expect(await runLeadIntakeRecovery()).toMatchObject({ processed: 0 });
    expect((await stateOf(failed._id)).processing.state).toBe('failed');

    await User.collection.insertOne({ _id: staffId, name: 'Olivia Owner', email: `retry-owner-${orgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: orgId, isActive: true } as any);
    await LeadInquiry.updateOne({ _id: failed._id }, { $set: { 'processing.nextAttemptAt': new Date(Date.now() - 1000) } });
    expect(await runLeadIntakeRecovery()).toMatchObject({ processed: 1 });
    const done = await stateOf(failed._id);
    expect(done.processing.state).toBe('completed');
    expect(done.association).toMatchObject({ state: 'associated', outcome: 'created_lead' });
    expect(await Lead.countDocuments({ organizationId: orgId, sourceInquiryId: failed._id })).toBe(1);
  });

  it('4. a brand-new lead that is still waiting is not picked up by the sweep until it is 2 minutes old', async () => {
    const { event: fresh } = await recordInquiryEvent(inquiry(new Date()));
    const { event: old } = await recordInquiryEvent(inquiry(new Date(Date.now() - 3 * 60 * 1000)));
    expect(await runLeadIntakeRecovery()).toMatchObject({ processed: 1 });
    expect((await stateOf(fresh._id)).processing.state).toBe('pending');
    expect((await stateOf(old._id)).association.state).toBe('associated');
  });

  it('5. a lead another worker is handling right now is not touched', async () => {
    const { event } = await recordInquiryEvent(inquiry(new Date(Date.now() - 3 * 60 * 1000)));
    const claimed = await claimInquiryProcessing(event._id, 'live-worker');
    expect(claimed).toBeTruthy();
    await runLeadIntakeRecovery();
    const after = await stateOf(event._id);
    expect(after.processing).toMatchObject({ state: 'processing', leaseOwner: 'live-worker', attempts: 1 });
    expect(after.association.state).toBe('received');
  });
});
