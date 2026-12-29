const mockOrgLeadConfigFindOne = jest.fn();
const mockOrgLeadConfigUpdateOne = jest.fn();
const mockLeadFindOne = jest.fn();
const mockLeadFindById = jest.fn();
const mockGmailList = jest.fn();
const mockGmailGet = jest.fn();
const mockGmailBatchModify = jest.fn();
const mockIntakeMode = jest.fn();
const mockProcessThroughIntake = jest.fn();
const mockLoggerInfo = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    gmail: jest.fn().mockReturnValue({
      users: {
        messages: {
          list: (...args: any[]) => mockGmailList(...args),
          get: (...args: any[]) => mockGmailGet(...args),
          batchModify: (...args: any[]) => mockGmailBatchModify(...args),
        },
      },
    }),
    auth: {
      OAuth2: jest.fn().mockImplementation(() => ({ setCredentials: jest.fn(), once: jest.fn() })),
    },
  },
}));
jest.mock('../../src/models/OrgLeadConfig.model', () => ({
  __esModule: true,
  default: { findOne: mockOrgLeadConfigFindOne, updateOne: mockOrgLeadConfigUpdateOne },
}));
jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOne: mockLeadFindOne, findById: mockLeadFindById, findOneAndUpdate: jest.fn() },
}));
jest.mock('../../src/utils/orgSystemUser', () => ({ resolveOrgSystemUserId: jest.fn().mockResolvedValue('staff-1') }));
jest.mock('../../src/utils/crypto', () => ({
  __esModule: true,
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ''),
}));
jest.mock('../../src/utils/socketEmitter', () => ({ __esModule: true, getSocketIO: jest.fn().mockReturnValue(null) }));
jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: (...args: any[]) => mockLoggerInfo(...args), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/services/leadIntakeControl.service', () => ({ getLeadIntakeMode: (...args: any[]) => mockIntakeMode(...args) }));
jest.mock('../../src/services/gmailLeadIntake', () => ({ processGmailMessageThroughIntake: (...args: any[]) => mockProcessThroughIntake(...args) }));
jest.mock('../../src/services/communication.service', () => ({ triggerAiReplyForNewInquiry: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/aiEmailReply.service', () => ({ triggerAiEmailReplyForNewInquiry: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/leadLocation.service', () => ({ resolveVehicleContextForLead: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/utils/safeNotification', () => ({ notifyOrgAdmins: jest.fn().mockResolvedValue(undefined) }));

import orgGmailService, { forgetCheckedMessages } from '../../src/services/orgGmail.service';

const LEAD_SOURCE = 'leads@dealerscloud.com';
const START = Date.parse('2026-12-16T16:00:00Z');
const textPayload = (body: string) => ({ headers: [], parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(body).toString('base64') } }] });
const lookup = (value: unknown) => ({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(value) }) });
const isReplySweep = (args: any) => String(args?.q || '').includes(`-from:${LEAD_SOURCE}`);

