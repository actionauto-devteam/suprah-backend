jest.mock('../src/utils/socketEmitter', () => ({
  emitToOrg: jest.fn(),
  emitToUser: jest.fn(),
  emitToCrmUser: jest.fn(),
  streamLogToAdmins: jest.fn(),
  getSocketIO: () => null,
}));
jest.mock('../src/services/unifiedPush.service', () => ({ __esModule: true, default: { sendToUser: jest.fn().mockResolvedValue({}) } }));

import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import CrmLeadGroup from '../src/models/CrmLeadGroup.model';
import Lead from '../src/models/lead.model';
import Notification from '../src/models/Notification.model';
import { runLeadInactivityCheck } from '../src/schedulers/leadInactivityReminder.scheduler';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-21T18:00:00.000Z');
const NIGHT = new Date('2026-12-22T06:00:00.000Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const orgId = new mongoose.Types.ObjectId();
const ORG = String(orgId);
const ada = new mongoose.Types.ObjectId();
const mary = new mongoose.Types.ObjectId();
const olive = new mongoose.Types.ObjectId();
const fran = new mongoose.Types.ObjectId();
const maryCrm = new mongoose.Types.ObjectId();
const oliveCrm = new mongoose.Types.ObjectId();
const fallbackTeam = new mongoose.Types.ObjectId();
const lead = {
  waiting: new mongoose.Types.ObjectId(),
  twoReps: new mongoose.Types.ObjectId(),
  unassigned: new mongoose.Types.ObjectId(),
  answered: new mongoose.Types.ObjectId(),
  waitingAgain: new mongoose.Types.ObjectId(),
  justWrote: new mongoose.Types.ObjectId(),
  others: new mongoose.Types.ObjectId(),
  oldWait: new mongoose.Types.ObjectId(),
  newUntouched: new mongoose.Types.ObjectId(),
  newTexted: new mongoose.Types.ObjectId(),
  notInterested: new mongoose.Types.ObjectId(),
  combined: new mongoose.Types.ObjectId(),
  capped: new mongoose.Types.ObjectId(),
};

async function reminders(): Promise<any[]> {
  return Notification.find({ organizationId: ORG, type: 'reminder' }).select('userId title message metadata').lean();
}

function peopleByLead(rows: any[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const row of rows) {
    const key = String(row.metadata?.leadId);
    out[key] = [...(out[key] || []), String(row.userId)].sort();
  }
  return out;
}

async function cleanup() {
  await Promise.all([
    Organization.collection.deleteMany({ _id: orgId }),
    User.collection.deleteMany({ organizationId: orgId }),
    CrmUser.collection.deleteMany({ organizationId: orgId }),
    CrmLeadGroup.collection.deleteMany({ organizationId: orgId }),
    Lead.collection.deleteMany({ organizationId: orgId }),
    Notification.collection.deleteMany({ organizationId: ORG }),
  ]);
}

describe('Real-DB: Follow-up Needed reminder (local test DB only)', () => {
  let nightRun: Awaited<ReturnType<typeof runLeadInactivityCheck>>;
  let nightRows: any[] = [];
  let firstRows: any[] = [];
  let firstRun: Record<string, string[]> = {};

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) await mongoose.connection.asPromise();
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mongoose.connection.name) || !/_test$/.test(Lead.db.db?.databaseName || '')) throw new Error('Local test DB only');
    await cleanup();
    await Organization.collection.insertOne({
      _id: orgId,
      name: 'Reminder Motors',
      slug: `reminder-${orgId}`,
      status: 'active',
      metadata: { aiAgentName: 'Anna', aiHandoffFallbackGroupId: String(fallbackTeam) },
    } as any);
    await User.collection.insertMany([
      { _id: ada, organizationId: orgId, name: 'Ada Admin', email: 'ada@reminder.test', role: 'admin', isActive: true },
      { _id: mary, organizationId: orgId, name: 'Mary Sales', email: 'mary@reminder.test', role: 'employee', isActive: true },
      { _id: olive, organizationId: orgId, name: 'Olive Online', email: 'olive@reminder.test', role: 'employee', isActive: true },
      { _id: fran, organizationId: orgId, name: 'Fran Team', email: 'fran@reminder.test', role: 'employee', isActive: true },
    ] as any[]);
    await CrmUser.collection.insertMany([
      { _id: maryCrm, organizationId: orgId, username: `mary-${maryCrm}`, fullName: 'Mary Sales', email: 'mary@reminder.test', isActive: true },
      { _id: oliveCrm, organizationId: orgId, username: `olive-${oliveCrm}`, fullName: 'Olive Online', email: 'olive@reminder.test', isActive: true },
    ] as any[]);
    await CrmLeadGroup.collection.insertOne({ _id: fallbackTeam, organizationId: orgId, name: 'Online Sales Team', memberIds: [fran], isActive: true, roundRobinCursor: 0 } as any);
    const base = { organizationId: orgId, createdBy: ada, source: 'Inbound SMS', channel: 'sms', createdAt: ago(30), updatedAt: ago(30) };
    const waitingFiveHours = { lastCustomerActivityAt: ago(5), awaitingReplySince: ago(5) };
    await Lead.collection.insertMany([
      { ...base, _id: lead.waiting, firstName: 'Wendy', lastName: 'Waiting', phone: '+18015557101', status: 'New', assignedTo: mary, followUp: { ...waitingFiveHours } },
      { ...base, _id: lead.twoReps, firstName: 'Tom', lastName: 'Two', phone: '+18015557102', status: 'Contacted', assignedTo: mary, onlineRep: olive, followUp: { ...waitingFiveHours } },
      { ...base, _id: lead.unassigned, firstName: 'Una', lastName: 'Nobody', phone: '+18015557103', status: 'New', followUp: { ...waitingFiveHours } },
      { ...base, _id: lead.answered, firstName: 'Andy', lastName: 'Answered', phone: '+18015557104', status: 'Contacted', assignedTo: mary, followUp: { lastCustomerActivityAt: ago(10), lastRepResponseAt: ago(9), lastAnsweredAt: ago(9) } },
      { ...base, _id: lead.waitingAgain, firstName: 'Gail', lastName: 'Again', phone: '+18015557105', status: 'Contacted', assignedTo: mary, followUp: { ...waitingFiveHours, lastRepResponseAt: ago(72), reminderCount: 3, lastReminderSentAt: ago(70) } },
      { ...base, _id: lead.justWrote, firstName: 'Jill', lastName: 'Just', phone: '+18015557106', status: 'New', assignedTo: mary, followUp: { lastCustomerActivityAt: ago(1), awaitingReplySince: ago(1) } },
      { ...base, _id: lead.others, firstName: 'Otto', lastName: 'Others', phone: '+18015557107', status: 'Not a Lead', followUp: { ...waitingFiveHours } },
      { ...base, _id: lead.oldWait, firstName: 'Olga', lastName: 'Old', phone: '+18015557108', status: 'New', assignedTo: mary, followUp: { lastCustomerActivityAt: ago(72), awaitingReplySince: ago(72) } },
      { ...base, _id: lead.newUntouched, firstName: 'Nina', lastName: 'Form', email: 'nina@example.test', source: 'Third-Party Lead', channel: 'adf', status: 'New', assignedTo: mary, createdAt: ago(5), updatedAt: ago(5), followUp: { lastCustomerActivityAt: ago(5) } },
      { ...base, _id: lead.newTexted, firstName: 'Ned', lastName: 'Texted', email: 'ned@example.test', source: 'Third-Party Lead', channel: 'adf', status: 'New', assignedTo: mary, createdAt: ago(5), updatedAt: ago(5), followUp: { lastCustomerActivityAt: ago(5), lastRepResponseAt: ago(4.5) } },
      { ...base, _id: lead.notInterested, firstName: 'Nolan', lastName: 'Nope', phone: '+18015557111', status: 'No Longer Interested', assignedTo: mary, followUp: { ...waitingFiveHours } },
      { ...base, _id: lead.combined, firstName: 'Cora', lastName: 'Combined', phone: '+18015557112', status: 'New', assignedTo: mary, combinedInto: { leadId: lead.waiting }, followUp: { ...waitingFiveHours } },
      { ...base, _id: lead.capped, firstName: 'Cal', lastName: 'Capped', phone: '+18015557113', status: 'Contacted', assignedTo: mary, followUp: { lastCustomerActivityAt: ago(20), awaitingReplySince: ago(20), reminderCount: 3, lastReminderSentAt: ago(7) } },
    ] as any[]);
    nightRun = await runLeadInactivityCheck(NIGHT);
    nightRows = await reminders();
    await runLeadInactivityCheck(NOW);
    firstRows = await reminders();
    firstRun = peopleByLead(firstRows);
  });

  afterAll(cleanup);

  it('1. the assigned sales rep gets the reminder, not the admin account that created the lead', () => {
    expect(firstRun[String(lead.waiting)]).toEqual([String(maryCrm)]);
  });

  it('2. the sales rep and the online rep both get it', () => {
    expect(firstRun[String(lead.twoReps)]).toEqual([String(maryCrm), String(oliveCrm)].sort());
  });

  it('3. a lead with no rep goes to the team, without adding a team note on the lead', async () => {
    expect(firstRun[String(lead.unassigned)]).toEqual([String(fran)]);
    const saved: any = await Lead.findById(lead.unassigned).lean();
    expect(saved.notes || []).toHaveLength(0);
  });

  it('4. a lead the rep already answered gets no reminder', () => {
    expect(firstRun[String(lead.answered)]).toBeUndefined();
  });

  it('5. a customer who writes again gets reminded again, but one wait never gets more than 3 reminders', async () => {
    expect(firstRun[String(lead.waitingAgain)]).toEqual([String(maryCrm)]);
    const saved: any = await Lead.findById(lead.waitingAgain).lean();
    expect(saved.followUp.reminderCount).toBe(1);
    expect(firstRun[String(lead.capped)]).toBeUndefined();
    const capped: any = await Lead.findById(lead.capped).lean();
    expect(capped.followUp.reminderCount).toBe(3);
  });

  it('6. no reminder before 4 hours, none for Others, and none for a wait older than 2 days', () => {
    expect(firstRun[String(lead.justWrote)]).toBeUndefined();
    expect(firstRun[String(lead.others)]).toBeUndefined();
    expect(firstRun[String(lead.oldWait)]).toBeUndefined();
  });

  it('7. a new web or lead-site lead nobody has answered for 4 hours reminds its rep; one the rep already texted does not', () => {
    expect(firstRun[String(lead.newUntouched)]).toEqual([String(maryCrm)]);
    expect(firstRun[String(lead.newTexted)]).toBeUndefined();
  });

  it('8. no reminder for a No Longer Interested lead or a lead combined into another one', () => {
    expect(firstRun[String(lead.notInterested)]).toBeUndefined();
    expect(firstRun[String(lead.combined)]).toBeUndefined();
  });

  it('9. nothing is sent at night (outside 9 AM to 8 PM Utah time)', () => {
    expect(nightRun).toEqual({ leadsScanned: 0, remindersSent: 0, errors: 0 });
    expect(nightRows).toHaveLength(0);
  });

  it('10. the admin account gets none, the message shows the wait, and the lead keeps a record', async () => {
    expect(Object.values(firstRun).flat()).not.toContain(String(ada));
    const notice = firstRows.find((row) => String(row.metadata?.leadId) === String(lead.waiting));
    expect(notice.title).toBe('Follow-up Needed: Wendy Waiting');
    expect(notice.message).toContain('5+ hours');
    const saved: any = await Lead.findById(lead.waiting).lean();
    expect(saved.followUp.reminderCount).toBe(1);
    expect(saved.followUp.reminderHistory).toHaveLength(1);
  });

  it('11. running again right away sends nothing new', async () => {
    const before = await Notification.countDocuments({ organizationId: ORG, type: 'reminder' });
    await runLeadInactivityCheck(new Date(NOW.getTime() + 60 * 1000));
    expect(await Notification.countDocuments({ organizationId: ORG, type: 'reminder' })).toBe(before);
  });
});
