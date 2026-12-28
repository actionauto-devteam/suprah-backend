import mongoose from 'mongoose';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import Appointment from '../src/models/Appointment.model';
import Customer from '../src/models/Customer.model';
import CustomerPurchase from '../src/models/CustomerPurchase.model';
import WebChatMessage from '../src/models/WebChatMessage.model';
import UserActivity from '../src/models/UserActivity.model';
import { CallLog, CommunicationMessage } from '../src/models/communication.model';
import { UserBadge } from '../src/models/Badge.model';
import {
  awardBadges,
  badgesByKey,
  buildCheckpoints,
  buildEntries,
  buildByAction,
  buildFeed,
  buildRecords,
  EVENT_SCORES,
  buildTrend,
  clearLeaderboardCache,
  companyWallTimeUtc,
  kpisByPerson,
  loadPeriodData,
  previousPeriod,
  resolvePeriod,
  teamTotals,
} from '../src/services/leaderboardStats.service';
import {
  canViewLeaderboard,
  leaderboardViewer,
  listLeaderboardStaff,
  setLeaderboardAccess,
} from '../src/services/leaderboardAccess.service';

const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const anaCrm = new mongoose.Types.ObjectId();
const anaMain = new mongoose.Types.ObjectId();
const benMain = new mongoose.Types.ObjectId();
const caraCrm = new mongoose.Types.ObjectId();
const danCrm = new mongoose.Types.ObjectId();
const eveCrm = new mongoose.Types.ObjectId();
const lead1 = new mongoose.Types.ObjectId();
const lead2 = new mongoose.Types.ObjectId();
const lead3 = new mongoose.Types.ObjectId();
const conversation = new mongoose.Types.ObjectId();
const chatSession = new mongoose.Types.ObjectId();
const NOW = new Date('2026-11-16T15:00:00.000Z');
const mst = (wall: string) => new Date(`${wall}-07:00`);

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error: any) {
    return { status: error?.statusCode ?? error?.status, message: String(error?.message || '') };
  }
  return null;
}