describe('Phase 124: new leads are handled before the reply sweep', () => {
  const internalDates: Record<string, number> = {
    'reply-old': START - 20 * 60_000,
    'adf-new': START - 2 * 60_000,
    'reply-newer': START - 60_000,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    forgetCheckedMessages();
    jest.spyOn(Date, 'now').mockImplementation(() => START);
    mockIntakeMode.mockResolvedValue('active');
    mockOrgLeadConfigFindOne.mockResolvedValue({ gmailConnected: true, accessToken: 'enc:at', refreshToken: 'enc:rt', expiryDate: START + 3600000, leadSourceEmail: LEAD_SOURCE });
    mockOrgLeadConfigUpdateOne.mockResolvedValue({});
    mockGmailBatchModify.mockResolvedValue({});
    mockLeadFindOne.mockReturnValue(lookup(null));
    mockLeadFindById.mockReturnValue(lookup({ createdAt: new Date(START + 5_000) }));
    mockGmailList.mockImplementation(async (args: any) => (
      isReplySweep(args)
        ? { data: { messages: [{ id: 'reply-old' }, { id: 'reply-newer' }] } }
        : { data: { messages: [{ id: 'adf-new' }] } }
    ));
    mockGmailGet.mockImplementation(async ({ id }: { id: string }) => ({
      data: { id, threadId: `t-${id}`, internalDate: String(internalDates[id]), payload: textPayload(`body ${id}`) },
    }));
    mockProcessThroughIntake.mockImplementation(async ({ message }: { message: { id: string } }) => (
      message.id === 'adf-new'
        ? { status: 'associated', created: true, leadId: 'lead-new', inquiryId: 'inq-1', reason: 'new_customer' }
        : { status: 'associated', created: false, leadId: 'lead-old', inquiryId: `inq-${message.id}`, reason: 'reply' }
    ));
  });

  afterEach(() => jest.restoreAllMocks());

  it('1. the lead-source email is read and turned into a lead before the reply sweep is even listed, even when a reply is older', async () => {
    const result = await orgGmailService.syncLeadsForOrg('org-1');
    expect(result).toEqual({ total: 3, synced: 1 });
    const processed = mockProcessThroughIntake.mock.calls.map(([input]) => input.message.id);
    expect(processed).toEqual(['adf-new', 'reply-old', 'reply-newer']);
    const replyListCall = mockGmailList.mock.calls.findIndex(([args]) => isReplySweep(args));
    expect(replyListCall).toBeGreaterThan(-1);
    const replyListOrder = mockGmailList.mock.invocationCallOrder[replyListCall];
    expect(mockProcessThroughIntake.mock.invocationCallOrder[0]).toBeLessThan(replyListOrder);
    expect(mockGmailBatchModify.mock.invocationCallOrder[0]).toBeLessThan(replyListOrder);
    expect(mockGmailBatchModify.mock.calls[0][0].requestBody.ids).toEqual(['adf-new']);
  });

  it('2. only the lead-source email may start a new inquiry; replies may not', async () => {
    await orgGmailService.syncLeadsForOrg('org-1');
    const allowed = Object.fromEntries(mockProcessThroughIntake.mock.calls.map(([input]) => [input.message.id, input.allowNewInquiry]));
    expect(allowed).toEqual({ 'adf-new': true, 'reply-old': false, 'reply-newer': false });
  });

  it('3. an email that shows up in both lists is handled once', async () => {
    mockGmailList.mockImplementation(async (args: any) => (
      isReplySweep(args)
        ? { data: { messages: [{ id: 'adf-new' }, { id: 'reply-old' }] } }
        : { data: { messages: [{ id: 'adf-new' }] } }
    ));
    await orgGmailService.syncLeadsForOrg('org-1');
    const processed = mockProcessThroughIntake.mock.calls.map(([input]) => input.message.id);
    expect(processed).toEqual(['adf-new', 'reply-old']);
  });

  it('4. the log shows how long the new lead took and how long the mailbox check took, with ids and numbers only', async () => {
    await orgGmailService.syncLeadsForOrg('org-1');
    const delay = mockLoggerInfo.mock.calls.find(([, msg]) => msg === '[OrgSync] New lead delay');
    expect(delay?.[0]).toEqual({ orgId: 'org-1', leadId: 'lead-new', gmailMessageId: 'adf-new', delayMs: 2 * 60_000 + 5_000 });
    const check = mockLoggerInfo.mock.calls.find(([, msg]) => msg === '[OrgSync] Mailbox check finished');
    expect(check?.[0]).toEqual({ orgId: 'org-1', durationMs: 0, checked: 3, created: 1, failed: false });
    const logged = JSON.stringify(mockLoggerInfo.mock.calls);
    expect(logged).not.toContain('@');
    expect(logged).not.toContain('body ');
  });

  it('5. a log problem never stops the lead from being saved and marked read', async () => {
    mockLeadFindById.mockImplementation(() => { throw new Error('database busy'); });
    const result = await orgGmailService.syncLeadsForOrg('org-1');
    expect(result.synced).toBe(1);
    expect(mockGmailBatchModify.mock.calls.map(([args]) => args.requestBody.ids[0])).toEqual(['adf-new', 'reply-old', 'reply-newer']);
  });
});
