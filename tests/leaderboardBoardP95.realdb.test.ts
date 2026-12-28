jest.mock('../src/utils/socketEmitter', () => ({ emitToOrg: jest.fn(), emitToUser: jest.fn(), emitToCrmUser: jest.fn(), getSocketIO: () => null, streamLogToAdmins: jest.fn() }));

import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import CustomerFeedback from '../src/models/CustomerFeedback.model';
import WebChatMessage from '../src/models/WebChatMessage.model';
import LeadHandlingEvent from '../src/models/LeadHandlingEvent.model';
import SmsCampaignRecipient from '../src/models/SmsCampaignRecipient.model';
import CrmLocation from '../src/models/CrmLocation.model';
import CrmBookingSettings from '../src/models/CrmBookingSettings.model';
import DealershipPhoneNumber from '../src/models/DealershipPhoneNumber.model';
import LeaderboardAccess from '../src/models/LeaderboardAccess.model';
import LeaderboardSettings from '../src/models/LeaderboardSettings.model';
import { CallLog, CommunicationMessage } from '../src/models/communication.model';
import { generateCrmToken } from '../src/middleware/crmAuth.middleware';
import analyticsRoutes from '../src/routes/analytics.routes';
import { leaderboardRole, leaderboardViewer } from '../src/services/leaderboardAccess.service';
import { buildBoard, clearBoardCache, getBoardSettings, resolveBoardPeriod, saveBoardSettings } from '../src/services/leaderboardBoard.service';

const app = express();
app.use(express.json());
app.use('/api/analytics', analyticsRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ message: error.message }));

const org = new mongoose.Types.ObjectId();
const ORG = String(org);
const oid = () => new mongoose.Types.ObjectId();
const ids = {
  anaUser: oid(), anaCrm: oid(), benUser: oid(), benCrm: oid(), miaCrm: oid(), admCrm: oid(), empCrm: oid(), empUser: oid(),
  bossUser: oid(), bossCrm: oid(), orgManagerUser: oid(), goneCrm: oid(), quietCrm: oid(), sysCrm: oid(),
};
const leads = { l1: oid(), l2: oid(), l3: oid(), l4: oid(), l5: oid(), l6: oid(), l7: oid(), l8: oid() };
const appointmentId = oid();
const NOW = new Date('2026-12-03T19:00:00.000Z');
const mst = (wall: string) => new Date(`${wall}-07:00`);
const tokens: Record<string, string> = {};
const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

function lead(_id: mongoose.Types.ObjectId, fields: Record<string, unknown>) {
  return { _id, organizationId: org, firstName: 'Pat', lastName: String(_id).slice(-4), phone: `+1801555${String(_id).slice(-4).replace(/\D/g, '1').padEnd(4, '1').slice(0, 4)}`, source: 'Website', status: 'New', createdAt: mst('2026-12-01T09:00:00'), updatedAt: mst('2026-12-01T09:00:00'), ...fields };
}
const text = (fields: Record<string, unknown>) => ({ orgId: ORG, conversationId: oid(), direction: 'outbound', body: 'Hi', from: '+13855100468', to: '+18015550001', status: 'delivered', createdAt: mst('2026-12-01T10:00:00'), ...fields });
const call = (fields: Record<string, unknown>) => ({ orgId: ORG, direction: 'outbound', from: '+13855100468', to: '+18015550001', status: 'completed', createdAt: mst('2026-12-01T11:00:00'), ...fields });

