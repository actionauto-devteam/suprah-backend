process.env.LEADS_DB_NAME = 'p126popups_leads_test';

const mockEmit = jest.fn();
const mockSendSms = jest.fn();
const mockPush = jest.fn();

jest.mock('openai', () => jest.fn().mockImplementation(() => ({ chat: { completions: { create: jest.fn() } } })));
jest.mock('../src/services/telnyx.service', () => {
  const actual = jest.requireActual('../src/services/telnyx.service');
  return {
    ...actual,
    COMPANY_NUMBER: '+18015550926',
    sendSms: (...args: unknown[]) => mockSendSms(...args),
    hangupCall: jest.fn().mockResolvedValue(undefined),
    answerCall: jest.fn().mockResolvedValue(undefined),
    transferToAgent: jest.fn().mockResolvedValue(undefined),
    speak: jest.fn().mockResolvedValue(undefined),
    speakIvr: jest.fn().mockResolvedValue(undefined),
    playMissedAndHangup: jest.fn().mockResolvedValue(undefined),
    verifyWebhookSignature: jest.fn(() => true),
  };
});
jest.mock('../src/utils/socketEmitter', () => {
  const rooms = (target: unknown): any => ({
    emit: (event: string, data: unknown) => {
      for (const room of ([] as unknown[]).concat(target)) {
        const org = /^org:([a-f0-9]{24})/.exec(String(room))?.[1];
        if (org) mockEmit(org, event, data);
      }
    },
    to: (more: unknown) => rooms(([] as unknown[]).concat(target, more)),
  });
  const io = { to: rooms, in: rooms, emit: jest.fn() };
  return {
    emitToOrg: (orgId: unknown, event: string, data: unknown) => mockEmit(String(orgId), event, data),
    emitToUser: jest.fn(),
    emitToCrmUser: jest.fn(),
    streamLogToAdmins: jest.fn(),
    getSocketIO: () => io,
  };
});
jest.mock('../src/services/unifiedPush.service', () => ({
  __esModule: true,
  default: { sendToUser: (...args: unknown[]) => mockPush(...args) },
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
import SmsOptOut from '../src/models/SmsOptOut.model';
import Customer from '../src/models/Customer.model';
import Notification from '../src/models/Notification.model';
import { Conversation, CommunicationMessage } from '../src/models/communication.model';
import { CUSTOMER_IDENTITY_INDEXES } from '../src/constants/customerIdentityIndexes';
import { leadsDatabaseName } from '../src/config/leadsDb';
import { handleInboundSms } from '../src/services/communication.service';
import { submitLeadInquiry, LeadIntakeRequest } from '../src/services/leadIntake.service';
import { setLeadIntakeMode, clearLeadIntakeModeCache } from '../src/services/leadIntakeControl.service';

const textOrgId = new mongoose.Types.ObjectId();
const reviewOrgId = new mongoose.Types.ObjectId();
const TEXT_ORG = String(textOrgId);
const REVIEW_ORG = String(reviewOrgId);
const COMPANY = '+18015550926';
const ids = {
  textOwner: new mongoose.Types.ObjectId(),
  textCrmAdmin: new mongoose.Types.ObjectId(),
  reviewOwner: new mongoose.Types.ObjectId(),
  reviewCrmAdmin: new mongoose.Types.ObjectId(),
  reviewCrmEmployee: new mongoose.Types.ObjectId(),
};
const saved = { acceptance: process.env.LOCAL_UI_ACCEPTANCE_MODE };
let serial = 0;
const nextPhone = () => `+1801555${String(7400 + (++serial)).slice(-4)}`;
const nextEmail = () => `p126popups${++serial}@example.com`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function text(from: string, body: string) {
  const message: any = await handleInboundSms({ from, to: COMPANY, text: body, id: `sms-${new mongoose.Types.ObjectId()}` }, TEXT_ORG);
  return CommunicationMessage.findById(message._id).lean() as Promise<any>;
}

const emitsFor = (event: string, leadId: unknown) =>
  mockEmit.mock.calls.filter(([org, name, data]: any[]) =>
    org === TEXT_ORG && name === event && String(data?._id ?? data?.leadId) === String(leadId));

const reviewRows = (userId: unknown) =>
  Notification.find({ organizationId: REVIEW_ORG, type: 'lead_inquiry_review', userId }).lean();

const pushesTo = (userId: unknown) =>
  mockPush.mock.calls.filter(([to, payload]: any[]) => String(to) === String(userId) && /needs? review/.test(payload?.title || ''));

function reviewInquiry(firstName: string, phone: string, email: string): LeadIntakeRequest {
  return {
    organizationId: REVIEW_ORG,
    kind: 'provider_inquiry',
    receivedAt: new Date(),
    channel: 'adf',
    source: 'Third-Party Lead',
    sourceProvider: 'AutoTrader',
    contact: { firstName, lastName: 'Lee', phone, email },
    vehicle: { year: '2021', make: 'Toyota', model: 'Tacoma' },
    comments: 'Is it still available?',
    sourceIds: { providerInquiryKey: `autotrader:${new mongoose.Types.ObjectId()}` },
  };
}

async function sendToReview(firstName: string) {
  const phone = nextPhone();
  const email = nextEmail();
  await Lead.collection.insertOne({
    organizationId: reviewOrgId, createdBy: ids.reviewOwner, firstName: 'Old', lastName: 'Record', phone, email,
    source: 'Manual Entry', channel: 'sms', status: 'Legacy Waiting', createdAt: new Date(), updatedAt: new Date(),
  } as any);
  const result: any = await submitLeadInquiry(reviewInquiry(firstName, phone, email));
  expect(result).toMatchObject({ status: 'review' });
  return result;
}

describe('Real-DB P126: fewer pop-ups for new leads and review notices (local MongoDB only)', () => {
  beforeAll(async () => {
    const dbName = mongoose.connection.db?.databaseName || '';
    if (!/_test$/.test(dbName) || mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${dbName}`);
    }
    if (leadsDatabaseName() !== 'p126popups_leads_test') {
      throw new Error(`Refusing to run with leads database "${leadsDatabaseName()}"`);
    }
    delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    await Promise.all([
      Lead.createIndexes(), LeadInquiry.init(), LeadIntakeControl.init(), LeadIntakeAudit.init(), IntakeClaim.init(),
      SmsOptOut.init(), Customer.init(), Notification.init(), Conversation.init(),
    ]);
    for (const index of CUSTOMER_IDENTITY_INDEXES) {
      await mongoose.connection.db!.collection(index.collection).createIndex(index.key, {
        name: index.name,
        ...(index.unique ? { unique: true } : {}),
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}),
      });
    }
    await Organization.collection.insertMany([
      { _id: textOrgId, name: 'Popup Text Motors', slug: `p126-text-${textOrgId}`, status: 'active', metadata: { aiAgentName: 'Anna', aiAgentModes: { sms: 'off', email: 'off', webchat: 'off' } } },
      { _id: reviewOrgId, name: 'Popup Review Motors', slug: `p126-review-${reviewOrgId}`, status: 'active', metadata: { aiAgentName: 'Anna', aiAgentModes: { sms: 'off', email: 'off', webchat: 'off' } } },
    ] as any[]);
    await User.collection.insertMany([
      { _id: ids.textOwner, name: 'Tara Owner', email: `p126-text-owner-${textOrgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: textOrgId, isActive: true },
      { _id: ids.reviewOwner, name: 'Rita Owner', email: `p126-review-owner-${reviewOrgId}@example.com`, password: 'x', role: 'admin', organizationRole: 'admin', organizationId: reviewOrgId, isActive: true },
    ] as any[]);
    await CrmUser.collection.insertMany([
      { _id: ids.textCrmAdmin, organizationId: textOrgId, fullName: 'Tess Admin', username: `p126-${ids.textCrmAdmin}`, email: `p126-text-admin-${textOrgId}@example.com`, role: 'admin', isActive: true, password: 'x' },
      { _id: ids.reviewCrmAdmin, organizationId: reviewOrgId, fullName: 'Reese Admin', username: `p126-${ids.reviewCrmAdmin}`, email: `p126-review-admin-${reviewOrgId}@example.com`, role: 'admin', isActive: true, password: 'x' },
      { _id: ids.reviewCrmEmployee, organizationId: reviewOrgId, fullName: 'Remy Employee', username: `p126-${ids.reviewCrmEmployee}`, email: `p126-review-emp-${reviewOrgId}@example.com`, role: 'employee', isActive: true, password: 'x' },
    ] as any[]);
    await setLeadIntakeMode({ organizationId: REVIEW_ORG, mode: 'active', reason: 'p126 test', actor: { userId: String(ids.reviewCrmAdmin), name: 'Reese Admin' } });
  });

  beforeEach(() => {
    clearLeadIntakeModeCache();
    mockEmit.mockClear();
    mockPush.mockReset();
    mockPush.mockResolvedValue({});
    mockSendSms.mockReset();
    mockSendSms.mockImplementation(async () => ({ id: `tx-${++serial}` }));
  });

  afterEach(async () => {
    await wait(300);
  });

  afterAll(async () => {
    if (saved.acceptance === undefined) delete process.env.LOCAL_UI_ACCEPTANCE_MODE;
    else process.env.LOCAL_UI_ACCEPTANCE_MODE = saved.acceptance;
    const dbName = mongoose.connection.db?.databaseName || '';
    if (/_test$/.test(dbName) && mongoose.connection.host === '127.0.0.1' && mongoose.connection.port === 27018) {
      await mongoose.connection.useDb('p126popups_leads_test').dropDatabase();
      await mongoose.connection.db!.dropDatabase();
    }
  });

  describe('texts from customers', () => {
    it('announces a lead as new only when the text really created it', async () => {
      const phone = nextPhone();
      const message: any = await text(phone, 'Hi, is the blue Tacoma still for sale?');
      const lead: any = await Lead.findOne({ organizationId: textOrgId, phone }).lean();
      expect(lead).toBeTruthy();
      expect(String(message.leadId)).toBe(String(lead._id));
      expect(emitsFor('lead:new', lead._id)).toHaveLength(1);
      expect(mockSendSms).not.toHaveBeenCalled();
    });

    it('does not announce an existing lead as new when it texts in again, and still refreshes the list', async () => {
      const phone = nextPhone();
      await text(phone, 'Hello, I saw the truck online.');
      const lead: any = await Lead.findOne({ organizationId: textOrgId, phone }).lean();
      expect(lead).toBeTruthy();
      await Lead.collection.updateOne({ _id: lead._id }, { $set: { 'customerLink.status': 'ambiguous' } });

      mockEmit.mockClear();
      const message: any = await text(phone, 'Can I come see it tomorrow morning?');

      expect(String(message.leadId)).toBe(String(lead._id));
      expect(await Lead.countDocuments({ organizationId: textOrgId, phone })).toBe(1);
      expect(emitsFor('lead:new', lead._id)).toHaveLength(0);
      expect(mockEmit).not.toHaveBeenCalledWith(TEXT_ORG, 'lead:new', expect.anything());
      expect(mockEmit).toHaveBeenCalledWith(TEXT_ORG, 'lead:update', { leadId: String(lead._id), orgId: TEXT_ORG });
      expect(mockSendSms).not.toHaveBeenCalled();
    });

    it('announces a lead once when two first texts from the same new number arrive together', async () => {
      const phone = nextPhone();
      await Promise.all([text(phone, 'Is the Tacoma available?'), text(phone, 'Also, do you take trade-ins?')]);
      const leads: any[] = await Lead.find({ organizationId: textOrgId, phone }).lean();
      expect(leads).toHaveLength(1);
      expect(emitsFor('lead:new', leads[0]._id)).toHaveLength(1);
      expect(mockEmit.mock.calls.filter(([org, name]: any[]) => org === TEXT_ORG && name === 'lead:new')).toHaveLength(1);
    });
  });

  describe('Needs review notices for admins', () => {
    it('reads normally for one inquiry and folds more inquiries into the same notice for each admin', async () => {
      await sendToReview('Ana');

      for (const admin of [ids.reviewOwner, ids.reviewCrmAdmin]) {
        const rows: any[] = await reviewRows(admin);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          title: 'Inquiry needs review',
          message: "Ana Lee's inquiry needs someone to decide which lead it belongs to.",
          occurrenceCount: 1,
          isRead: false,
        });
        expect(rows[0].metadata.route).toBe('/crm/leads?review=1');
      }
      expect(await reviewRows(ids.reviewCrmEmployee)).toHaveLength(0);
      await Notification.updateMany({ organizationId: REVIEW_ORG, type: 'lead_inquiry_review' }, { $set: { isRead: true } });

      const second = await sendToReview('Ben');

      for (const admin of [ids.reviewOwner, ids.reviewCrmAdmin]) {
        const rows: any[] = await reviewRows(admin);
        expect(rows).toHaveLength(1);
        expect(rows[0].occurrenceCount).toBe(2);
        expect(rows[0].isRead).toBe(false);
        expect(rows[0].title).toBe('2 inquiries need review');
        expect(rows[0].message).toBe('Latest: Ben Lee. Open Needs review to choose which lead each one belongs to.');
        expect(rows[0].metadata.inquiryId).toBe(second.inquiryId);
        expect(rows[0].metadata.route).toBe('/crm/leads?review=1');
      }

      const pushes = pushesTo(ids.reviewCrmAdmin);
      expect(pushes).toHaveLength(2);
      expect(new Set(pushes.map(([, payload]: any[]) => payload.tag))).toEqual(new Set([`lead-review:${REVIEW_ORG}:${ids.reviewCrmAdmin}`]));
    });

    it('starts a fresh notice once the last one is more than 20 minutes old', async () => {
      await Notification.updateMany(
        { organizationId: REVIEW_ORG, type: 'lead_inquiry_review' },
        { $set: { lastOccurredAt: new Date(Date.now() - 21 * 60_000) } },
      );
      await sendToReview('Cleo');

      for (const admin of [ids.reviewOwner, ids.reviewCrmAdmin]) {
        const rows: any[] = await reviewRows(admin);
        expect(rows).toHaveLength(2);
        const fresh = rows.find((row) => row.occurrenceCount === 1);
        expect(fresh.message).toBe("Cleo Lee's inquiry needs someone to decide which lead it belongs to.");
      }
    });
  });
});
