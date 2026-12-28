jest.mock('../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn(), emitToUser: jest.fn(), emitToCrmUser: jest.fn(), getSocketIO: () => null, streamLogToAdmins: jest.fn() }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import WebChatMessage from '../src/models/WebChatMessage.model';
import UserActivity from '../src/models/UserActivity.model';
import { CallLog, CommunicationMessage } from '../src/models/communication.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import crmRoute from '../src/routes/crm.route';
import { buildBoard } from '../src/services/leaderboardBoard.service';
import { awardBadges, buildCheckpoints, buildEntries, kpisByPerson, loadPeriodData, resolvePeriod } from '../src/services/leaderboardStats.service';
import { buildSalespeopleReport } from '../src/services/crmSalespeopleReport.service';
import { claimUnassignedLeadForSender } from '../src/services/leadAutoAssign.service';
import { forgetRepSlots } from '../src/utils/leadRepSlot';
import { UserBadge } from '../src/models/Badge.model';

const app = express();
app.use(express.json());
app.use('/api/crm', crmRoute);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const ORG = String(org);
const ids = { ritaUser: oid(), ritaCrm: oid(), maryUser: oid(), maryCrm: oid(), adaCrm: oid() };
const leads = { a: oid(), c: oid(), b: oid(), d: oid(), sold: oid(), soldNoOwner: oid() };
const NOW = new Date('2026-12-10T19:00:00.000Z');
const mst = (wall: string) => new Date(`${wall}-07:00`);
const tokens: Record<string, string> = {};
const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const RITA = `rita-${ORG}@p124.test`;
const MARY = `mary-${ORG}@p124.test`;
const ADA = `ada-${ORG}@p124.test`;

const dayOne = () => resolvePeriod({ period: 'custom', from: '2026-12-08', to: '2026-12-08' }, NOW);
const dayTwo = () => resolvePeriod({ period: 'custom', from: '2026-12-09', to: '2026-12-09' }, NOW);
const boardDay = (day: string) => buildBoard(ORG, 'employees', { period: 'custom', from: day, to: day, metrics: 'total_conversations,calls_answered,calls_made,cars_sold' }, NOW);
const setAssistant = (value: boolean) => request(app).patch(`/api/crm/users/${ids.maryCrm}`).set(as('ada')).send({ isAssistant: value });

let phoneSeq = 0;
function lead(_id: mongoose.Types.ObjectId, fields: Record<string, unknown>) {
  phoneSeq += 1;
  return { _id, organizationId: org, firstName: 'Pat', lastName: String(_id).slice(-4), phone: `+18015552${String(phoneSeq).padStart(3, '0')}`, source: 'Website', status: 'New', createdAt: mst('2026-12-08T08:00:00'), updatedAt: mst('2026-12-08T08:00:00'), ...fields };
}
const text = (fields: Record<string, unknown>) => ({ orgId: ORG, direction: 'outbound', body: 'Hi', from: '+13855100468', to: '+18015550101', status: 'delivered', ...fields });
const call = (fields: Record<string, unknown>) => ({ orgId: ORG, from: '+13855100468', to: '+18015550101', status: 'completed', ...fields });

describe('Real-DB: Phase 124 Task 3 assistant / BDC accounts are not rep credit (local test DB only)', () => {
  beforeAll(async () => {
    const connection = mongoose.connection;
    if (connection.host !== '127.0.0.1' || connection.port !== 27018 || !/_test$/.test(connection.name)) throw new Error('Local test DB only');
    await Organization.collection.insertOne({ _id: org, name: 'Assistant Motors', slug: `assistant-${org}`, status: 'active', metadata: {} } as any);
    const user = (_id: any, name: string, email: string) => ({ _id, name, email, password: 'x', role: 'employee', organizationId: org, isActive: true });
    await User.collection.insertMany([user(ids.ritaUser, 'Rita Rep', RITA), user(ids.maryUser, 'Mary Front Desk', MARY)] as any[]);
    const crm = (_id: any, fullName: string, email: string, role: string) => ({ _id, organizationId: org, fullName, username: `u-${_id}`, email, password: 'x', role, isActive: true, isOffboarded: false, isSystem: false });
    await CrmUser.collection.insertMany([
      crm(ids.ritaCrm, 'Rita Rep', RITA, 'employee'),
      crm(ids.maryCrm, 'Mary Front Desk', MARY, 'employee'),
      crm(ids.adaCrm, 'Ada Admin', ADA, 'admin'),
    ] as any[]);
    tokens.ada = generateCrmToken(String(ids.adaCrm));
    tokens.rita = generateCrmToken(String(ids.ritaCrm));

    await Lead.collection.insertMany([
      lead(leads.a, { assignedTo: ids.ritaUser, status: 'Contacted' }),
      lead(leads.c, { assignedTo: ids.ritaUser, status: 'Contacted' }),
      lead(leads.b, { assignedTo: null }),
      lead(leads.d, { assignedTo: null }),
      lead(leads.sold, { assignedTo: ids.maryUser, status: 'Sold', createdAt: mst('2026-12-01T08:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-12-09T15:00:00'), changedBy: ids.ritaUser }] }),
      lead(leads.soldNoOwner, { assignedTo: null, status: 'Sold', createdAt: mst('2026-12-01T08:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-12-09T16:00:00'), changedBy: ids.maryUser }] }),
    ] as any[]);

    const convA = oid();
    const convC = oid();
    await CommunicationMessage.collection.insertMany([
      text({ conversationId: convA, leadId: leads.a, direction: 'inbound', from: '+18015550101', to: '+13855100468', createdAt: mst('2026-12-08T10:00:00') }),
      text({ conversationId: convA, leadId: leads.a, sentBy: { userId: String(ids.maryCrm), name: 'Mary Front Desk', email: MARY }, createdAt: mst('2026-12-08T10:02:00') }),
      text({ conversationId: convA, leadId: leads.a, sentBy: { userId: String(ids.ritaCrm), name: 'Rita Rep', email: RITA }, createdAt: mst('2026-12-08T10:30:00') }),
      text({ conversationId: convC, leadId: leads.c, direction: 'inbound', from: '+18015550102', to: '+13855100468', createdAt: mst('2026-12-08T11:00:00') }),
      text({ conversationId: convC, leadId: leads.c, to: '+18015550102', sentBy: { userId: String(ids.ritaCrm), name: 'Rita Rep', email: RITA }, createdAt: mst('2026-12-08T11:05:00') }),
      text({ conversationId: oid(), leadId: leads.b, to: '+18015550103', sentBy: { userId: ids.maryUser, name: 'Mary Front Desk' }, createdAt: mst('2026-12-08T12:00:00') }),
    ] as any[]);
    await WebChatMessage.collection.insertOne({ organizationId: ORG, sessionId: oid(), leadId: leads.d, direction: 'outbound', body: 'Hello', sentBy: { userId: String(ids.maryCrm), name: 'Mary Front Desk' }, createdAt: mst('2026-12-08T12:30:00') } as any);
    await UserActivity.collection.insertOne({ userId: ids.maryUser, organizationId: org, type: 'other', title: 'Lead Replied', metadata: { leadId: String(leads.d) }, createdAt: mst('2026-12-08T13:00:00') } as any);
    await CallLog.collection.insertMany([
      call({ direction: 'outbound', placedBy: { userId: String(ids.maryCrm), name: 'Mary Front Desk' }, leadId: leads.a, createdAt: mst('2026-12-08T14:00:00') }),
      call({ direction: 'inbound', answeredBy: { userId: String(ids.maryCrm), name: 'Mary Front Desk' }, answeredAt: mst('2026-12-08T14:10:05'), createdAt: mst('2026-12-08T14:10:00') }),
      call({ direction: 'outbound', placedBy: { userId: String(ids.ritaCrm), name: 'Rita Rep' }, leadId: leads.c, createdAt: mst('2026-12-08T14:20:00') }),
    ] as any[]);
    await Appointment.collection.insertOne({ organizationId: ORG, title: 'Test drive', entryType: 'appointment', status: 'scheduled', startTime: mst('2026-12-10T10:00:00'), endTime: mst('2026-12-10T11:00:00'), createdBy: ids.maryUser, createdByModel: 'User', salesperson: null, leadId: leads.a, createdAt: mst('2026-12-08T15:00:00') } as any);
  });

  it('counts the front desk login as a rep before the switch is on', async () => {
    const byPerson = kpisByPerson(await loadPeriodData(ORG, dayOne().start, dayOne().end));
    expect(byPerson.get(MARY)).toMatchObject({ textsSent: 2, chatsSent: 1, emailsSent: 1, callsMade: 1, callsAnswered: 1, appointmentsCompleted: 1, responsesCount: 1 });
    expect(byPerson.get(RITA)).toMatchObject({ textsSent: 2, callsMade: 1, responsesCount: 1 });

    const board = await boardDay('2026-12-08');
    expect(board.rows.map((row) => row.name).sort()).toEqual(['Ada Admin', 'Mary Front Desk', 'Rita Rep']);
    expect(board.rows.find((row) => row.name === 'Mary Front Desk')!.values).toMatchObject({ total_conversations: 3, calls_made: 1, calls_answered: 1 });
  });

  it('lets only an admin turn the switch on and lists the account for everyone', async () => {
    const denied = await request(app).patch(`/api/crm/users/${ids.maryCrm}`).set(as('rita')).send({ isAssistant: true });
    expect(denied.status).toBe(403);
    expect((await request(app).get('/api/crm/users/assistants').set(as('rita'))).body.data).toEqual({ ids: [], emails: [] });

    const saved = await setAssistant(true);
    expect(saved.status).toBe(200);
    expect(saved.body.data.isAssistant).toBe(true);
    expect(((await CrmUser.collection.findOne({ _id: ids.maryCrm })) as any).isAssistant).toBe(true);

    const list = await request(app).get('/api/crm/users/assistants').set(as('rita'));
    expect(list.status).toBe(200);
    expect(list.body.data.emails).toEqual([MARY]);
    expect(list.body.data.ids.sort()).toEqual([String(ids.maryCrm), String(ids.maryUser)].sort());

    const users = await request(app).get('/api/crm/users').set(as('ada'));
    const mary = users.body.data.users.find((row: any) => row.email === MARY);
    const rita = users.body.data.users.find((row: any) => row.email === RITA);
    expect(mary.isAssistant).toBe(true);
    expect(rita.isAssistant).toBeFalsy();
  });

  it('keeps assistant texts, chats, emails, calls and bookings out of the ranked Leaderboard', async () => {
    const data = await loadPeriodData(ORG, dayOne().start, dayOne().end);
    const byPerson = kpisByPerson(data);
    expect(byPerson.has(MARY)).toBe(false);
    expect(byPerson.get(RITA)).toMatchObject({ textsSent: 2, callsMade: 1, responsesCount: 1 });
    expect(data.events.filter((event) => event.key === MARY)).toEqual([]);

    const names = buildEntries(data, 'score').map((entry) => entry.user.fullName);
    expect(names).toContain('Rita Rep');
    expect(names).not.toContain('Mary Front Desk');

    const checkpoints = buildCheckpoints(data, dayOne(), NOW)!;
    expect(checkpoints.rows.map((row) => row.fullName)).not.toContain('Mary Front Desk');
    expect(checkpoints.teamTotal).toBe(1);
    expect(data.calls.filter((row) => row.key === MARY)).toEqual([]);
    expect(data.calls).toHaveLength(3);
  });

  it('does not give the rep a first-reply time when the assistant already answered', async () => {
    const data = await loadPeriodData(ORG, dayOne().start, dayOne().end);
    const responses = data.events.filter((event) => event.key === RITA && typeof event.responseMin === 'number');
    expect(responses).toHaveLength(1);
    expect(responses[0].responseMin).toBe(5);
  });

  it('still credits a sale on a lead someone assigned to the assistant, but not a sale they only marked', async () => {
    const data = await loadPeriodData(ORG, dayTwo().start, dayTwo().end);
    const byPerson = kpisByPerson(data);
    expect(byPerson.get(MARY)).toMatchObject({ leadsConverted: 1, textsSent: 0, callsMade: 0 });
    expect(data.events.filter((event) => event.type === 'lead_converted')).toHaveLength(1);
    expect(buildEntries(data, 'score').map((entry) => entry.user.fullName)).toContain('Mary Front Desk');

    const board = await boardDay('2026-12-09');
    const mary = board.rows.find((row) => row.name === 'Mary Front Desk')!;
    expect(mary.values.cars_sold).toBe(1);
    expect(mary.subtitle).toBe('Assistant');
    expect(board.totals.cars_sold).toBe(1);
  });

  it('hides the assistant from the Leaderboard board and clears the old cached numbers', async () => {
    const board = await boardDay('2026-12-08');
    expect(board.rows.map((row) => row.name).sort()).toEqual(['Ada Admin', 'Rita Rep']);
    expect(board.rows.find((row) => row.name === 'Rita Rep')!.values).toMatchObject({ total_conversations: 2, calls_made: 1 });
    expect(board.totals).toMatchObject({ total_conversations: 2, calls_made: 1, calls_answered: 0 });
  });

  it('leaves assistant texts and calls out of By Salesperson', async () => {
    const report = await buildSalespeopleReport({ orgId: ORG, from: mst('2026-12-01T00:00:00'), to: new Date(dayTwo().end.getTime() - 1), viewer: { role: 'admin', email: ADA } });
    const rita = report.rows.find((row) => row.email === RITA)!;
    const mary = report.rows.find((row) => row.email === MARY)!;
    expect(rita).toMatchObject({ textsSent: 2, callsMade: 1 });
    expect(mary).toMatchObject({ leads: 1, textsSent: 0, callsMade: 0, callsAnswered: 0 });
  });

  it('does not put the assistant who texts first in either rep spot, even when they are on the Online Team', async () => {
    for (const sender of [{ userId: String(ids.maryCrm) }, { userId: ids.maryUser }, { email: MARY.toUpperCase() }]) {
      expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: leads.b, sender, channel: 'sms', emit: false })).toBeNull();
    }
    expect(((await Lead.collection.findOne({ _id: leads.b })) as any).assignedTo).toBeNull();

    await CrmUser.collection.updateOne({ _id: ids.maryCrm }, { $set: { department: 'OnlineTeam' } });
    forgetRepSlots(ORG);
    try {
      for (const sender of [{ userId: String(ids.maryCrm) }, { userId: ids.maryUser }, { email: MARY }]) {
        expect(await claimUnassignedLeadForSender({ orgId: ORG, leadId: leads.b, sender, channel: 'sms', emit: false })).toBeNull();
      }
      const untouched: any = await Lead.collection.findOne({ _id: leads.b });
      expect(untouched.assignedTo).toBeNull();
      expect(untouched.onlineRep ?? null).toBeNull();
      expect(untouched.onlineRepHistory).toBeUndefined();
    } finally {
      await CrmUser.collection.updateOne({ _id: ids.maryCrm }, { $unset: { department: '' } });
      forgetRepSlots(ORG);
    }

    const claimed = await claimUnassignedLeadForSender({ orgId: ORG, leadId: leads.d, sender: { userId: String(ids.ritaCrm) }, channel: 'sms', emit: false });
    expect(String(claimed?.assignedTo)).toBe(String(ids.ritaUser));
    expect(claimed?.onlineRep ?? null).toBeNull();
  });

  it('gives no badges to the assistant', async () => {
    await awardBadges(ORG, NOW);
    const badges = await UserBadge.find({ organizationId: org }).select('userId').lean();
    const owners = new Set((badges as any[]).map((row) => String(row.userId)));
    expect(owners.has(String(ids.maryCrm))).toBe(false);
    expect(owners.has(String(ids.maryUser))).toBe(false);
  });

  it('puts everything back when the switch is turned off', async () => {
    const saved = await setAssistant(false);
    expect(saved.status).toBe(200);
    expect((await request(app).get('/api/crm/users/assistants').set(as('rita'))).body.data).toEqual({ ids: [], emails: [] });
    const byPerson = kpisByPerson(await loadPeriodData(ORG, dayOne().start, dayOne().end));
    expect(byPerson.get(MARY)).toMatchObject({ textsSent: 2, callsMade: 1 });
    const board = await boardDay('2026-12-08');
    expect(board.rows.map((row) => row.name)).toContain('Mary Front Desk');
  });
});
