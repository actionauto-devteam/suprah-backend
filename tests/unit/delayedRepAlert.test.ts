const mockCreate = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockUpdateOne = jest.fn();
const mockLeadFindOne = jest.fn();
const mockSmsExists = jest.fn();
const mockChatExists = jest.fn();
const mockNotifyUsers = jest.fn();
const mockNotifyLeadPeople = jest.fn();

jest.mock('../../src/models/DelayedRepAlert.model', () => ({
  __esModule: true,
  default: {
    create: (...args: unknown[]) => mockCreate(...args),
    findOneAndUpdate: (...args: unknown[]) => mockFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mockUpdateOne(...args),
  },
}));

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { findOne: (...args: unknown[]) => mockLeadFindOne(...args) },
}));

jest.mock('../../src/models/communication.model', () => ({
  CommunicationMessage: { exists: (...args: unknown[]) => mockSmsExists(...args) },
}));

jest.mock('../../src/models/WebChatMessage.model', () => ({
  __esModule: true,
  default: { exists: (...args: unknown[]) => mockChatExists(...args) },
}));

jest.mock('../../src/utils/safeNotification', () => ({
  notifyUsers: (...args: unknown[]) => mockNotifyUsers(...args),
}));

jest.mock('../../src/services/leadNoticeRouting.service', () => ({
  notifyLeadPeople: (...args: unknown[]) => mockNotifyLeadPeople(...args),
}));

jest.mock('../../src/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('mongoose', () => ({
  __esModule: true,
  default: { connection: { readyState: 1 } },
}));

import {
  inboundRepAlertDelayMinutes,
  enqueueOrSendRepAlert,
  deliverDueRepAlert,
  humanRepRepliedSince,
} from '../../src/services/delayedRepAlert.service';

describe('delayed rep alerts for inbound customer texts', () => {
  const original = process.env.AI_INBOUND_REP_ALERT_DELAY_MINUTES;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.AI_INBOUND_REP_ALERT_DELAY_MINUTES = '5';
    mockCreate.mockResolvedValue({ _id: 'alert-1' });
    mockUpdateOne.mockResolvedValue({});
    mockNotifyUsers.mockResolvedValue({ successful: 1 });
    mockNotifyLeadPeople.mockResolvedValue('owner');
    mockNotifyLeadPeople.mockResolvedValue('owner');
    mockLeadFindOne.mockReturnValue({ select: () => ({ lean: async () => ({ followUp: {} }) }) });
    mockSmsExists.mockResolvedValue(null);
    mockChatExists.mockResolvedValue(null);
  });

  afterEach(() => {
    if (original === undefined) delete process.env.AI_INBOUND_REP_ALERT_DELAY_MINUTES;
    else process.env.AI_INBOUND_REP_ALERT_DELAY_MINUTES = original;
  });

  it('defaults the labeled delay to 5 minutes', () => {
    delete process.env.AI_INBOUND_REP_ALERT_DELAY_MINUTES;
    expect(inboundRepAlertDelayMinutes()).toBe(5);
    process.env.AI_INBOUND_REP_ALERT_DELAY_MINUTES = '5';
  });

  it('queues the alert instead of pinging the rep immediately', async () => {
    const result = await enqueueOrSendRepAlert({
      organizationId: 'org-1',
      leadId: 'lead-1',
      kind: 'ai_handoff',
      customerMessageAt: new Date('2026-12-24T01:00:00Z'),
      payload: {
        userIds: ['rep-1'],
        type: 'ai_agent_handoff_needed',
        title: 'Anna paused, needs a human reply',
        message: 'Anna paused, needs a human reply',
      },
    });
    expect(result).toBe('queued');
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'pending',
      dueAt: new Date('2026-12-24T01:05:00Z'),
    }));
    expect(mockNotifyUsers).not.toHaveBeenCalled();
  });

  it('sends the alert after the delay when no human rep has replied', async () => {
    const result = await deliverDueRepAlert({
      _id: 'alert-1',
      organizationId: 'org-1',
      leadId: 'lead-1',
      kind: 'lead_message',
      customerMessageAt: new Date('2026-12-24T01:00:00Z'),
      payload: {
        userIds: ['rep-1'],
        type: 'lead_message',
        title: 'New text',
        message: 'Are you open?',
      },
    });
    expect(result).toBe('sent');
    expect(mockNotifyUsers).toHaveBeenCalled();
  });

  it('skips the alert when a human rep already replied', async () => {
    mockSmsExists.mockResolvedValue({ _id: 'msg-1' });
    const result = await deliverDueRepAlert({
      _id: 'alert-1',
      organizationId: 'org-1',
      leadId: 'lead-1',
      kind: 'ai_handoff',
      customerMessageAt: new Date('2026-12-24T01:00:00Z'),
      payload: {
        userIds: ['rep-1'],
        type: 'ai_agent_handoff_needed',
        title: 'Anna paused, needs a human reply',
        message: 'Anna paused, needs a human reply',
      },
    });
    expect(result).toBe('skipped');
    expect(mockNotifyUsers).not.toHaveBeenCalled();
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: 'alert-1', status: 'pending' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'skipped' }) }),
    );
  });

  it('treats a later human SMS as a reply', async () => {
    mockSmsExists.mockResolvedValue({ _id: 'msg-2' });
    await expect(humanRepRepliedSince({
      organizationId: 'org-1',
      leadId: 'lead-1',
      since: new Date('2026-12-24T01:00:00Z'),
    })).resolves.toBe(true);
  });

  it('sends immediately if the delayed alert cannot be stored', async () => {
    mockCreate.mockRejectedValue(new Error('db down'));
    const result = await enqueueOrSendRepAlert({
      organizationId: 'org-1',
      leadId: 'lead-1',
      kind: 'lead_message',
      payload: {
        userIds: ['rep-1'],
        type: 'lead_message',
        title: 'New text',
        message: 'Hello',
      },
    });
    expect(result).toBe('sent');
    expect(mockNotifyUsers).toHaveBeenCalled();
  });
});
