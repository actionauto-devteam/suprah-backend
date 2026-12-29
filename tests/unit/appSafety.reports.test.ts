jest.mock('../../src/models/ContentReport.model', () => ({
  __esModule: true,
  REPORT_SURFACES: ['supraspace', 'dispatch_chat', 'dispatch_channel', 'shipment_chat', 'support_chat', 'webchat', 'shop_assistant', 'supra_leo'],
  REPORT_REASONS: ['spam', 'harassment', 'hate', 'sexual', 'violence', 'self_harm', 'scam', 'ai_inaccurate', 'ai_harmful', 'other'],
  REPORT_STATUSES: ['open', 'resolved', 'dismissed'],
  default: { create: jest.fn() },
}));
jest.mock('../../src/models/ShopAssistantChat.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/models/SupraLeoChat.model', () => ({ __esModule: true, default: { findOne: jest.fn() } }));
jest.mock('../../src/models/SupraSpaceConversation.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/SupraSpaceMessage.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/DispatchChatMessage.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/DispatchChatThread.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/ShipmentChatMessage.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/models/ShipmentChatThread.model', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/services/contentReportNotify.service', () => ({
  notifyReportCreated: jest.fn().mockRejectedValue(new Error('notify failed')),
}));

import ContentReport from '../../src/models/ContentReport.model';
import ShopAssistantChat from '../../src/models/ShopAssistantChat.model';
import SupraLeoChat from '../../src/models/SupraLeoChat.model';
import DispatchChatMessage from '../../src/models/DispatchChatMessage.model';
import ShipmentChatMessage from '../../src/models/ShipmentChatMessage.model';
import ShipmentChatThread from '../../src/models/ShipmentChatThread.model';
import SupraSpaceMessage from '../../src/models/SupraSpaceMessage.model';
import SupraSpaceConversation from '../../src/models/SupraSpaceConversation.model';
import { createAuthenticatedReport } from '../../src/services/contentReport.service';

const lean = (value: unknown) => ({ lean: jest.fn().mockResolvedValue(value) });

const staff = {
  organizationId: 'org-a',
  actorKind: 'user' as const,
  actorId: 'staff-1',
  userId: 'staff-1',
  crmUserId: 'crm-1',
  role: 'staff' as const,
  isAdmin: false,
};