describe('Real-DB: Leaderboard numbers from real records (local test DB only)', () => {
  beforeAll(async () => {
    const connection = mongoose.connection;
    if (connection.host !== '127.0.0.1' || connection.port !== 27018 || !/_test$/.test(connection.name)) throw new Error('Local test DB only');
    const crm = (id: mongoose.Types.ObjectId, fullName: string, email: string, role: string, extra: Record<string, unknown> = {}) => ({
      _id: id, organizationId: orgId, fullName, username: fullName.split(' ')[0].toLowerCase(), email, password: 'x', role, isActive: true, isOffboarded: false, isSystem: false, ...extra,
    });
    await CrmUser.collection.insertMany([
      crm(anaCrm, 'Ana Caller', 'ana@p55.test', 'employee'),
      crm(caraCrm, 'Cara Admin', 'cara@p55.test', 'admin'),
      crm(danCrm, 'Dan Gone', 'dan@p55.test', 'employee', { isOffboarded: true }),
      crm(eveCrm, 'Eve Viewer', 'eve@p55.test', 'manager'),
    ] as any[]);
    await User.collection.insertMany([
      { _id: anaMain, name: 'Ana Caller', email: 'ana@p55.test', organizationId: orgId, role: 'employee', isActive: true },
      { _id: benMain, name: 'Ben Main', email: 'ben@p55.test', organizationId: orgId, role: 'employee', isActive: true },
    ] as any[]);

    await Lead.collection.insertMany([
      { _id: lead1, organizationId: orgId, firstName: 'Lou', lastName: 'One', phone: '+18015550001', source: 'Website', status: 'Sold', assignedTo: anaMain, createdAt: mst('2026-11-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-11-10T16:00:00'), changedBy: anaCrm }] },
      { _id: lead2, organizationId: orgId, firstName: 'Liz', lastName: 'Two', phone: '+18015550002', source: 'Website', status: 'New', assignedTo: anaCrm, createdAt: mst('2026-11-10T08:00:00') },
      { _id: lead3, organizationId: orgId, firstName: 'Lee', lastName: 'Three', phone: '+18015550003', source: 'Website', status: 'New', assignedTo: benMain, createdAt: mst('2026-11-10T09:00:00') },
      { organizationId: orgId, firstName: 'Una', lastName: 'Assigned', phone: '+18015550004', source: 'Website', status: 'New', createdAt: mst('2026-11-10T10:00:00') },
      { organizationId: orgId, firstName: 'Dup', lastName: 'Combined', phone: '+18015550005', source: 'Website', status: 'New', createdAt: mst('2026-11-10T10:30:00'), combinedInto: { leadId: lead2, at: mst('2026-11-10T11:00:00'), previousStatus: 'New' } },
    ] as any[]);

    await CallLog.collection.insertMany([
      { orgId, direction: 'outbound', from: '+18015550100', to: '+18015550001', status: 'completed', placedBy: { userId: String(anaCrm), name: 'Ana Caller' }, answeredAt: mst('2026-11-10T11:00:10'), durationSec: 120, leadId: lead1, createdAt: mst('2026-11-10T11:00:00') },
      { orgId, direction: 'outbound', from: '+18015550100', to: '+18015550009', status: 'canceled', placedBy: { userId: String(anaCrm), name: 'Ana Caller' }, createdAt: mst('2026-11-10T13:30:00') },
      { orgId, direction: 'inbound', from: '+18015550002', to: '+18015550100', status: 'completed', answeredBy: { userId: String(anaMain), name: 'Ana Caller' }, answeredAt: mst('2026-11-10T15:00:05'), durationSec: 60, customerName: 'Liz Two', createdAt: mst('2026-11-10T15:00:00') },
      { orgId, direction: 'outbound', from: '+18015550100', to: '+18015550003', status: 'completed', placedBy: { userId: String(benMain), name: 'Ben Main' }, answeredAt: mst('2026-11-10T19:00:10'), durationSec: 30, leadId: lead3, createdAt: mst('2026-11-10T19:00:00') },
      { orgId, direction: 'inbound', from: '+18015550077', to: '+18015550100', status: 'missed', createdAt: mst('2026-11-10T12:30:00') },
      { orgId, direction: 'outbound', from: '+18015550100', to: '+18015550001', status: 'completed', placedBy: { userId: String(anaCrm), name: 'Ana Caller' }, answeredAt: mst('2026-11-09T23:30:10'), durationSec: 40, createdAt: mst('2026-11-09T23:30:00') },
    ] as any[]);

    await CommunicationMessage.collection.insertMany([
      { orgId, conversationId: conversation, leadId: lead1, direction: 'inbound', body: 'Is it available?', from: '+18015550001', to: '+18015550100', status: 'received', createdAt: mst('2026-11-10T09:00:00') },
      { orgId, conversationId: conversation, leadId: lead1, direction: 'outbound', body: 'AI reply', from: '+18015550100', to: '+18015550001', status: 'delivered', sentBy: { userId: 'ai-agent', name: 'Suprah AI' }, createdAt: mst('2026-11-10T09:01:00') },
      { orgId, conversationId: conversation, leadId: lead1, direction: 'outbound', body: 'Yes it is', from: '+18015550100', to: '+18015550001', status: 'delivered', sentBy: { userId: String(anaCrm), name: 'Ana Caller' }, createdAt: mst('2026-11-10T09:10:00') },
      { orgId, conversationId: conversation, leadId: lead1, direction: 'outbound', body: 'Failed one', from: '+18015550100', to: '+18015550001', status: 'failed', sentBy: { userId: String(anaCrm), name: 'Ana Caller' }, createdAt: mst('2026-11-10T09:20:00') },
    ] as any[]);

    await WebChatMessage.collection.insertMany([
      { organizationId: ORG, sessionId: chatSession, leadId: lead3, direction: 'inbound', body: 'Hello', createdAt: mst('2026-11-10T10:00:00') },
      { organizationId: ORG, sessionId: chatSession, leadId: lead3, direction: 'outbound', body: 'Hi there', sentBy: { userId: String(benMain), name: 'Ben Main' }, createdAt: mst('2026-11-10T10:05:00') },
    ] as any[]);

    await UserActivity.collection.insertOne({ userId: caraCrm, organizationId: orgId, type: 'other', title: 'Lead Replied', metadata: { leadId: String(lead2) }, createdAt: mst('2026-11-10T14:00:00') } as any);

    await Appointment.collection.insertMany([
      { organizationId: ORG, title: 'Test drive', entryType: 'appointment', status: 'scheduled', startTime: mst('2026-11-12T10:00:00'), endTime: mst('2026-11-12T11:00:00'), createdBy: anaCrm, createdByModel: 'CrmUser', salesperson: { userId: benMain, crmUserId: null, name: 'Ben Main' }, leadId: lead3, createdAt: mst('2026-11-10T10:10:00') },
      { organizationId: ORG, title: 'Team lunch', entryType: 'event', status: 'scheduled', startTime: mst('2026-11-12T12:00:00'), endTime: mst('2026-11-12T13:00:00'), createdBy: anaCrm, createdByModel: 'CrmUser', createdAt: mst('2026-11-10T10:20:00') },
      { organizationId: ORG, title: 'Cancelled drive', entryType: 'appointment', status: 'cancelled', startTime: mst('2026-11-12T14:00:00'), endTime: mst('2026-11-12T15:00:00'), createdBy: anaCrm, createdByModel: 'CrmUser', createdAt: mst('2026-11-10T10:30:00') },
    ] as any[]);

    await CustomerPurchase.collection.insertOne({ organizationId: ORG, leadId: lead1, vehicle: { label: '2022 Honda Civic' }, soldAt: mst('2026-11-10T17:00:00'), salespersonId: anaMain, salespersonName: 'Ana Caller', source: 'manual', createdBy: { userId: String(caraCrm), name: 'Cara Admin' }, createdAt: mst('2026-11-10T17:05:00') } as any);

    await Customer.collection.insertMany([
      { organizationId: ORG, firstName: 'New', lastName: 'Customer', createdBy: caraCrm, source: 'manual', createdAt: mst('2026-11-10T18:00:00') },
      { organizationId: ORG, firstName: 'Old', lastName: 'Import', createdBy: caraCrm, source: 'import', createdAt: mst('2026-11-10T18:10:00') },
    ] as any[]);
  });

  afterAll(async () => {
    const connection = mongoose.connection;
    if (connection.host === '127.0.0.1' && connection.port === 27018 && /_test$/.test(connection.name)) await connection.dropDatabase();
  });

  beforeEach(() => clearLeaderboardCache());

  it('resolves Denver periods and checkpoint times', () => {
    expect(resolvePeriod({ period: 'today' }, NOW)).toMatchObject({ fromDate: '2026-11-16', toDate: '2026-11-16', singleDay: true });
    expect(resolvePeriod({ period: 'yesterday' }, NOW)).toMatchObject({ fromDate: '2026-11-15', toDate: '2026-11-15' });
    expect(resolvePeriod({ period: 'this_week' }, NOW)).toMatchObject({ fromDate: '2026-11-16', toDate: '2026-11-16' });
    expect(resolvePeriod({ period: 'last_week' }, NOW)).toMatchObject({ fromDate: '2026-11-09', toDate: '2026-11-15', days: 7 });
    expect(resolvePeriod({ period: 'this_month' }, NOW)).toMatchObject({ fromDate: '2026-11-01', toDate: '2026-11-16' });
    expect(resolvePeriod({ period: 'last_month' }, NOW)).toMatchObject({ fromDate: '2026-10-01', toDate: '2026-10-31' });
    expect(resolvePeriod({ periodType: 'weekly' }, NOW).preset).toBe('this_week');
    const today = resolvePeriod({ period: 'today' }, NOW);
    expect(today.start.toISOString()).toBe('2026-11-16T07:00:00.000Z');
    expect(today.end.toISOString()).toBe('2026-11-17T07:00:00.000Z');
    expect(companyWallTimeUtc('2026-11-10', 12).toISOString()).toBe('2026-11-10T19:00:00.000Z');
    expect(companyWallTimeUtc('2026-07-10', 12).toISOString()).toBe('2026-07-10T18:00:00.000Z');
    expect(previousPeriod(resolvePeriod({ period: 'this_week' }, NOW))).toMatchObject({ fromDate: '2026-11-09', toDate: '2026-11-15' });
    expect(() => resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-20' }, NOW)).toThrow('future');
    expect(() => resolvePeriod({ period: 'custom', from: '2026-11-12', to: '2026-11-10' }, NOW)).toThrow('before');
    expect(() => resolvePeriod({ period: 'custom', from: '2024-01-01', to: '2026-11-10' }, NOW)).toThrow('one year');
    expect(() => resolvePeriod({ period: 'forever' }, NOW)).toThrow('Unknown period');
  });

  it('counts calls, messages, leads, sales and customers per person', async () => {
    const period = resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-10' }, NOW);
    const data = await loadPeriodData(ORG, period.start, period.end);
    const byPerson = kpisByPerson(data);
    const ana = byPerson.get('ana@p55.test')!;
    const ben = byPerson.get('ben@p55.test')!;
    const cara = byPerson.get('cara@p55.test')!;

    expect(ana).toMatchObject({
      callsMade: 2, callsAnswered: 1, callsTotal: 3, callsConnected: 1, talkTimeSec: 180,
      textsSent: 1, messagesSent: 1, followUpsSent: 2, leadsCreated: 1, leadsConverted: 1,
      conversionRate: 100, transactionsCompleted: 1, avgResponseTimeMin: 10, responsesCount: 1, leadsContacted: 1,
    });
    expect(ben).toMatchObject({ callsMade: 1, callsTotal: 1, talkTimeSec: 30, chatsSent: 1, messagesSent: 1, avgResponseTimeMin: 5, leadsCreated: 1, appointmentsCompleted: 1 });
    expect(cara).toMatchObject({ emailsSent: 1, messagesSent: 1, onboardingsCompleted: 1, followUpsSent: 0, callsTotal: 0 });
    expect(ana.totalScore).toBeGreaterThan(0);

    const totals = teamTotals(data, byPerson);
    expect(totals).toMatchObject({ callsMade: 3, callsAnswered: 1, callsTotal: 4, missedCalls: 1, incomingCalls: 2, leadsCreated: 3, activeUsers: 3, appointmentsCompleted: 1, transactionsCompleted: 1, onboardingsCompleted: 1, messagesSent: 3 });
  });

  it('gives half a sale to each rep on a split deal, and nothing to a second rep added before the split rule', async () => {
    const splitLead = new mongoose.Types.ObjectId();
    const helperLead = new mongoose.Types.ObjectId();
    const goneLead = new mongoose.Types.ObjectId();
    await Lead.collection.insertMany([
      { _id: goneLead, organizationId: orgId, firstName: 'Gus', lastName: 'Gone', phone: '+18015550013', source: 'Website', status: 'Sold', assignedTo: anaMain, splitRep: { userId: new mongoose.Types.ObjectId(), name: 'Left Company', markedAt: mst('2026-06-10T09:00:00') }, createdAt: mst('2026-06-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-06-10T19:00:00'), changedBy: caraCrm }] },
      { _id: splitLead, organizationId: orgId, firstName: 'Sam', lastName: 'Split', phone: '+18015550011', source: 'Website', status: 'Sold', assignedTo: anaMain, splitRep: { userId: benMain, name: 'Ben Main', markedAt: mst('2026-06-10T09:00:00') }, createdAt: mst('2026-06-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-06-10T16:00:00'), changedBy: anaCrm }] },
      { _id: helperLead, organizationId: orgId, firstName: 'Hal', lastName: 'Helper', phone: '+18015550012', source: 'Website', status: 'Sold', assignedTo: benMain, helperReps: [{ userId: anaMain, name: 'Ana Caller', addedAt: mst('2026-06-01T09:00:00') }], createdAt: mst('2026-06-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: mst('2026-06-10T17:00:00'), changedBy: benMain }] },
    ] as any[]);
    const purchase = await CustomerPurchase.collection.insertOne({ organizationId: ORG, leadId: splitLead, vehicle: { label: '2021 Ford F-150' }, soldAt: mst('2026-06-10T18:00:00'), salespersonId: anaMain, salespersonName: 'Ana Caller', source: 'manual', createdBy: { userId: String(caraCrm), name: 'Cara Admin' }, createdAt: mst('2026-06-10T18:05:00') } as any);
    try {
      const period = resolvePeriod({ period: 'custom', from: '2026-06-10', to: '2026-06-10' }, NOW);
      const data = await loadPeriodData(ORG, period.start, period.end);
      const byPerson = kpisByPerson(data);
      expect(byPerson.get('ana@p55.test')).toMatchObject({ leadsConverted: 1, transactionsCompleted: 0.5 });
      expect(byPerson.get('ben@p55.test')).toMatchObject({ leadsConverted: 1.5, transactionsCompleted: 0.5 });
      expect(byPerson.get('cara@p55.test')?.leadsConverted ?? 0).toBe(0);
      expect(teamTotals(data, byPerson)).toMatchObject({ transactionsCompleted: 1 });
      const actions = new Map(buildByAction(data).map((row) => [row._id, row.count]));
      expect(actions.get('lead_converted')).toBe(2.5);
      expect(actions.get('transaction_completed')).toBe(1);
      const feed = buildFeed(data, 50).filter((item) => item.customer === 'Sam Split');
      const sold = feed.filter((item) => item.actionType === 'lead_converted');
      const sale = feed.filter((item) => item.actionType === 'transaction_completed');
      expect(sold).toHaveLength(2);
      expect(sold.every((item) => item.score === EVENT_SCORES.lead_converted / 2 && item.detail.includes('split deal (half)'))).toBe(true);
      expect(sale.map((item) => item.score)).toEqual([EVENT_SCORES.transaction_completed / 2, EVENT_SCORES.transaction_completed / 2]);
      const helperSold = buildFeed(data, 50).filter((item) => item.customer === 'Hal Helper' && item.actionType === 'lead_converted');
      expect(helperSold).toHaveLength(1);
      expect(helperSold[0].score).toBe(EVENT_SCORES.lead_converted);
    } finally {
      await Lead.collection.deleteMany({ _id: { $in: [splitLead, helperLead, goneLead] } });
      await CustomerPurchase.collection.deleteOne({ _id: purchase.insertedId });
      clearLeaderboardCache();
    }
  });

  it('reads the saved sale credit, so a hand-off after the sale or an online rep never moves the seller numbers', async () => {
    const reconMain = new mongoose.Types.ObjectId();
    const onlineMain = new mongoose.Types.ObjectId();
    const handedOff = new mongoose.Types.ObjectId();
    const splitSaved = new mongoose.Types.ObjectId();
    const onlineOnly = new mongoose.Types.ObjectId();
    const reopened = new mongoose.Types.ObjectId();
    const soldAt = mst('2026-07-15T16:00:00');
    const savedAt = mst('2026-07-15T16:00:01');
    await User.collection.insertMany([
      { _id: reconMain, name: 'Rex Recon', email: 'rex@p55.test', organizationId: orgId, role: 'employee', isActive: true },
      { _id: onlineMain, name: 'Ola Online', email: 'ola@p55.test', organizationId: orgId, role: 'employee', isActive: true },
    ] as any[]);
    await Lead.collection.insertMany([
      { _id: handedOff, organizationId: orgId, firstName: 'Rhea', lastName: 'Recon', phone: '+18015550021', source: 'Website', status: 'Sold', assignedTo: reconMain, onlineRep: onlineMain, soldCredit: { sellerId: anaMain, partnerId: null, savedAt }, createdAt: mst('2026-07-15T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: anaCrm }] },
      { _id: splitSaved, organizationId: orgId, firstName: 'Sue', lastName: 'Saved', phone: '+18015550022', source: 'Website', status: 'In Finance', assignedTo: reconMain, soldCredit: { sellerId: anaMain, partnerId: benMain, savedAt }, createdAt: mst('2026-07-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: anaCrm }, { from: 'Sold', to: 'In Finance', changedAt: mst('2026-07-15T17:00:00'), changedBy: caraCrm }] },
      { _id: onlineOnly, organizationId: orgId, firstName: 'Odin', lastName: 'Online', phone: '+18015550023', source: 'Website', status: 'Sold', onlineRep: onlineMain, createdAt: mst('2026-07-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: caraCrm }] },
      { _id: reopened, organizationId: orgId, firstName: 'Rey', lastName: 'Reopened', phone: '+18015550024', source: 'Website', status: 'Contacted', assignedTo: benMain, soldCredit: { sellerId: anaMain, partnerId: null, savedAt }, createdAt: mst('2026-07-15T10:00:00') },
    ] as any[]);
    const purchases = await CustomerPurchase.collection.insertMany([
      { organizationId: ORG, leadId: handedOff, vehicle: { label: '2020 Toyota Camry' }, soldAt: mst('2026-07-15T18:00:00'), salespersonId: anaMain, salespersonName: 'Ana Caller', source: 'manual', createdBy: { userId: String(caraCrm), name: 'Cara Admin' }, createdAt: mst('2026-07-15T18:05:00') },
      { organizationId: ORG, leadId: splitSaved, vehicle: { label: '2019 Mazda 3' }, soldAt: mst('2026-07-15T18:30:00'), salespersonId: anaMain, salespersonName: 'Ana Caller', source: 'manual', createdBy: { userId: String(caraCrm), name: 'Cara Admin' }, createdAt: mst('2026-07-15T18:35:00') },
    ] as any[]);
    try {
      clearLeaderboardCache();
      const period = resolvePeriod({ period: 'custom', from: '2026-07-15', to: '2026-07-15' }, NOW);
      const data = await loadPeriodData(ORG, period.start, period.end);
      const byPerson = kpisByPerson(data);
      expect(byPerson.get('ana@p55.test')).toMatchObject({ leadsConverted: 1.5, transactionsCompleted: 1.5, leadsCreated: 1 });
      expect(byPerson.get('ben@p55.test')).toMatchObject({ leadsConverted: 0.5, transactionsCompleted: 0.5, leadsCreated: 1 });
      expect(byPerson.get('cara@p55.test')).toMatchObject({ leadsConverted: 1 });
      for (const email of ['rex@p55.test', 'ola@p55.test']) {
        expect(byPerson.get(email)?.leadsConverted ?? 0).toBe(0);
        expect(byPerson.get(email)?.transactionsCompleted ?? 0).toBe(0);
        expect(byPerson.get(email)?.leadsCreated ?? 0).toBe(0);
      }
      expect(teamTotals(data, byPerson)).toMatchObject({ transactionsCompleted: 2, leadsCreated: 2 });
      const sold = buildFeed(data, 50).filter((item) => item.actionType === 'lead_converted' && item.customer === 'Sue Saved');
      expect(sold.map((item) => item.user?.fullName).sort()).toEqual(['Ana Caller', 'Ben Main']);
    } finally {
      await Lead.collection.deleteMany({ _id: { $in: [handedOff, splitSaved, onlineOnly, reopened] } });
      await CustomerPurchase.collection.deleteMany({ _id: { $in: Object.values(purchases.insertedIds) } });
      await User.collection.deleteMany({ _id: { $in: [reconMain, onlineMain] } });
      clearLeaderboardCache();
    }
  });

  it('gives no sale to an online rep who marks their own online-only lead Sold, by main or CRM account', async () => {
    const onlineMain = new mongoose.Types.ObjectId();
    const onlineCrm = new mongoose.Types.ObjectId();
    const soldByMain = new mongoose.Types.ObjectId();
    const soldByCrm = new mongoose.Types.ObjectId();
    const soldByOther = new mongoose.Types.ObjectId();
    const soldAt = mst('2026-07-20T16:00:00');
    const savedAt = mst('2026-07-20T16:00:01');
    const emptyCredit = { sellerId: null, partnerId: null, savedAt };
    await User.collection.insertOne({ _id: onlineMain, name: 'Oli Online', email: 'oli@p55.test', organizationId: orgId, role: 'employee', isActive: true } as any);
    await CrmUser.collection.insertOne({ _id: onlineCrm, organizationId: orgId, fullName: 'Oli Online', username: 'oli', email: 'oli@p55.test', password: 'x', role: 'employee', department: 'OnlineTeam', isActive: true, isOffboarded: false, isSystem: false } as any);
    await Lead.collection.insertMany([
      { _id: soldByMain, organizationId: orgId, firstName: 'Mo', lastName: 'Main', phone: '+18015550031', source: 'Website', status: 'Sold', onlineRep: onlineMain, soldCredit: emptyCredit, createdAt: mst('2026-07-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: onlineMain }] },
      { _id: soldByCrm, organizationId: orgId, firstName: 'Cy', lastName: 'Crm', phone: '+18015550032', source: 'Website', status: 'Sold', onlineRep: onlineMain, soldCredit: emptyCredit, createdAt: mst('2026-07-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: onlineCrm }] },
      { _id: soldByOther, organizationId: orgId, firstName: 'Oz', lastName: 'Other', phone: '+18015550033', source: 'Website', status: 'Sold', onlineRep: onlineMain, soldCredit: emptyCredit, createdAt: mst('2026-07-01T09:00:00'), statusHistory: [{ from: 'Contacted', to: 'Sold', changedAt: soldAt, changedBy: anaCrm }] },
    ] as any[]);
    const purchase = await CustomerPurchase.collection.insertOne({ organizationId: ORG, leadId: soldByMain, vehicle: { label: '2021 Ford Escape' }, soldAt: mst('2026-07-20T17:00:00'), salespersonId: null, salespersonName: '', source: 'lead_sold', createdBy: { userId: String(onlineCrm), name: 'Oli Online' }, createdAt: mst('2026-07-20T17:00:00') } as any);
    try {
      clearLeaderboardCache();
      const period = resolvePeriod({ period: 'custom', from: '2026-07-20', to: '2026-07-20' }, NOW);
      const data = await loadPeriodData(ORG, period.start, period.end);
      const byPerson = kpisByPerson(data);
      expect(byPerson.get('oli@p55.test')?.leadsConverted ?? 0).toBe(0);
      expect(byPerson.get('oli@p55.test')?.transactionsCompleted ?? 0).toBe(0);
      expect(byPerson.get('ana@p55.test')).toMatchObject({ leadsConverted: 1 });
      expect(teamTotals(data, byPerson)).toMatchObject({ transactionsCompleted: 0 });
    } finally {
      await Lead.collection.deleteMany({ _id: { $in: [soldByMain, soldByCrm, soldByOther] } });
      await CustomerPurchase.collection.deleteOne({ _id: purchase.insertedId });
      await User.collection.deleteOne({ _id: onlineMain });
      await CrmUser.collection.deleteOne({ _id: onlineCrm });
      clearLeaderboardCache();
    }
  });

  it('ranks everyone by calls, hides former staff and compares with the day before', async () => {
    const period = resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-10' }, NOW);
    const prev = previousPeriod(period);
    const [data, prevData] = await Promise.all([loadPeriodData(ORG, period.start, period.end), loadPeriodData(ORG, prev.start, prev.end)]);
    const entries = buildEntries(data, 'calls', prevData);
    const names = entries.map((entry) => entry.user.fullName);
    expect(names).toEqual(['Ana Caller', 'Ben Main', 'Cara Admin', 'Eve Viewer']);
    expect(entries.map((entry) => entry.rank)).toEqual([1, 2, 3, 3]);
    expect(entries[0]).toMatchObject({ metricValue: 3, prevRank: 1, rankChange: 0 });
    expect(entries[0].user.ids.sort()).toEqual([String(anaCrm), String(anaMain)].sort());
    expect(entries[1].prevRank).toBeNull();
    expect(names).not.toContain('Dan Gone');

    const byAppointments = buildEntries(data, 'appointments');
    expect(byAppointments[0].user.fullName).toBe('Ben Main');
  });

  it('builds the 12, 2, 4, 6 and 8 PM call checkpoints', async () => {
    const period = resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-10' }, NOW);
    const data = await loadPeriodData(ORG, period.start, period.end);
    const checkpoints = buildCheckpoints(data, period, NOW)!;
    expect(checkpoints.times).toEqual(['12 PM', '2 PM', '4 PM', '6 PM', '8 PM']);
    expect(checkpoints.rows.find((row) => row.fullName === 'Ana Caller')).toMatchObject({ counts: [1, 2, 3, 3, 3], total: 3 });
    expect(checkpoints.rows.find((row) => row.fullName === 'Ben Main')).toMatchObject({ counts: [0, 0, 0, 0, 1], total: 1 });
    expect(checkpoints.teamCounts).toEqual([1, 2, 3, 3, 4]);

    const midday = buildCheckpoints(data, period, mst('2026-11-10T15:00:00'))!;
    expect(midday.teamCounts).toEqual([1, 2, null, null, null]);

    const week = resolvePeriod({ period: 'last_week' }, NOW);
    expect(buildCheckpoints(await loadPeriodData(ORG, week.start, week.end), week, NOW)).toBeNull();
  });

  it('builds the activity feed, trend and export records', async () => {
    const period = resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-10' }, NOW);
    const data = await loadPeriodData(ORG, period.start, period.end);
    const feed = buildFeed(data, 40);
    expect(feed[0]).toMatchObject({ actionType: 'call_made', customer: 'Lee Three', user: { fullName: 'Ben Main' } });
    expect(feed.map((item) => item.actionType)).toEqual(expect.arrayContaining(['call_made', 'call_received', 'message_sent', 'email_sent', 'appointment_created', 'lead_converted', 'transaction_completed', 'onboarding_completed']));
    expect(feed.find((item) => item.actionType === 'lead_converted')).toMatchObject({ customer: 'Lou One', user: { fullName: 'Ana Caller' } });

    const trend = buildTrend(data, '2026-11-09', 3);
    expect(trend.map((day) => day._id)).toEqual(['2026-11-09', '2026-11-10', '2026-11-11']);
    expect(trend[1].count).toBe(data.events.length);

    const calls = buildRecords(data, period, 'calls', 'calls');
    expect(calls.calls).toHaveLength(5);
    expect(calls.activity).toHaveLength(0);
    expect(calls.calls.find((row) => row.result === 'Missed')).toMatchObject({ employee: 'Nobody (missed)', direction: 'Incoming' });
    expect(calls.people[0]).toMatchObject({ name: 'Ana Caller', rank: 1 });
    expect(calls.checkpoints?.teamTotal).toBe(4);

    const full = buildRecords(data, period, 'full', 'calls');
    expect(full.activity).toHaveLength(data.events.length);
    expect(full.activity.some((row) => row.action === 'Call made (follow-up)')).toBe(true);
  });

  it('awards badges once and keeps them', async () => {
    const now = mst('2026-11-12T12:00:00');
    await awardBadges(ORG, now);
    const period = resolvePeriod({ period: 'custom', from: '2026-11-10', to: '2026-11-10' }, NOW);
    const data = await loadPeriodData(ORG, period.start, period.end);
    const badges = await badgesByKey(ORG, data.people);
    expect(badges.get('ana@p55.test')).toEqual(expect.arrayContaining(['first_lead', 'top_weekly']));
    expect(badges.get('ben@p55.test')).toEqual(expect.arrayContaining(['first_lead']));
    expect(badges.get('ben@p55.test')).not.toContain('top_weekly');
    const count = await UserBadge.countDocuments({ organizationId: orgId });

    clearLeaderboardCache();
    await awardBadges(ORG, now);
    expect(await UserBadge.countDocuments({ organizationId: orgId })).toBe(count);

    await UserBadge.deleteMany({ organizationId: orgId });
    clearLeaderboardCache();
    await awardBadges(ORG, NOW);
    const fromLastWeek = await badgesByKey(ORG, data.people);
    expect(fromLastWeek.get('ana@p55.test')).toEqual(expect.arrayContaining(['top_weekly', 'speed_demon']));
    expect(fromLastWeek.get('ben@p55.test')).toEqual(expect.arrayContaining(['speed_demon']));
    expect(await UserBadge.exists({ organizationId: orgId, badgeId: 'top_weekly', periodKey: 'week-2026-11-09' })).toBeTruthy();
  });

  it('lets admins and managers see the Leaderboard, and old grants no longer give access', async () => {
    const admin = await leaderboardViewer(String(caraCrm), ORG);
    const eve = await leaderboardViewer(String(eveCrm), ORG);
    const ana = await leaderboardViewer(String(anaCrm), ORG);
    const ben = await leaderboardViewer(String(benMain), ORG);
    expect(admin.admin).toBe(true);
    expect(await canViewLeaderboard(admin)).toBe(true);
    expect(await canViewLeaderboard(eve)).toBe(true);
    expect(await canViewLeaderboard(ana)).toBe(false);
    expect(await canViewLeaderboard(ben)).toBe(false);

    await setLeaderboardAccess({ admin, principalId: String(eveCrm), principalKind: 'crm', allowed: true });
    await setLeaderboardAccess({ admin, principalId: String(anaCrm), principalKind: 'crm', allowed: true });
    await setLeaderboardAccess({ admin, principalId: String(benMain), principalKind: 'main', allowed: true });
    expect(await canViewLeaderboard(ana)).toBe(false);
    expect(await canViewLeaderboard(ben)).toBe(false);

    await setLeaderboardAccess({ admin, principalId: String(eveCrm), principalKind: 'crm', allowed: false });
    await setLeaderboardAccess({ admin, principalId: String(anaCrm), principalKind: 'crm', allowed: false });
    expect(await canViewLeaderboard(eve)).toBe(true);

    expect(await errorOf(setLeaderboardAccess({ admin: ben, principalId: String(eveCrm), principalKind: 'crm', allowed: true }))).toMatchObject({ status: 403 });
    expect(await errorOf(setLeaderboardAccess({ admin, principalId: String(caraCrm), principalKind: 'crm', allowed: false }))).toMatchObject({ status: 400 });
    expect(await errorOf(setLeaderboardAccess({ admin, principalId: String(danCrm), principalKind: 'crm', allowed: true }))).toMatchObject({ status: 403 });

    const staff = await listLeaderboardStaff(ORG);
    expect(staff.map((row) => `${row.name}:${row.kind}:${row.allowed}`)).toEqual([
      'Cara Admin:crm:true',
      'Ana Caller:crm:false',
      'Ben Main:main:true',
      'Eve Viewer:crm:false',
    ]);
  });
});
