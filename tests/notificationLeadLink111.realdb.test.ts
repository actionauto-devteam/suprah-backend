import mongoose from 'mongoose';

const mockPush = jest.fn().mockResolvedValue({ sent: 1, failed: 0, pruned: 0 });
const mockDismiss = jest.fn().mockResolvedValue({ sent: 0, failed: 0, pruned: 0 });
const mockBroadcast = jest.fn().mockResolvedValue(undefined);
const mockEmit = jest.fn();
jest.mock('../src/services/unifiedPush.service', () => ({
  __esModule: true,
  default: { sendToUser: mockPush, dismiss: mockDismiss, broadcastToUsers: mockBroadcast },
}));
jest.mock('../src/utils/socketEmitter', () => ({ emitToOrg: mockEmit, emitToUser: mockEmit, emitToCrmUser: mockEmit, getSocketIO: () => null }));

import notificationService from '../src/services/notification.service';
import Notification from '../src/models/Notification.model';
import User from '../src/models/User.model';

const orgId = String(new mongoose.Types.ObjectId());
const repId = String(new mongoose.Types.ObjectId());
const leadId = String(new mongoose.Types.ObjectId());
const leadLink = `/crm/leads?leadId=${leadId}`;

const lastPush = () => mockPush.mock.calls[mockPush.mock.calls.length - 1][1];

const notify = (type: string, metadata: any, extra: Record<string, unknown> = {}) =>
  notificationService.createNotification({
    userId: repId, organizationId: orgId, type, title: 'Lead link test', message: 'Lead link test message', metadata, ...extra,
  });

