jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Notification from '../src/models/Notification.model';
import LeadCombineRecord from '../src/models/LeadCombineRecord.model';
import LeadFollowUpTask from '../src/models/LeadFollowUpTask.model';
import NotificationService from '../src/services/notification.service';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import leadFollowUpRoutes from '../src/routes/leadFollowUp.routes';
import { presetDueAt, resolveDueAt, sendDueFollowUps } from '../src/services/leadFollowUp.service';
import { combineLeadsManually, undoLeadCombine } from '../src/services/leadDuplicateCombine.service';
import { linkUnverifiedLead } from '../src/services/leadIntakeReview.service';

const app = express();
app.use(express.json());
app.use('/api/crm/follow-ups', leadFollowUpRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const otherOrg = new mongoose.Types.ObjectId();
const people = {
  rep: new mongoose.Types.ObjectId(),
  manager: new mongoose.Types.ObjectId(),
  gone: new mongoose.Types.ObjectId(),
  outsider: new mongoose.Types.ObjectId(),
};
const tokens: Record<string, string> = {};
const as = (who: keyof typeof people) => ({ Authorization: `Bearer ${tokens[who]}` });
const NOW = new Date('2026-12-09T18:17:00.000Z');
let serial = 0;

async function makeLead(firstName: string, extra: Record<string, unknown> = {}) {
  serial += 1;
  return Lead.create({
    organizationId: orgId,
    createdBy: people.manager,
    firstName,
    lastName: 'Followup',
    phone: `+1801558${String(1000 + serial).slice(-4)}`,
    email: `followup${serial}-${orgId}@example.com`,
    source: 'Cars.com',
    channel: 'sms',
    status: 'Contacted',
    isRead: true,
    ...extra,
  } as any);
}

async function makeTask(extra: Record<string, unknown>) {
  const doc = {
    _id: new mongoose.Types.ObjectId(),
    organizationId: orgId,
    ownerId: people.rep,
    ownerName: 'Remy Rep',
    note: '',
    status: 'open',
    notifiedAt: null,
    doneAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
  await LeadFollowUpTask.collection.insertOne(doc as any);
  return doc._id;
}

describe('Real-DB: Remind me and My Tasks (Phase 113, local MongoDB only)', () => {
  beforeAll(async () => {
    await Promise.all([Lead.createIndexes(), LeadFollowUpTask.init(), LeadCombineRecord.init(), Notification.init()]);
    await Organization.collection.insertOne({ _id: orgId, name: 'Reminder Motors', slug: `remind-${orgId}`, status: 'active', metadata: {} } as any);
    const crm = (_id: mongoose.Types.ObjectId, fullName: string, role: string, extra: Record<string, unknown> = {}) => ({
      _id, organizationId: orgId, fullName, username: `remind-${_id}`, email: `remind-${_id}@example.com`, role, isActive: true, password: 'x', ...extra,
    });
    await CrmUser.collection.insertMany([
      crm(people.rep, 'Remy Rep', 'employee'),
      crm(people.manager, 'Max Manager', 'manager'),
      crm(people.gone, 'Gina Gone', 'employee', { isOffboarded: true }),
      crm(people.outsider, 'Otto Other', 'manager', { organizationId: otherOrg }),
    ] as any[]);
    for (const who of Object.keys(people) as Array<keyof typeof people>) tokens[who] = generateCrmToken(String(people[who]));
  });

  it('works out the quick times in Utah time', () => {
    expect(presetDueAt('1h', NOW).toISOString()).toBe('2026-12-09T19:17:00.000Z');
    expect(presetDueAt('later_today', NOW).toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(presetDueAt('tomorrow_morning', NOW).toISOString()).toBe('2026-12-10T16:00:00.000Z');
    expect(resolveDueAt({ dueLocal: '2026-12-12T14:30' }, NOW).toISOString()).toBe('2026-12-12T21:30:00.000Z');
    expect(resolveDueAt({ dueLocal: '2027-03-15T09:00' }, NOW).toISOString()).toBe('2027-03-15T15:00:00.000Z');
    const lateAfternoon = new Date('2026-12-09T23:50:00.000Z');
    expect(() => presetDueAt('later_today', lateAfternoon)).toThrow('too late');
    expect(presetDueAt('tomorrow_morning', new Date('2026-12-10T06:30:00.000Z')).toISOString()).toBe('2026-12-10T16:00:00.000Z');
    expect(() => resolveDueAt({ dueLocal: '2026-12-09T10:00' }, NOW)).toThrow('later than now');
    expect(() => resolveDueAt({ dueLocal: '2028-12-09T10:00' }, NOW)).toThrow('next year');
    expect(() => resolveDueAt({ preset: 'next_week' }, NOW)).toThrow('Pick a time');
    expect(() => resolveDueAt({}, NOW)).toThrow('Pick a time');
  });

  it('lets each person set, see, finish and delete only their own reminders', async () => {
    const lead = await makeLead('Rita');
    const created = await request(app).post('/api/crm/follow-ups').set(as('rep')).send({ leadId: String(lead._id), preset: 'tomorrow_morning', note: '  Call about the trade-in  ' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ leadId: String(lead._id), customerName: 'Rita Followup', note: 'Call about the trade-in', status: 'open', overdue: false });
    const id = created.body.data.id;

    const mine = await request(app).get('/api/crm/follow-ups').set(as('rep'));
    expect(mine.status).toBe(200);
    expect(mine.body.data.items.map((item: any) => item.id)).toEqual([id]);
    expect(mine.body.data.total).toBe(1);
    const forLead = await request(app).get('/api/crm/follow-ups').query({ leadId: String(lead._id) }).set(as('rep'));
    expect(forLead.body.data.items).toHaveLength(1);

    const managerList = await request(app).get('/api/crm/follow-ups').set(as('manager'));
    expect(managerList.body.data.items).toHaveLength(0);
    expect((await request(app).post(`/api/crm/follow-ups/${id}/done`).set(as('manager')).send({})).status).toBe(404);
    expect((await request(app).delete(`/api/crm/follow-ups/${id}`).set(as('manager'))).status).toBe(404);

    const outsiderLead = await request(app).post('/api/crm/follow-ups').set(as('outsider')).send({ leadId: String(lead._id), preset: '1h' });
    expect(outsiderLead.status).toBe(404);
    expect((await request(app).post('/api/crm/follow-ups').set(as('rep')).send({ leadId: String(lead._id), preset: '1h', note: 'x'.repeat(501) })).status).toBe(400);
    expect((await request(app).post('/api/crm/follow-ups').set(as('rep')).send({ leadId: String(new mongoose.Types.ObjectId()), preset: '1h' })).status).toBe(404);
    expect((await request(app).post('/api/crm/follow-ups').set(as('rep')).send({ leadId: String(lead._id) })).status).toBe(400);

    const done = await request(app).post(`/api/crm/follow-ups/${id}/done`).set(as('rep')).send({});
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: 'done' });
    expect(done.body.data.doneAt).toBeTruthy();
    expect((await request(app).get('/api/crm/follow-ups').set(as('rep'))).body.data.items).toHaveLength(0);
    expect((await request(app).get('/api/crm/follow-ups').query({ status: 'done' }).set(as('rep'))).body.data.items).toHaveLength(1);

    const other = await makeLead('Zed');
    await request(app).post('/api/crm/follow-ups').set(as('rep')).send({ leadId: String(other._id), preset: '1h', note: 'Send the Tacoma photos' });
    const byName = await request(app).get('/api/crm/follow-ups').query({ status: 'done', q: 'rita follow' }).set(as('rep'));
    expect(byName.body.data.items.map((item: any) => item.id)).toEqual([id]);
    const byNote = await request(app).get('/api/crm/follow-ups').query({ q: 'tacoma' }).set(as('rep'));
    expect(byNote.body.data.items.map((item: any) => item.customerName)).toEqual(['Zed Followup']);
    expect((await request(app).get('/api/crm/follow-ups').query({ q: 'nobody' }).set(as('rep'))).body.data.items).toHaveLength(0);
    expect((await request(app).get('/api/crm/follow-ups').query({ q: '(' }).set(as('rep'))).status).toBe(200);
    await LeadFollowUpTask.deleteMany({ leadId: other._id });

    const reopened = await request(app).post(`/api/crm/follow-ups/${id}/done`).set(as('rep')).send({ done: false });
    expect(reopened.body.data).toMatchObject({ status: 'open', doneAt: null });

    expect((await request(app).delete(`/api/crm/follow-ups/${id}`).set(as('rep'))).status).toBe(200);
    expect((await request(app).delete(`/api/crm/follow-ups/${id}`).set(as('rep'))).status).toBe(404);
    expect(await LeadFollowUpTask.countDocuments({ _id: id })).toBe(0);
  });

  it('sends each due reminder once, only to its owner, and opens the lead', async () => {
    await LeadFollowUpTask.deleteMany({ organizationId: { $ne: orgId } });
    const lead = await makeLead('Dora');
    const due = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() - 60_000), note: 'Ask if she still wants the Tacoma' });
    const later = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() + 60 * 60_000) });
    const finished = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() - 60_000), status: 'done', doneAt: NOW });
    const offboarded = await makeTask({ leadId: lead._id, ownerId: people.gone, dueAt: new Date(NOW.getTime() - 60_000) });

    const first = await sendDueFollowUps(NOW);
    expect(first).toEqual({ sent: 1, skipped: 1, failed: 0 });
    const notes: any[] = await Notification.find({ organizationId: ORG, type: 'reminder', 'metadata.followUpId': { $in: [String(due), String(later), String(finished), String(offboarded)] } }).lean();
    expect(notes).toHaveLength(1);
    expect(String(notes[0].userId)).toBe(String(people.rep));
    expect(notes[0].title).toBe('Reminder: Dora Followup');
    expect(notes[0].message).toBe('Ask if she still wants the Tacoma');
    expect(notes[0].metadata).toMatchObject({ leadId: String(lead._id), followUpId: String(due), route: `/crm/leads?leadId=${lead._id}` });

    expect(await sendDueFollowUps(NOW)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect((await LeadFollowUpTask.findById(later).lean() as any).notifiedAt).toBeNull();
    expect((await LeadFollowUpTask.findById(finished).lean() as any).notifiedAt).toBeNull();
    expect((await LeadFollowUpTask.findById(offboarded).lean() as any).notifiedAt).toBeTruthy();

    const pastDue = await makeTask({ leadId: lead._id, dueAt: new Date(Date.now() - 60_000), notifiedAt: new Date() });
    const overdue = await request(app).get('/api/crm/follow-ups').query({ leadId: String(lead._id) }).set(as('rep'));
    const view = overdue.body.data.items.find((item: any) => item.id === String(pastDue));
    expect(view).toMatchObject({ overdue: true });
    expect(overdue.body.data.due).toBeGreaterThanOrEqual(1);
  });

  it('tries a failed reminder again on the next check, and leaves a fresh claim alone', async () => {
    await LeadFollowUpTask.deleteMany({ organizationId: { $ne: orgId } });
    const lead = await makeLead('Fay');
    const flaky = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() - 60_000) });
    const busy = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() - 60_000), claimedAt: new Date(NOW.getTime() - 60_000), notifyAttempts: 1 });
    const stale = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() - 60_000), claimedAt: new Date(NOW.getTime() - 10 * 60_000), notifyAttempts: 1 });
    const spy = jest.spyOn(NotificationService, 'createNotification');
    spy.mockRejectedValueOnce(new Error('database hiccup'));
    try {
      const first = await sendDueFollowUps(NOW);
      expect(first).toEqual({ sent: 1, skipped: 0, failed: 1 });
      const failed: any = await LeadFollowUpTask.findById(flaky).lean();
      expect(failed).toMatchObject({ notifiedAt: null, claimedAt: null, notifyAttempts: 1 });
      expect((await LeadFollowUpTask.findById(stale).lean() as any).notifiedAt).toBeTruthy();
      expect((await LeadFollowUpTask.findById(busy).lean() as any).notifiedAt).toBeNull();
      const second = await sendDueFollowUps(NOW);
      expect(second).toEqual({ sent: 1, skipped: 0, failed: 0 });
      expect((await LeadFollowUpTask.findById(flaky).lean() as any).notifiedAt).toBeTruthy();
      expect((await LeadFollowUpTask.findById(busy).lean() as any).notifiedAt).toBeNull();
    } finally {
      spy.mockRestore();
    }
    const gaveUp = await makeTask({ leadId: lead._id, dueAt: new Date(NOW.getTime() - 60_000), notifyAttempts: 5 });
    expect(await sendDueFollowUps(NOW)).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect((await LeadFollowUpTask.findById(gaveUp).lean() as any).notifiedAt).toBeNull();
  });

  it('moves open reminders when a website chat card is linked to the customer\'s card', async () => {
    const target = await makeLead('Lia');
    const chat = await makeLead('Visitor', { source: 'Website Chat', channel: 'webchat', status: 'New', intakeIdentity: 'unverified' });
    const open = await makeTask({ leadId: chat._id, dueAt: new Date(Date.now() + 60 * 60_000) });
    const finished = await makeTask({ leadId: chat._id, dueAt: new Date(Date.now() - 60 * 60_000), status: 'done', doneAt: new Date() });
    await linkUnverifiedLead({ organizationId: ORG, leadId: String(chat._id), targetLeadId: String(target._id), actor: { userId: String(people.manager), name: 'Max Manager' } });
    expect(String((await LeadFollowUpTask.findById(open).lean() as any).leadId)).toBe(String(target._id));
    expect(String((await LeadFollowUpTask.findById(finished).lean() as any).leadId)).toBe(String(chat._id));
  });

  it('moves open reminders with a combine and moves them back on undo', async () => {
    const keep = await makeLead('Kip');
    const other = await makeLead('Kip');
    const open = await makeTask({ leadId: other._id, dueAt: new Date(Date.now() + 60 * 60_000) });
    const closed = await makeTask({ leadId: other._id, dueAt: new Date(Date.now() - 60 * 60_000), status: 'done', doneAt: new Date() });

    await combineLeadsManually({
      organizationId: ORG,
      keepLeadId: String(keep._id),
      mergeLeadId: String(other._id),
      actor: { userId: String(people.manager), name: 'Max Manager' },
    });
    expect(String((await LeadFollowUpTask.findById(open).lean() as any).leadId)).toBe(String(keep._id));
    expect(String((await LeadFollowUpTask.findById(closed).lean() as any).leadId)).toBe(String(other._id));
    const record: any = await LeadCombineRecord.findOne({ mainLeadId: keep._id }).lean();
    expect(record.moved.followUps.map((move: any) => String(move.id))).toEqual([String(open)]);

    await undoLeadCombine(ORG, String(keep._id), { userId: String(people.manager), name: 'Max Manager' });
    expect(String((await LeadFollowUpTask.findById(open).lean() as any).leadId)).toBe(String(other._id));
  });
});