describe('app safety report lookup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (ContentReport.create as jest.Mock).mockImplementation(async (doc) => ({
      toObject: () => ({ _id: 'report-1', ...doc, status: 'open' }),
    }));
  });

  it('accepts a client-supplied unsaved SupraLeo AI reply', async () => {
    const report = await createAuthenticatedReport(staff, {
      surface: 'supra_leo',
      messageId: 'client-abc',
      targetKind: 'ai_reply',
      reason: 'ai_harmful',
      content: 'bad reply',
    });
    expect(report.messageSnapshot.clientSupplied).toBe(true);
    expect(report.messageSnapshot.body).toBe('bad reply');
    expect(SupraLeoChat.findOne).not.toHaveBeenCalled();
  });

  it('does not look up a shop chat with undefined user or session ids', async () => {
    (ShopAssistantChat.findOne as jest.Mock).mockReturnValue(lean(null));
    await expect(createAuthenticatedReport({ ...staff, userId: undefined, actorId: 'crm-1', actorKind: 'crm' }, {
      surface: 'shop_assistant',
      messageId: '0',
      reason: 'spam',
    })).rejects.toMatchObject({ statusCode: 404 });
    expect(ShopAssistantChat.findOne).not.toHaveBeenCalled();
  });

  it('scopes SupraLeo lookup to the reporter and conversationId', async () => {
    (SupraLeoChat.findOne as jest.Mock).mockReturnValue(lean({
      _id: 'chat-1',
      messages: [{ _id: 'm1', role: 'assistant', content: 'hello' }],
    }));
    await createAuthenticatedReport(staff, {
      surface: 'supra_leo',
      conversationId: '64b0f0f0f0f0f0f0f0f0f0f0',
      messageId: 'm1',
      reason: 'ai_inaccurate',
    });
    expect(SupraLeoChat.findOne).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-a',
      _id: '64b0f0f0f0f0f0f0f0f0f0f0',
      userId: { $in: ['crm-1', 'staff-1'] },
    }));
  });

  it('lets a driver report a dispatch chat message they can see', async () => {
    (DispatchChatMessage.findById as jest.Mock).mockReturnValue(lean({
      _id: '64b0f0f0f0f0f0f0f0f0f0f1',
      organizationId: 'org-a',
      driverId: 'driver-1',
      dispatcherId: 'staff-1',
      senderId: 'staff-1',
      content: 'hi',
      threadId: null,
    }));
    const report = await createAuthenticatedReport({
      ...staff,
      actorId: 'driver-1',
      userId: 'driver-1',
      role: 'driver',
    }, {
      surface: 'dispatch_chat',
      messageId: '64b0f0f0f0f0f0f0f0f0f0f1',
      reason: 'harassment',
    });
    expect(report.surface).toBe('dispatch_chat');
  });

  it('lets a customer report a shipment chat message and a support chat message', async () => {
    (ShipmentChatMessage.findById as jest.Mock).mockReturnValue(lean({
      _id: '64b0f0f0f0f0f0f0f0f0f0f2',
      organizationId: 'org-a',
      threadId: 'thread-1',
      senderId: 'driver-1',
      content: 'on my way',
    }));
    (ShipmentChatThread.findById as jest.Mock).mockReturnValue(lean({
      customerId: 'customer-1',
      staffId: 'driver-1',
    }));
    const shipment = await createAuthenticatedReport({
      ...staff,
      actorId: 'customer-1',
      userId: 'customer-1',
      crmUserId: undefined,
      role: 'customer',
    }, {
      surface: 'shipment_chat',
      messageId: '64b0f0f0f0f0f0f0f0f0f0f2',
      reason: 'spam',
    });
    expect(shipment.surface).toBe('shipment_chat');

    (SupraSpaceMessage.findById as jest.Mock).mockReturnValue(lean({
      _id: '64b0f0f0f0f0f0f0f0f0f0f3',
      conversationId: 'conv-1',
      content: 'help',
      isDeleted: false,
      metadata: { customerUserId: 'customer-1' },
    }));
    (SupraSpaceConversation.findById as jest.Mock).mockReturnValue(lean({
      _id: 'conv-1',
      members: [],
      metadata: { type: 'customer_concern', customerUserId: 'customer-1' },
    }));
    const support = await createAuthenticatedReport({
      ...staff,
      actorId: 'customer-1',
      userId: 'customer-1',
      crmUserId: undefined,
      role: 'customer',
    }, {
      surface: 'support_chat',
      messageId: '64b0f0f0f0f0f0f0f0f0f0f3',
      reason: 'other',
    });
    expect(support.surface).toBe('support_chat');
  });

  it('lets the reviewer report a seeded SupraSpace message by CRM membership and still succeeds if notice fails', async () => {
    (SupraSpaceMessage.findById as jest.Mock).mockReturnValue(lean({
      _id: '64b0f0f0f0f0f0f0f0f0f0f4',
      conversationId: 'conv-demo',
      sender: '64b0f0f0f0f0f0f0f0f0f0aa',
      content: 'Hi, this is a fictional teammate. You can try reporting or blocking this chat.',
      isDeleted: false,
    }));
    (SupraSpaceConversation.findById as jest.Mock).mockReturnValue(lean({
      _id: 'conv-demo',
      members: ['64b0f0f0f0f0f0f0f0f0f0ab', '64b0f0f0f0f0f0f0f0f0f0aa'],
    }));
    const report = await createAuthenticatedReport({
      ...staff,
      crmUserId: '64b0f0f0f0f0f0f0f0f0f0ab',
      isAdmin: true,
    }, {
      surface: 'supraspace',
      conversationId: 'conv-demo',
      messageId: '64b0f0f0f0f0f0f0f0f0f0f4',
      reason: 'spam',
    });
    expect(report.surface).toBe('supraspace');
    expect(report.reportedCrmUserId).toBe('64b0f0f0f0f0f0f0f0f0f0aa');
  });
});