describe('Phase 111: lead notices open the lead', () => {
  beforeAll(async () => {
    await User.collection.insertOne({
      _id: new mongoose.Types.ObjectId(repId), organizationId: new mongoose.Types.ObjectId(orgId),
      name: 'Riley Linktest', email: `riley-${repId}@leadlink.test`, role: 'admin', isActive: true,
    } as any);
  });
  afterAll(async () => {
    await Notification.deleteMany({ organizationId: orgId });
    await User.collection.deleteMany({ _id: new mongoose.Types.ObjectId(repId) });
  });
  beforeEach(() => jest.clearAllMocks());

  it('a new lead without a route opens that lead, in the bell and on the phone', async () => {
    const saved: any = await notify('new_lead', { leadId, customerName: 'Jordan Lee' });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBe(leadLink);
    expect(row.metadata.leadId).toBe(leadId);
    const push = lastPush();
    expect(push.data.url).toBe(leadLink);
    expect(push.data.leadId).toBe(leadId);
    expect(push.tag).toBe(`lead-${leadId}`);
  });

  it('a status change with an ObjectId lead id opens that lead too', async () => {
    const saved: any = await notify('lead_status_changed', { leadId: new mongoose.Types.ObjectId(leadId), newStatus: 'Sold' });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBe(leadLink);
    expect(lastPush().data.url).toBe(leadLink);
    expect(lastPush().tag).toBe(`lead-${leadId}`);
  });

  it('a follow-up reminder that pointed at the CRM home now opens the lead', async () => {
    const saved: any = await notify('reminder', { leadId, route: '/crm' });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBe(leadLink);
    expect(lastPush().data.url).toBe(leadLink);
  });

  it('keeps a route that already opens the lead at a note', async () => {
    const noteRoute = `/crm/leads?leadId=${leadId}&note=abc123`;
    const saved: any = await notify('lead_note_mention', { leadId, route: noteRoute });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBe(noteRoute);
    expect(lastPush().data.url).toBe(noteRoute);
  });

  it('keeps a route that points somewhere specific', async () => {
    const saved: any = await notify('new_lead', { leadId, route: '/crm/customers/abc' });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBe('/crm/customers/abc');
    expect(lastPush().data.url).toBe('/crm/customers/abc');
  });

  it('a low rating alert that opens the customer keeps its own tray slot', async () => {
    await notify('crm_task_assigned', { leadId, route: '/crm/customers/abc' });
    expect(lastPush().data.url).toBe('/crm/customers/abc');
    expect(lastPush().tag).toMatch(/^notice-[0-9a-f]{16}$/);
  });

  it('leaves the review list notice on the review list', async () => {
    const saved: any = await notify('lead_inquiry_review', { leadId, route: '/crm/leads?review=1' });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBe('/crm/leads?review=1');
    expect(lastPush().data.url).toBe('/crm/leads?review=1');
    expect(lastPush().tag).toMatch(/^notice-[0-9a-f]{16}$/);
  });

  it('a calendar appointment notice still opens the calendar', async () => {
    const saved: any = await notify('appointment_created', { appointmentId: String(new mongoose.Types.ObjectId()) });
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.route).toBeUndefined();
    expect(lastPush().data.url).toBe('/crm/appointments');
    expect(lastPush().tag).toMatch(/^notice-[0-9a-f]{16}$/);
    expect(lastPush().data.leadId).toBeUndefined();
  });

  it('an appointment notice from a customer text that carries the lead link opens the lead', async () => {
    await notify('appointment_confirmed_via_sms', { appointmentId: String(new mongoose.Types.ObjectId()), leadId, route: leadLink });
    expect(lastPush().data.url).toBe(leadLink);
    expect(lastPush().tag).toBe(`lead-${leadId}`);
  });

  it('the AI handoff push opens the lead, not a SupraSpace chat', async () => {
    const conversationId = String(new mongoose.Types.ObjectId());
    const saved: any = await notify('ai_agent_handoff_needed', { leadId, route: leadLink, channel: 'sms', conversationId });
    const push = lastPush();
    expect(push.data.url).toBe(leadLink);
    expect(push.data.conversationId).toBeUndefined();
    expect(push.data.leadId).toBe(leadId);
    const row: any = await Notification.findById(saved._id).lean();
    expect(row.metadata.conversationId).toBe(conversationId);
  });

  it('a SupraSpace chat push still carries its conversation', async () => {
    const conversationId = String(new mongoose.Types.ObjectId());
    await notify('crm_message', { conversationId });
    expect(lastPush().data.conversationId).toBe(conversationId);
  });

  it('keeps an explicit push tag for customer messages', async () => {
    await notify('lead_message', { leadId, route: leadLink, pushTag: `lead-message-${leadId}` });
    expect(lastPush().tag).toBe(`lead-message-${leadId}`);
    expect(lastPush().data.url).toBe(leadLink);
  });

  it('different leads get different phone tray items', async () => {
    const otherLead = String(new mongoose.Types.ObjectId());
    await notify('new_lead', { leadId: otherLead });
    expect(lastPush().tag).toBe(`lead-${otherLead}`);
    expect(lastPush().data.url).toBe(`/crm/leads?leadId=${otherLead}`);
  });

  it('a lead notice without a lead id falls back to the Lead Inbox', async () => {
    await notify('lead_assigned', {});
    expect(lastPush().data.url).toBe('/crm/leads');
    expect(lastPush().tag).toMatch(/^notice-[0-9a-f]{16}$/);
  });

  it('reading a lead notice clears its phone tray item', async () => {
    const saved: any = await notify('new_lead', { leadId });
    await notificationService.markAsRead(String(saved._id), orgId, repId);
    expect(mockDismiss).toHaveBeenCalledWith(repId, 'crm');
    expect(mockDismiss).toHaveBeenCalledWith(repId, `lead-${leadId}`);

    mockDismiss.mockClear();
    const message: any = await notify('lead_message', { leadId, route: leadLink, pushTag: `lead-message-${leadId}` });
    await notificationService.markAsRead(String(message._id), orgId, repId);
    expect(mockDismiss).toHaveBeenCalledWith(repId, `lead-message-${leadId}`);

    mockDismiss.mockClear();
    const appointment: any = await notify('appointment_created', { appointmentId: String(new mongoose.Types.ObjectId()) });
    await notificationService.markAsRead(String(appointment._id), orgId, repId);
    expect(mockDismiss).toHaveBeenCalledTimes(2);
    expect(mockDismiss).toHaveBeenCalledWith(repId, 'appointments');
    expect(mockDismiss).toHaveBeenCalledWith(repId, lastPush().tag);
  });

  it('the finance application broadcast without a lead keeps its old destination', async () => {
    await notificationService.broadcastNotification({
      organizationId: orgId, roleTargets: ['admin'], type: 'new_lead', title: 'New Finance Application', message: 'Test applicant applied.',
      metadata: { financeAppId: String(new mongoose.Types.ObjectId()) },
    });
    expect(mockBroadcast).toHaveBeenCalledTimes(1);
    const payload = mockBroadcast.mock.calls[0][1];
    expect(payload.data.url).toBe('/crm/dashboard');
    expect(payload.tag).toBe('crm');
  });
});