describe('Real-DB: Phase 95 Leaderboard rebuild (local test DB only)', () => {
  beforeAll(async () => {
    const connection = mongoose.connection;
    if (connection.host !== '127.0.0.1' || connection.port !== 27018 || !/_test$/.test(connection.name)) throw new Error('Local test DB only');
    await Organization.collection.insertOne({ _id: org, name: 'Board Motors', slug: `board-${org}`, status: 'active', metadata: {} } as any);
    const user = (_id: any, name: string, email: string, role: string, extra: Record<string, unknown> = {}) => ({ _id, name, email, password: 'x', role, organizationId: org, isActive: true, ...extra });
    await User.collection.insertMany([
      user(ids.anaUser, 'Ana Seller', 'ana@p95.test', 'employee', { personalInfo: { jobTitle: 'Sales Representative' } }),
      user(ids.benUser, 'Ben Online', 'ben@p95.test', 'employee'),
      user(ids.empUser, 'Eve Employee', 'eve@p95.test', 'employee'),
      user(ids.bossUser, 'Boss Main', 'boss@p95.test', 'admin'),
      user(ids.orgManagerUser, 'Oscar Manager', 'oscar@p95.test', 'employee', { organizationRole: 'manager' }),
    ] as any[]);
    const crm = (_id: any, fullName: string, email: string, role: string, extra: Record<string, unknown> = {}) => ({ _id, organizationId: org, fullName, username: `u-${_id}`, email, password: 'x', role, isActive: true, isOffboarded: false, isSystem: false, ...extra });
    await CrmUser.collection.insertMany([
      crm(ids.anaCrm, 'Ana Seller', 'ana@p95.test', 'employee'),
      crm(ids.benCrm, 'Ben Online', 'Ben@P95.test', 'employee', { department: 'Online Sales' }),
      crm(ids.miaCrm, 'Mia Manager', 'mia@p95.test', 'manager'),
      crm(ids.admCrm, 'Ada Admin', 'ada@p95.test', 'admin'),
      crm(ids.empCrm, 'Eve Employee', 'eve@p95.test', 'employee'),
      crm(ids.bossCrm, 'Boss Main', 'boss@p95.test', 'employee'),
      crm(ids.goneCrm, 'Gil Gone', 'gil@p95.test', 'employee', { isActive: false, isOffboarded: true }),
      crm(ids.quietCrm, 'Quinn Quiet', 'quinn@p95.test', 'employee', { isActive: false, isOffboarded: true }),
      crm(ids.sysCrm, 'System Bot', 'system@p95.test', 'admin', { isSystem: true }),
    ] as any[]);
    for (const who of ['admCrm', 'miaCrm', 'empCrm', 'bossCrm']) tokens[who] = generateCrmToken(String((ids as any)[who]));
    await CrmLocation.collection.insertMany([
      { organizationId: ORG, code: 'orem', name: 'Action Auto - Orem', aliasKeys: ['orem'], status: 'active', createdBy: String(ids.admCrm), updatedBy: String(ids.admCrm), createdAt: new Date(), updatedAt: new Date() },
      { organizationId: ORG, code: 'lehi', name: 'Action Auto - Lehi', aliasKeys: ['lehi'], status: 'active', createdBy: String(ids.admCrm), updatedBy: String(ids.admCrm), createdAt: new Date(), updatedAt: new Date() },
    ] as any[]);
    await CrmBookingSettings.collection.insertOne({ organizationId: ORG, stores: [{ code: 'orem', address: '273 S State St, Orem, UT', hours: [] }, { code: 'lehi', address: '170 W State St, Lehi, UT', hours: [] }], slotMinutes: 30, daysAhead: 14, minNoticeMinutes: 60 } as any);
    await DealershipPhoneNumber.collection.insertOne({ organizationId: org, number: '+18015550960', label: 'Lehi line', kind: 'location', location: 'Lehi', department: '', createdBy: ids.admCrm, updatedBy: ids.admCrm, createdAt: new Date(), updatedAt: new Date() } as any);
    await LeaderboardAccess.collection.insertOne({ organizationId: ORG, principalId: String(ids.empCrm), principalKind: 'crm', allowed: true } as any);

    await Lead.collection.insertMany([
      lead(leads.l1, { assignedTo: ids.anaUser, location: 'Action Auto - Orem', status: 'Sold', splitRep: { userId: ids.benUser, name: 'Ben Online', markedAt: mst('2026-12-02T09:00:00') }, statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-12-02T15:00:00'), changedBy: ids.anaUser }] }),
      lead(leads.l2, { assignedTo: ids.benUser, location: 'Lehi', status: 'In Finance', statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-11-20T15:00:00') }, { from: 'Sold', to: 'In Finance', changedAt: mst('2026-12-02T15:00:00') }] }),
      lead(leads.l3, { assignedTo: ids.anaUser, location: 'OREM', status: 'Contacted', statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-12-01T15:00:00') }, { from: 'Sold', to: 'Contacted', changedAt: mst('2026-12-02T10:00:00') }] }),
      lead(leads.l4, { assignedTo: ids.anaUser, location: 'Somewhere Else', status: 'New' }),
      lead(leads.l5, { assignedTo: ids.anaUser, location: 'Orem', source: 'Demo', phone: '+18015550142' }),
      lead(leads.l6, { assignedTo: ids.anaUser, location: 'Orem', combinedInto: { leadId: leads.l1, at: mst('2026-12-01T12:00:00'), previousStatus: 'New' } }),
      lead(leads.l7, { assignedTo: ids.anaUser, location: 'Orem', status: 'Not a Lead' }),
      lead(leads.l8, { assignedTo: ids.benUser, location: 'Action Auto - Lehi', status: 'Sold', statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-12-01T15:00:00') }, { from: 'Sold', to: 'In Finance', changedAt: mst('2026-12-01T16:00:00') }, { from: 'In Finance', to: 'Sold', changedAt: mst('2026-12-02T16:00:00') }] }),
      lead(oid(), { assignedTo: ids.anaUser, location: 'Orem', createdAt: mst('2026-11-20T09:00:00') }),
    ] as any[]);

    await SmsCampaignRecipient.collection.insertOne({ organizationId: ORG, campaignId: oid(), phone: '+18015550003', providerMessageId: 'camp-1', sentAt: mst('2026-12-01T09:59:00'), status: 'sent', createdAt: new Date() } as any);
    await CommunicationMessage.collection.insertMany([
      text({ leadId: leads.l1, sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' } }),
      text({ leadId: leads.l1, sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' } }),
      text({ leadId: leads.l6, sentBy: { userId: ids.anaUser, name: 'Ana Seller' } }),
      text({ leadId: leads.l6, sentBy: { userId: String(ids.miaCrm), name: 'Mia Manager' } }),
      text({ leadId: null, to: '+18015557777', sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' } }),
      text({ leadId: leads.l4, status: 'failed', sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' } }),
      text({ leadId: leads.l3, providerMessageId: 'camp-1', sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' } }),
      text({ leadId: leads.l3, sentBy: { userId: 'ai-agent', name: 'Anna' } }),
      text({ leadId: leads.l2, sentBy: { userId: 'system', name: 'Suprah' } }),
      text({ leadId: leads.l2, sentBy: { userId: 'automation', name: 'Automation' } }),
      text({ leadId: leads.l4, sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' }, createdAt: mst('2026-11-20T10:00:00') }),
      text({ leadId: null, from: '+18015550960', to: '+18015558888', sentBy: { userId: String(ids.benCrm), name: 'Ben Online' } }),
      text({ leadId: leads.l4, from: '+18015550960', sentBy: { userId: String(ids.anaCrm), name: 'Ana Seller' } }),
    ] as any[]);
    await WebChatMessage.collection.insertOne({ organizationId: ORG, sessionId: oid(), leadId: leads.l1, direction: 'outbound', body: 'Hi there', sentBy: { userId: String(ids.benCrm), name: 'Ben Online' }, createdAt: mst('2026-12-01T10:30:00') } as any);
    await LeadHandlingEvent.collection.insertOne({ organizationId: ORG, leadId: leads.l8, action: 'email_sent', channel: 'email', actor: { userId: String(ids.benUser), name: 'Ben Online' }, at: mst('2026-12-01T11:30:00') } as any);

    await CallLog.collection.insertMany([
      call({ direction: 'inbound', answeredBy: { userId: String(ids.anaCrm), name: 'Ana Seller' }, answeredAt: mst('2026-12-01T11:00:05'), locationCode: 'orem' }),
      call({ direction: 'inbound', answeredBy: { userId: String(ids.anaCrm), name: 'Ana Seller' }, answeredAt: null, status: 'missed', locationCode: 'orem' }),
      call({ direction: 'inbound', answeredAt: mst('2026-12-01T11:10:05'), locationCode: 'lehi' }),
      call({ placedBy: { userId: String(ids.benCrm), name: 'Ben Online' }, leadId: leads.l8 }),
      call({ placedBy: { userId: String(ids.benCrm), name: 'Ben Online' }, leadId: leads.l4, status: 'canceled' }),
      call({ placedBy: { userId: String(ids.goneCrm), name: 'Gil Gone' }, locationCode: 'orem' }),
      call({ placedBy: { userId: String(ids.anaCrm), name: 'Ana Seller' }, createdAt: mst('2026-11-20T11:00:00') }),
    ] as any[]);

    await Appointment.collection.insertOne({ _id: appointmentId, organizationId: ORG, title: 'Test drive', entryType: 'appointment', status: 'completed', startTime: mst('2026-11-30T10:00:00'), endTime: mst('2026-11-30T11:00:00'), createdBy: ids.admCrm, createdByModel: 'CrmUser', salesperson: { crmUserId: ids.miaCrm, name: 'Mia Manager' }, location: 'Action Auto - Lehi', leadId: leads.l8, createdAt: mst('2026-11-29T10:00:00') } as any);
    const feedback = (fields: Record<string, unknown>) => ({ organizationId: ORG, channel: 'sms', source: 'appointment', contact: { name: 'Pat', phone: '+18015550001', email: '' }, tokenHash: `t-${oid()}`, status: 'requested', rating: null, comment: '', answeredAt: null, expiresAt: new Date('2027-01-01'), ...fields });
    await CustomerFeedback.collection.insertMany([
      feedback({ appointmentId, leadId: leads.l8, createdAt: mst('2026-12-01T12:00:00') }),
      feedback({ leadId: leads.l1, createdAt: mst('2026-12-01T12:30:00'), status: 'answered', rating: 5, answeredAt: mst('2026-12-02T09:00:00') }),
      feedback({ leadId: leads.l4, createdAt: mst('2026-11-20T12:00:00'), status: 'answered', rating: 3, answeredAt: mst('2026-12-01T13:00:00') }),
    ] as any[]);
  });

  afterAll(async () => {
    const connection = mongoose.connection;
    if (connection.host === '127.0.0.1' && connection.port === 27018 && /_test$/.test(connection.name)) await connection.dropDatabase();
  });

  beforeEach(() => clearBoardCache());

  it('builds all 11 periods in the saved time zone', () => {
    const p = (period: string, tz = 'America/Denver', now = NOW) => resolveBoardPeriod({ period }, tz, now);
    expect(p('today')).toMatchObject({ from: '2026-12-03', to: '2026-12-03', days: 1 });
    expect(p('today').start.toISOString()).toBe('2026-12-03T07:00:00.000Z');
    expect(p('today').end.toISOString()).toBe('2026-12-04T07:00:00.000Z');
    expect(p('yesterday')).toMatchObject({ from: '2026-12-02', to: '2026-12-02' });
    expect(p('week_to_date')).toMatchObject({ from: '2026-11-30', to: '2026-12-03', label: 'Week to Date (Nov 30, 2026 - Dec 3, 2026)' });
    expect(p('last_week')).toMatchObject({ from: '2026-11-23', to: '2026-11-29', days: 7 });
    expect(p('month_to_date')).toMatchObject({ from: '2026-12-01', to: '2026-12-03' });
    expect(p('last_30_days')).toMatchObject({ from: '2026-11-04', to: '2026-12-03', days: 30 });
    expect(p('last_month')).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(p('year_to_date')).toMatchObject({ from: '2026-01-01', to: '2026-12-03' });
    expect(p('last_year')).toMatchObject({ from: '2025-01-01', to: '2025-12-31', days: 365 });
    expect(p('last_12_months')).toMatchObject({ from: '2025-12-04', to: '2026-12-03', days: 365 });
    expect(p('today', 'Asia/Manila')).toMatchObject({ from: '2026-12-04', timezone: 'Asia/Manila' });
    expect(p('today', 'Asia/Manila').start.toISOString()).toBe('2026-12-03T16:00:00.000Z');
    const dst = new Date('2026-03-09T18:00:00.000Z');
    expect(p('week_to_date', 'America/Denver', dst).start.toISOString()).toBe('2026-03-09T06:00:00.000Z');
    const lastWeek = p('last_week', 'America/Denver', dst);
    expect(lastWeek.start.toISOString()).toBe('2026-03-02T07:00:00.000Z');
    expect(lastWeek.end.toISOString()).toBe('2026-03-09T06:00:00.000Z');
    const fallBack = p('today', 'America/Denver', new Date('2026-11-01T18:00:00.000Z'));
    expect(fallBack.start.toISOString()).toBe('2026-11-01T06:00:00.000Z');
    expect(fallBack.end.toISOString()).toBe('2026-11-02T07:00:00.000Z');
    const afterFallBack = p('last_week', 'America/Denver', new Date('2026-11-02T19:00:00.000Z'));
    expect(afterFallBack.start.toISOString()).toBe('2026-10-26T06:00:00.000Z');
    expect(afterFallBack.end.toISOString()).toBe('2026-11-02T07:00:00.000Z');
    expect(p('last_year', 'America/Denver', new Date('2025-03-01T19:00:00.000Z'))).toMatchObject({ from: '2024-01-01', to: '2024-12-31', days: 366 });
    const springAtMidnight = new Date('2026-03-29T10:00:00.000Z');
    expect(p('today', 'Asia/Beirut', springAtMidnight).start.toISOString()).toBe('2026-03-28T22:00:00.000Z');
    expect(p('yesterday', 'Asia/Beirut', springAtMidnight).end.toISOString()).toBe('2026-03-28T22:00:00.000Z');
    expect(() => resolveBoardPeriod({ period: 'custom', from: '2026-11-01', to: '2026-12-04' }, 'America/Denver', NOW)).toThrow('future');
    expect(() => resolveBoardPeriod({ period: 'custom', from: '2026-12-02', to: '2026-12-01' }, 'America/Denver', NOW)).toThrow('before');
    expect(() => resolveBoardPeriod({ period: 'custom', from: '2025-01-01', to: '2026-12-01' }, 'America/Denver', NOW)).toThrow('one year');
    expect(() => resolveBoardPeriod({ period: 'custom', from: '2026-02-30', to: '2026-03-01' }, 'America/Denver', NOW)).toThrow('Pick a start and end date');
    expect(() => resolveBoardPeriod({ period: 'forever' }, 'America/Denver', NOW)).toThrow('Unknown period');
    expect(resolveBoardPeriod({ period: 'custom', from: '2026-12-01', to: '2026-12-03' }, 'America/Denver', NOW)).toMatchObject({ days: 3 });
  });

  it('lets admins and managers in, by CRM role or main-site role, and ignores old grants', async () => {
    const role = async (id: mongoose.Types.ObjectId) => leaderboardRole(await leaderboardViewer(String(id), ORG));
    expect(await role(ids.admCrm)).toEqual({ view: true, edit: true });
    expect(await role(ids.miaCrm)).toEqual({ view: true, edit: false });
    expect(await role(ids.empCrm)).toEqual({ view: false, edit: false });
    expect(await role(ids.bossCrm)).toEqual({ view: true, edit: true });
    expect(await role(ids.orgManagerUser)).toEqual({ view: true, edit: false });
    expect(await role(ids.benUser)).toEqual({ view: false, edit: false });
    const denied = await request(app).get('/api/analytics/leaderboard/employees').set(as('empCrm'));
    expect(denied.status).toBe(403);
    expect(denied.body.message).toBe('The Leaderboard is for managers and admins.');
    const access = await request(app).get('/api/analytics/access').set(as('miaCrm')).expect(200);
    expect(access.body.data).toMatchObject({ canView: true, canEditSettings: false });
  });

  it('keeps one shared setting that only admins can change', async () => {
    const defaults = await getBoardSettings(ORG);
    expect(defaults.timezone).toBe('America/Denver');
    expect(defaults.columns).toEqual({ employees: ['total_conversations', 'review_invites', 'total_reviews', 'cars_sold'], locations: ['new_leads', 'review_invites', 'total_reviews', 'cars_sold'] });
    expect(defaults.catalog.some((metric) => metric.key === 'first_response_time' || metric.group === 'Payments')).toBe(false);
    const managerTry = await request(app).put('/api/analytics/leaderboard/settings').set(as('miaCrm')).send({ timezone: 'Asia/Manila' });
    expect(managerTry.status).toBe(403);
    const actor = { id: String(ids.admCrm), kind: 'crm' as const, name: 'Ada Admin' };
    await expect(saveBoardSettings(ORG, { columns: { employees: ['nope'] } }, actor)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveBoardSettings(ORG, { columns: { employees: ['new_leads'] } }, actor)).rejects.toMatchObject({ statusCode: 400, message: "New Leads can't be shown on the Employees tab" });
    await expect(saveBoardSettings(ORG, { columns: { locations: [] } }, actor)).rejects.toMatchObject({ statusCode: 400, message: 'Keep at least one metric on each tab' });
    await expect(saveBoardSettings(ORG, { columns: { employees: ['first_response_time'] } }, actor)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveBoardSettings(ORG, { timezone: 'Mars/Base' }, actor)).rejects.toMatchObject({ statusCode: 400, message: 'Pick a time zone from the list' });
    const saved = await request(app).put('/api/analytics/leaderboard/settings').set(as('admCrm')).send({ timezone: 'Asia/Manila', columns: { employees: ['calls_made', 'total_conversations'] } }).expect(200);
    expect(saved.body.data).toMatchObject({ timezone: 'Asia/Manila', columns: { employees: ['calls_made', 'total_conversations'], locations: ['new_leads', 'review_invites', 'total_reviews', 'cars_sold'] }, updatedBy: { name: 'Ada Admin' } });
    await saveBoardSettings(ORG, { columns: { locations: ['new_leads'] } }, actor);
    const both = await getBoardSettings(ORG);
    expect(both).toMatchObject({ timezone: 'Asia/Manila', columns: { employees: ['calls_made', 'total_conversations'], locations: ['new_leads'] } });
    const seen = await request(app).get('/api/analytics/leaderboard/settings').set(as('miaCrm')).expect(200);
    expect(seen.body.data.columns.employees).toEqual(['calls_made', 'total_conversations']);
    await LeaderboardSettings.collection.deleteMany({ organizationId: org });
  });

  it('counts each metric for every employee, with job titles and former staff only when they did something', async () => {
    const board = await buildBoard(ORG, 'employees', { period: 'week_to_date', metrics: 'total_conversations,calls_answered,calls_made,review_invites,total_reviews,average_review_rating,cars_sold' }, NOW);
    const byName = new Map(board.rows.map((row) => [row.name, row]));
    expect(byName.get('Ana Seller')).toMatchObject({ subtitle: 'Sales Representative', values: { total_conversations: 3, calls_answered: 1, calls_made: 0, review_invites: 1, total_reviews: 2, average_review_rating: 4, cars_sold: 0.5 } });
    expect(byName.get('Ben Online')).toMatchObject({ subtitle: 'Online Sales', values: { total_conversations: 3, calls_answered: 0, calls_made: 2, review_invites: 0, total_reviews: 0, average_review_rating: null, cars_sold: 1.5 } });
    expect(byName.get('Gil Gone')).toMatchObject({ former: true, subtitle: 'Former team member', values: { calls_made: 1 } });
    expect(byName.has('Quinn Quiet')).toBe(false);
    expect(byName.has('System Bot')).toBe(false);
    expect(byName.get('Mia Manager')).toMatchObject({ values: { total_conversations: 1, review_invites: 1, cars_sold: 0 } });
    expect(board.totals).toMatchObject({ total_conversations: 5, calls_answered: 1, calls_made: 3, review_invites: 2, total_reviews: 2, average_review_rating: 4, cars_sold: 2 });
    expect(board.period).toMatchObject({ from: '2026-11-30', to: '2026-12-03', timezone: 'America/Denver' });
    await expect(buildBoard(ORG, 'employees', { period: 'week_to_date', metrics: 'new_leads' }, NOW)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('counts each metric for every store, with addresses and an Unknown Location row', async () => {
    const board = await buildBoard(ORG, 'locations', { period: 'week_to_date', metrics: 'new_leads,total_conversations,calls_answered,calls_made,review_invites,total_reviews,average_review_rating,cars_sold' }, NOW);
    const byName = new Map(board.rows.map((row) => [row.name, row]));
    expect(board.rows.map((row) => row.name)).toEqual(['Action Auto - Lehi', 'Action Auto - Orem']);
    expect(byName.get('Action Auto - Orem')).toMatchObject({ subtitle: '273 S State St, Orem, UT', values: { new_leads: 2, total_conversations: 1, calls_answered: 1, calls_made: 1, review_invites: 1, total_reviews: 1, average_review_rating: 5, cars_sold: 1 } });
    expect(byName.get('Action Auto - Lehi')).toMatchObject({ subtitle: '170 W State St, Lehi, UT', values: { new_leads: 2, total_conversations: 3, calls_answered: 1, calls_made: 1, review_invites: 1, total_reviews: 0, average_review_rating: null, cars_sold: 1 } });
    expect(board.unknown?.values).toMatchObject({ new_leads: 1, total_conversations: 1, calls_answered: 0, calls_made: 1, total_reviews: 1, average_review_rating: 3 });
    expect(board.totals).toMatchObject({ new_leads: 5, total_conversations: 5, calls_answered: 2, calls_made: 3, review_invites: 2, total_reviews: 2, average_review_rating: 4, cars_sold: 2 });
  });

  it('reuses a loaded group for repeat requests until the cache is cleared', async () => {
    const spy = jest.spyOn(CallLog, 'aggregate');
    try {
      const first = await buildBoard(ORG, 'employees', { period: 'week_to_date', metrics: 'calls_made' }, NOW);
      const second = await buildBoard(ORG, 'locations', { period: 'week_to_date', metrics: 'calls_answered,calls_made' }, NOW);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(first.totals.calls_made).toBe(3);
      expect(second.totals.calls_answered).toBe(2);
      await buildBoard(ORG, 'employees', { period: 'yesterday', metrics: 'calls_made' }, NOW);
      expect(spy).toHaveBeenCalledTimes(2);
      clearBoardCache(ORG);
      await buildBoard(ORG, 'employees', { period: 'week_to_date', metrics: 'calls_made' }, NOW);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('shows the Unknown Location row when its only value is a rating, so the totals can be matched', async () => {
    const ratingsOnly = await buildBoard(ORG, 'locations', { period: 'week_to_date', metrics: 'average_review_rating' }, NOW);
    expect(ratingsOnly.unknown?.values).toEqual({ average_review_rating: 3 });
    expect(ratingsOnly.totals.average_review_rating).toBe(4);
  });

  it('serves the boards over HTTP for a manager with the saved columns', async () => {
    const res = await request(app).get('/api/analytics/leaderboard/locations?period=week_to_date').set(as('miaCrm')).expect(200);
    expect(res.body.data.metrics).toEqual(['new_leads', 'review_invites', 'total_reviews', 'cars_sold']);
    expect(res.body.data.rows).toHaveLength(2);
    const bad = await request(app).get('/api/analytics/leaderboard/employees?period=custom&from=2026-12-02&to=2026-12-01').set(as('miaCrm'));
    expect(bad.status).toBe(400);
  });

  it('keeps cars sold and review invites with the saved seller after a hand-off, and never credits the online rep', async () => {
    const reconUser = oid();
    const onlineUser = oid();
    const handedOff = oid();
    const splitSaved = oid();
    const legacy = oid();
    const reopened = oid();
    const soldAt = mst('2026-10-14T15:00:00');
    const savedAt = mst('2026-10-14T15:00:01');
    await User.collection.insertMany([
      { _id: reconUser, name: 'Rex Recon', email: 'rex@p95.test', password: 'x', role: 'employee', organizationId: org, isActive: true },
      { _id: onlineUser, name: 'Ola Online', email: 'ola@p95.test', password: 'x', role: 'employee', organizationId: org, isActive: true },
    ] as any[]);
    await Lead.collection.insertMany([
      lead(handedOff, { assignedTo: reconUser, onlineRep: onlineUser, location: 'Orem', status: 'Sold', soldCredit: { sellerId: ids.anaUser, partnerId: null, savedAt }, statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: ids.anaUser }] }),
      lead(splitSaved, { assignedTo: reconUser, location: 'Lehi', status: 'In Finance', soldCredit: { sellerId: ids.anaUser, partnerId: ids.benUser, savedAt }, statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }, { from: 'Sold', to: 'In Finance', changedAt: mst('2026-10-14T16:00:00') }] }),
      lead(legacy, { assignedTo: ids.benUser, onlineRep: onlineUser, location: 'Lehi', status: 'Sold', statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt }] }),
      lead(reopened, { assignedTo: ids.benUser, location: 'Orem', status: 'Contacted', soldCredit: { sellerId: ids.anaUser, partnerId: null, savedAt } }),
    ] as any[]);
    const invite = (leadId: mongoose.Types.ObjectId) => ({ organizationId: ORG, channel: 'sms', source: 'appointment', contact: { name: 'Pat', phone: '+18015550001', email: '' }, tokenHash: `t-${oid()}`, status: 'requested', rating: null, comment: '', answeredAt: null, expiresAt: new Date('2027-01-01'), leadId, createdAt: mst('2026-10-14T17:00:00') });
    const invites = await CustomerFeedback.collection.insertMany([invite(handedOff), invite(legacy), invite(reopened)] as any[]);
    try {
      clearBoardCache(ORG);
      const board = await buildBoard(ORG, 'employees', { period: 'custom', from: '2026-10-14', to: '2026-10-14', metrics: 'review_invites,cars_sold' }, NOW);
      const byName = new Map(board.rows.map((row) => [row.name, row]));
      expect(byName.get('Ana Seller')?.values).toMatchObject({ review_invites: 1, cars_sold: 1.5 });
      expect(byName.get('Ben Online')?.values).toMatchObject({ review_invites: 2, cars_sold: 1.5 });
      for (const name of ['Rex Recon', 'Ola Online']) {
        expect(byName.get(name)?.values.cars_sold ?? 0).toBe(0);
        expect(byName.get(name)?.values.review_invites ?? 0).toBe(0);
      }
      expect(board.totals).toMatchObject({ review_invites: 3, cars_sold: 3 });
      const stores = await buildBoard(ORG, 'locations', { period: 'custom', from: '2026-10-14', to: '2026-10-14', metrics: 'cars_sold' }, NOW);
      expect(stores.totals).toMatchObject({ cars_sold: 3 });
    } finally {
      await Lead.collection.deleteMany({ _id: { $in: [handedOff, splitSaved, legacy, reopened] } });
      await CustomerFeedback.collection.deleteMany({ _id: { $in: Object.values(invites.insertedIds) } });
      await User.collection.deleteMany({ _id: { $in: [reconUser, onlineUser] } });
      clearBoardCache(ORG);
    }
  });

  it('gives no car to an online rep who marks their own lead Sold, and keeps review invites off a hand-off when no seller was saved', async () => {
    const reconUser = oid();
    const onlineUser = oid();
    const onlineCrm = oid();
    const soldByMain = oid();
    const soldByCrm = oid();
    const emptySeller = oid();
    const soldAt = mst('2026-10-15T15:00:00');
    const emptyCredit = { sellerId: null, partnerId: null, savedAt: mst('2026-10-15T15:00:01') };
    await User.collection.insertMany([
      { _id: reconUser, name: 'Rex Recon', email: 'rex@p95.test', password: 'x', role: 'employee', organizationId: org, isActive: true },
      { _id: onlineUser, name: 'Ola Online', email: 'ola@p95.test', password: 'x', role: 'employee', organizationId: org, isActive: true },
    ] as any[]);
    await CrmUser.collection.insertOne({ _id: onlineCrm, organizationId: org, fullName: 'Ola Online', username: `u-${onlineCrm}`, email: 'ola@p95.test', password: 'x', role: 'employee', department: 'OnlineTeam', isActive: true, isOffboarded: false, isSystem: false } as any);
    await Lead.collection.insertMany([
      lead(soldByMain, { onlineRep: onlineUser, location: 'Orem', status: 'Sold', soldCredit: emptyCredit, statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: onlineUser }] }),
      lead(soldByCrm, { onlineRep: onlineUser, location: 'Orem', status: 'Sold', soldCredit: emptyCredit, statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: onlineCrm }] }),
      lead(emptySeller, { assignedTo: reconUser, onlineRep: onlineUser, location: 'Lehi', status: 'Sold', soldCredit: emptyCredit, statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: ids.anaUser }] }),
    ] as any[]);
    const invite = await CustomerFeedback.collection.insertOne({ organizationId: ORG, channel: 'sms', source: 'appointment', contact: { name: 'Pat', phone: '+18015550001', email: '' }, tokenHash: `t-${oid()}`, status: 'requested', rating: null, comment: '', answeredAt: null, expiresAt: new Date('2027-01-01'), leadId: emptySeller, createdAt: mst('2026-10-15T17:00:00') } as any);
    try {
      clearBoardCache(ORG);
      const board = await buildBoard(ORG, 'employees', { period: 'custom', from: '2026-10-15', to: '2026-10-15', metrics: 'review_invites,cars_sold' }, NOW);
      const byName = new Map(board.rows.map((row) => [row.name, row]));
      expect(byName.get('Ana Seller')?.values).toMatchObject({ cars_sold: 1 });
      for (const name of ['Rex Recon', 'Ola Online']) {
        expect(byName.get(name)?.values.cars_sold ?? 0).toBe(0);
        expect(byName.get(name)?.values.review_invites ?? 0).toBe(0);
      }
      expect(board.totals).toMatchObject({ review_invites: 0, cars_sold: 1 });
      const stores = await buildBoard(ORG, 'locations', { period: 'custom', from: '2026-10-15', to: '2026-10-15', metrics: 'review_invites,cars_sold' }, NOW);
      expect(stores.totals).toMatchObject({ review_invites: 1, cars_sold: 3 });
    } finally {
      await Lead.collection.deleteMany({ _id: { $in: [soldByMain, soldByCrm, emptySeller] } });
      await CustomerFeedback.collection.deleteOne({ _id: invite.insertedId });
      await User.collection.deleteMany({ _id: { $in: [reconUser, onlineUser] } });
      await CrmUser.collection.deleteOne({ _id: onlineCrm });
      clearBoardCache(ORG);
    }
  });
});
