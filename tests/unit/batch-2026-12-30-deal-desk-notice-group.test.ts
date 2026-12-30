// 2026-12-30: Deal Desk vehicle-sold, turn-car and customer-pick notices belong to the CRM group, the
// group they are saved under, instead of falling back to System. Database-free: models and push stubbed.
const mockCreate = jest.fn();
const mockReadOne = jest.fn();
const mockPush = jest.fn();
const mockDismiss = jest.fn();

jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  default: {
    create: (...args: unknown[]) => mockCreate(...args),
    findOne: () => ({ sort: async () => null }),
    findOneAndUpdate: (...args: unknown[]) => mockReadOne(...args),
  },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true, default: { findById: jest.fn(async (id: string) => ({ _id: id, organizationId: 'org-1', notificationPreferences: { crm: true, system: false } })) },
}));
jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { findById: jest.fn().mockResolvedValue(null) } }));
jest.mock('../../src/services/unifiedPush.service', () => ({
  __esModule: true,
  default: { sendToUser: (...args: unknown[]) => mockPush(...args), dismiss: (...args: unknown[]) => mockDismiss(...args) },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToUser: jest.fn(), emitToCrmUser: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() } }));

import notificationService from '../../src/services/notification.service';

const KINDS = ['deal_desk_vehicle_sold', 'deal_desk_turn_cars', 'deal_desk_customer_pick'];

beforeEach(() => {
  jest.clearAllMocks();
  mockPush.mockResolvedValue({ sent: 1, failed: 0, pruned: 0, devices: 1 });
  mockDismiss.mockResolvedValue(undefined);
  mockCreate.mockImplementation(async (doc: any) => ({ ...doc, _id: 'n1' }));
});

describe('Deal Desk sold, turn-car and customer-pick notices are CRM notices', () => {
  it.each(KINDS)('reading a %s notice clears the CRM group, not System', async (type) => {
    mockReadOne.mockResolvedValue({
      _id: 'n1', userId: 'rep-1', type, category: 'crm', title: 'Deal #7', message: 'Deal #7: vehicle sold',
      metadata: { dealId: 'deal-7', route: '/crm/deal-desk/deal-7' }, isRead: true,
    });
    await notificationService.markAsRead('n1', 'org-1', 'rep-1');
    const tags = mockDismiss.mock.calls.map(([, tag]) => tag);
    expect(tags).toContain('crm');
    expect(tags).not.toContain('system');
  });

  it.each(KINDS)('a %s notice sent through the shared notice step is saved under CRM and follows the CRM switch', async (type) => {
    const row: any = await notificationService.createNotification({
      userId: 'rep-1', organizationId: 'org-1', type, title: 'Deal #7', message: 'Deal #7 changed',
    } as any);
    expect(row.category).toBe('crm');
    expect(mockCreate.mock.calls[0][0].category).toBe('crm');
  });
});
