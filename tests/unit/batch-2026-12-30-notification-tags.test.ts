// 2026-12-30: desktop and phone notices each keep their own tray item instead of the newest one in a
// group (Appointments, CRM…) replacing the last. Database-free: the models and push service are stubbed.
const mockPush = jest.fn();
const mockDismiss = jest.fn();
const mockBroadcast = jest.fn();
const mockCreate = jest.fn();
const mockFindOne = jest.fn();
const mockReadOne = jest.fn();
const mockInsertMany = jest.fn();
const mockFindUser = jest.fn();
const mockFindUsers = jest.fn();

jest.mock('../../src/models/Notification.model', () => ({
  __esModule: true,
  default: {
    create: (...args: unknown[]) => mockCreate(...args),
    findOne: (...args: unknown[]) => mockFindOne(...args),
    findOneAndUpdate: (...args: unknown[]) => mockReadOne(...args),
    insertMany: (...args: unknown[]) => mockInsertMany(...args),
  },
}));
jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: { findById: (...args: unknown[]) => mockFindUser(...args), find: (...args: unknown[]) => mockFindUsers(...args) },
}));
jest.mock('../../src/models/CrmUser.model', () => ({
  __esModule: true, default: { findById: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../../src/services/unifiedPush.service', () => ({
  __esModule: true,
  default: {
    sendToUser: (...args: unknown[]) => mockPush(...args),
    dismiss: (...args: unknown[]) => mockDismiss(...args),
    broadcastToUsers: (...args: unknown[]) => mockBroadcast(...args),
  },
}));
jest.mock('../../src/utils/socketEmitter', () => ({ emitToUser: jest.fn(), emitToCrmUser: jest.fn() }));
jest.mock('../../src/utils/logger', () => ({ __esModule: true, default: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() } }));

import notificationService from '../../src/services/notification.service';

const ORG = '64b000000000000000000001';
const REP = '64b0000000000000000000a1';
const LINKED = '64b0000000000000000000a2';
const LEAD = '64b0000000000000000000c1';
let nextId = 1;
const saved = new Map<string, any>();

const pushedTags = () => mockPush.mock.calls.map(([, payload]) => payload.tag);
const lastTag = () => pushedTags()[pushedTags().length - 1];
const notify = (type: string, title: string, message: string, metadata: any = {}, extra: Record<string, unknown> = {}) =>
  notificationService.createNotification({ userId: REP, organizationId: ORG, type, title, message, metadata, ...extra } as any);
const dismissedTags = () => mockDismiss.mock.calls.map(([, tag]) => tag);

beforeEach(() => {
  jest.clearAllMocks();
  saved.clear();
  mockPush.mockResolvedValue({ sent: 1, failed: 0, pruned: 0, devices: 1 });
  mockDismiss.mockResolvedValue(undefined);
  mockBroadcast.mockResolvedValue(undefined);
  mockFindUser.mockImplementation(async (id: string) => ({ _id: id, organizationId: ORG }));
  mockFindOne.mockReturnValue({ sort: async () => null });
  mockCreate.mockImplementation(async (doc: any) => {
    const row = { ...doc, _id: `n${nextId++}` };
    saved.set(row._id, row);
    return row;
  });
  mockReadOne.mockImplementation(async (filter: any) => {
    const row = saved.get(String(filter._id));
    return row && String(row.userId) === String(filter.userId) ? { ...row, isRead: true } : null;
  });
});

describe('each personal notice keeps its own desktop and phone tray item', () => {
  it('two different appointment notices get two different tags, neither the shared Appointments one', async () => {
    await notify('appointment_created', 'New appointment', 'Jordan Lee on Jan 2 at 10:00 AM');
    await notify('appointment_created', 'New appointment', 'Casey Moore on Jan 2 at 11:00 AM');
    const [first, second] = pushedTags();
    expect(first).toMatch(/^notice-[0-9a-f]{16}$/);
    expect(second).toMatch(/^notice-[0-9a-f]{16}$/);
    expect(first).not.toBe(second);
    expect(pushedTags()).not.toContain('appointments');
  });

  it('different kinds of CRM notices no longer replace each other', async () => {
    await notify('lead_assigned', 'Lead assigned', 'A lead was assigned to you');
    await notify('crm_task_assigned', 'Task assigned', 'Call back today');
    expect(new Set(pushedTags()).size).toBe(2);
    expect(pushedTags()).not.toContain('crm');
  });

  it('the same notice sent to a linked account carries the same tag, so it still counts as one', async () => {
    await notify('appointment_reminder', 'Reminder', 'Jordan Lee at 10:00 AM');
    await notificationService.createNotification({
      userId: LINKED, organizationId: ORG, type: 'appointment_reminder', title: 'Reminder', message: 'Jordan Lee at 10:00 AM',
    } as any);
    expect(pushedTags()[0]).toBe(pushedTags()[1]);
  });

  it('a different kind with the same words still gets its own tag', async () => {
    await notify('appointment_created', 'Update', 'Jordan Lee');
    await notify('appointment_updated', 'Update', 'Jordan Lee');
    expect(pushedTags()[0]).not.toBe(pushedTags()[1]);
  });

  it('keeps an explicit push tag, a lead tag and a repeat key exactly as before', async () => {
    await notify('lead_message', 'Message', 'Hi', { leadId: LEAD, route: `/crm/leads?leadId=${LEAD}`, pushTag: `lead-message-${LEAD}` });
    expect(lastTag()).toBe(`lead-message-${LEAD}`);
    await notify('new_lead', 'New lead', 'Jordan Lee', { leadId: LEAD });
    expect(lastTag()).toBe(`lead-${LEAD}`);
    await notify('appointment_reminder', 'Reminder', 'Soon', {}, { dedupeKey: 'reminder-group-1' });
    expect(lastTag()).toBe('reminder-group-1');
  });

  it('the bell copy, link and group are unchanged', async () => {
    const row: any = await notify('appointment_created', 'New appointment', 'Jordan Lee');
    expect(row.category).toBe('appointments');
    const [, payload] = mockPush.mock.calls[0];
    expect(payload.title).toBe('New appointment');
    expect(payload.body).toBe('Jordan Lee');
    expect(payload.data.url).toBe('/crm/appointments');
    expect(payload.data.notificationId).toBe(row._id);
  });
});

describe('reading a notice closes its own tray item', () => {
  it('closes the tag it was shown with, and still the group tag for copies shown before this change', async () => {
    const row: any = await notify('appointment_created', 'New appointment', 'Jordan Lee');
    const shown = lastTag();
    await notificationService.markAsRead(String(row._id), ORG, REP);
    expect(dismissedTags()).toEqual(['appointments', shown]);
  });

  it('reading one notice leaves the other notice in the same group alone', async () => {
    const first: any = await notify('appointment_created', 'New appointment', 'Jordan Lee');
    await notify('appointment_created', 'New appointment', 'Casey Moore');
    const [firstTag, secondTag] = pushedTags();
    await notificationService.markAsRead(String(first._id), ORG, REP);
    expect(dismissedTags()).toContain(firstTag);
    expect(dismissedTags()).not.toContain(secondTag);
  });

  it('a lead notice still closes its lead item; an explicit tag or repeat key stays as before', async () => {
    const lead: any = await notify('new_lead', 'New lead', 'Jordan Lee', { leadId: LEAD });
    await notificationService.markAsRead(String(lead._id), ORG, REP);
    expect(dismissedTags()).toEqual(['crm', `lead-${LEAD}`]);

    mockDismiss.mockClear();
    const tagged: any = await notify('suprah_meet_live', 'Room open', 'Planning', { pushTag: 'meet-live-1' });
    await notificationService.markAsRead(String(tagged._id), ORG, REP);
    expect(dismissedTags()).toEqual(['crm']);

    mockDismiss.mockClear();
    const grouped: any = await notify('appointment_reminder', 'Reminder', 'Soon', {}, { dedupeKey: 'reminder-group-1' });
    await notificationService.markAsRead(String(grouped._id), ORG, REP);
    expect(dismissedTags()).toEqual(['appointments']);
  });

  it('someone else cannot read another person\'s notice', async () => {
    const row: any = await notify('appointment_created', 'New appointment', 'Jordan Lee');
    await expect(notificationService.markAsRead(String(row._id), ORG, LINKED)).rejects.toMatchObject({ statusCode: 404 });
    expect(mockDismiss).not.toHaveBeenCalled();
  });
});

describe('role-wide notices are unchanged', () => {
  it('keep their group tag, and reading one closes only that group tag', async () => {
    mockFindUsers.mockReturnValue({ select: async () => [{ _id: REP, notificationPreferences: {} }] });
    mockInsertMany.mockImplementation(async (docs: any[]) => docs.map((doc) => {
      const row = { ...doc, _id: `n${nextId++}` };
      saved.set(row._id, row);
      return row;
    }));
    const created: any = await notificationService.broadcastNotification({
      organizationId: ORG, roleTargets: ['admin'], type: 'appointment_created', title: 'New appointment', message: 'Jordan Lee',
    });
    expect(mockBroadcast.mock.calls[0][1].tag).toBe('appointments');
    await notificationService.markAsRead(String(created[0]._id), ORG, REP);
    expect(dismissedTags()).toEqual(['appointments']);
  });
});
