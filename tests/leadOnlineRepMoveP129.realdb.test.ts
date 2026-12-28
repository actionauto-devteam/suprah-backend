import mongoose from 'mongoose';
import Organization from '../src/models/Organization.model';
import User from '../src/models/User.model';
import CrmUser from '../src/models/CrmUser.model';
import Lead from '../src/models/lead.model';
import { moveOnlineTeamToOnlineRep, onlineRepMoveReportLines } from '../src/services/leadOnlineRepMove.service';
import * as soldCreditService from '../src/services/leadSoldCredit.service';

const mainOrg = new mongoose.Types.ObjectId();
const noOnlineOrg = new mongoose.Types.ObjectId();
const copyOrg = new mongoose.Types.ObjectId();
const raceOrg = new mongoose.Types.ObjectId();
const MAIN = String(mainOrg);
const RACE = String(raceOrg);

const staff = (name: string, more: Record<string, unknown> = {}) => ({ user: new mongoose.Types.ObjectId(), name, ...more });
const team = {
  olly: staff('Olly Online', { department: 'OnlineTeam' }),
  gina: staff('Gina Gone', { department: 'Online Team', active: false }),
  cory: staff('Cory Copy', { userDepartment: 'OnlineTeam', noCrm: true }),
  sam: staff('Sam Sales', { department: 'SalesAndFinance' }),
  sid: staff('Sid Sales'),
  stan: staff('Stan Stale', { department: 'Recon', userDepartment: 'OnlineTeam' }),
  quit: staff('Quinn Quit', { department: 'SalesAndFinance', active: false }),
};
const copyOnly = staff('Cara Copy', { userDepartment: 'Online Team', noCrm: true });
const noOnline = staff('Nia Sales', { department: 'SalesAndFinance' });
const raceOnline = staff('Rae Online', { department: 'OnlineTeam' });
const raceSales = staff('Rob Sales');

const leadIds: Record<string, mongoose.Types.ObjectId> = {};
let serial = 0;
const phoneOf = (key: string) => `+1801559${String(1000 + Object.keys(leadIds).indexOf(key)).slice(-4)}`;

async function seedStaff(organizationId: mongoose.Types.ObjectId, members: any[]) {
  await User.collection.insertMany(members.map((member) => ({
    _id: member.user, name: member.name, email: `p129m-${member.user}@example.com`, password: 'x', role: 'employee', organizationId,
    isActive: member.active !== false, ...(member.userDepartment ? { personalInfo: { department: member.userDepartment } } : {}),
  })) as any[]);
  const crm = members.filter((member) => !member.noCrm);
  if (crm.length) {
    await CrmUser.collection.insertMany(crm.map((member) => ({
      _id: new mongoose.Types.ObjectId(), organizationId, fullName: member.name, username: `p129m-${member.user}`, email: `p129m-${member.user}@example.com`,
      role: 'employee', isActive: member.active !== false, password: 'x', ...(member.department ? { department: member.department } : {}),
    })) as any[]);
  }
}

function leadDoc(key: string, organizationId: mongoose.Types.ObjectId, more: Record<string, unknown>) {
  const _id = new mongoose.Types.ObjectId();
  leadIds[key] = _id;
  const at = new Date(Date.UTC(2026, 10, 1, 17, ++serial));
  return {
    _id, organizationId, firstName: `Secret${key}`, lastName: 'Customer', phone: phoneOf(key), email: `secret-${key.toLowerCase()}@example.com`,
    source: 'Website Inquiry', channel: 'web', status: 'Contacted', assignedAt: at, assignmentHistory: [{ to: more.assignedTo, changedAt: at }],
    createdAt: at, updatedAt: at, ...more,
  };
}

const raw = (key: string): Promise<any> => Lead.collection.findOne({ _id: leadIds[key] });
const snapshot = async (organizationId: mongoose.Types.ObjectId) =>
  JSON.stringify(await Lead.collection.find({ organizationId }).sort({ _id: 1 }).toArray());
const id = (key: string) => String(leadIds[key]);

describe('Real-DB: Phase 129 one-time move of Online Team leads to the online rep spot (local MongoDB only)', () => {
  beforeAll(async () => {
    const mainDb = mongoose.connection.db?.databaseName || '';
    const leadsDb = Lead.db.db?.databaseName || '';
    if (mongoose.connection.host !== '127.0.0.1' || mongoose.connection.port !== 27018 || !/_test$/.test(mainDb) || !/_test$/.test(leadsDb)) {
      throw new Error(`Refusing to run against ${mongoose.connection.host}/${mainDb} (leads: ${leadsDb})`);
    }
    await Lead.createIndexes();
    await Organization.collection.insertMany([mainOrg, noOnlineOrg, copyOrg, raceOrg].map((org, index) => ({
      _id: org, name: `Move Motors ${index}`, slug: `p129-move-${org}`, status: 'active', metadata: {},
    })) as any[]);
    await seedStaff(mainOrg, Object.values(team));
    await seedStaff(noOnlineOrg, [noOnline]);
    await seedStaff(copyOrg, [copyOnly]);
    await seedStaff(raceOrg, [raceOnline, raceSales]);
    const split = (member: any) => ({ userId: member.user, name: member.name, markedAt: new Date('2026-11-03T17:00:00Z') });
    await Lead.collection.insertMany([
      leadDoc('Plain', mainOrg, { assignedTo: team.olly.user, assignmentUnseenBy: team.sam.user }),
      leadDoc('GoneOwner', mainOrg, { assignedTo: team.gina.user, status: 'New', assignmentUnseenBy: team.gina.user }),
      leadDoc('CopyOwner', mainOrg, { assignedTo: team.cory.user, status: 'Appointment Set' }),
      leadDoc('Reopened', mainOrg, {
        assignedTo: team.olly.user,
        statusHistory: [{ from: 'Appointment Set', to: 'Sold', changedAt: new Date('2026-11-04T17:00:00Z') }, { from: 'Sold', to: 'Contacted', changedAt: new Date('2026-11-05T17:00:00Z') }],
      }),
      leadDoc('SplitActive', mainOrg, { assignedTo: team.olly.user, splitRep: split(team.sam) }),
      leadDoc('SplitQuit', mainOrg, { assignedTo: team.olly.user, splitRep: split(team.quit) }),
      leadDoc('SplitOnline', mainOrg, { assignedTo: team.olly.user, splitRep: split(team.cory) }),
      leadDoc('HasOnline', mainOrg, { assignedTo: team.olly.user, onlineRep: team.cory.user }),
      leadDoc('Sold', mainOrg, { assignedTo: team.olly.user, status: 'Sold' }),
      leadDoc('InFinance', mainOrg, { assignedTo: team.olly.user, status: 'In Finance' }),
      leadDoc('Closed', mainOrg, { assignedTo: team.olly.user, status: 'Closed' }),
      leadDoc('Declined', mainOrg, { assignedTo: team.olly.user, status: 'Declined' }),
      leadDoc('NotALead', mainOrg, { assignedTo: team.olly.user, status: 'Not a Lead' }),
      leadDoc('Combined', mainOrg, { assignedTo: team.olly.user, combinedInto: { leadId: new mongoose.Types.ObjectId(), at: new Date() } }),
      leadDoc('SalesLead', mainOrg, { assignedTo: team.sam.user }),
      leadDoc('StaleLead', mainOrg, { assignedTo: team.stan.user }),
      leadDoc('Unassigned', mainOrg, { assignedTo: null }),
      leadDoc('OtherOrg', noOnlineOrg, { assignedTo: noOnline.user }),
      leadDoc('CopyOrgLead', copyOrg, { assignedTo: copyOnly.user }),
      leadDoc('RaceFirst', raceOrg, { assignedTo: raceOnline.user }),
      leadDoc('RaceSecond', raceOrg, { assignedTo: raceOnline.user }),
    ] as any[]);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
  });

  it('a preview finds the right leads in every dealership with Online Team people and saves nothing', async () => {
    const before = await Promise.all([mainOrg, noOnlineOrg, copyOrg, raceOrg].map(snapshot));
    const results = await moveOnlineTeamToOnlineRep({ apply: false, splitLeads: 'promote' });
    expect(results.map((org) => org.organizationId).sort()).toEqual([MAIN, String(copyOrg), RACE].sort());
    const main = results.find((org) => org.organizationId === MAIN)!;
    expect(main.onlineTeam).toBe(3);
    expect(main.candidates).toBe(8);
    expect([...main.moved].sort()).toEqual([id('Plain'), id('GoneOwner'), id('CopyOwner'), id('Reopened')].sort());
    expect(main.partnerPromoted).toEqual([id('SplitActive')]);
    expect([...main.splitRemoved].sort()).toEqual([id('SplitQuit'), id('SplitOnline')].sort());
    expect(main.alreadyHasOnlineRep).toEqual([id('HasOnline')]);
    expect(main.leftForManager).toEqual([]);
    expect(main.changedMeanwhile).toBe(0);
    const copy = results.find((org) => org.organizationId === String(copyOrg))!;
    expect(copy.moved).toEqual([id('CopyOrgLead')]);
    expect(await Promise.all([mainOrg, noOnlineOrg, copyOrg, raceOrg].map(snapshot))).toEqual(before);
  });

  it('can leave split deals for a manager, and a dealership with no Online Team is skipped', async () => {
    const before = await snapshot(mainOrg);
    const [main] = await moveOnlineTeamToOnlineRep({ apply: false, organizationId: MAIN, splitLeads: 'leave' });
    expect([...main.leftForManager].sort()).toEqual([id('SplitActive'), id('SplitQuit'), id('SplitOnline')].sort());
    expect(main.partnerPromoted).toEqual([]);
    expect(main.splitRemoved).toEqual([]);
    expect(main.moved).toHaveLength(4);
    expect(await snapshot(mainOrg)).toBe(before);
    expect(await moveOnlineTeamToOnlineRep({ apply: false, organizationId: String(noOnlineOrg), splitLeads: 'promote' })).toEqual([]);
  });

  it('the printed report shows counts and lead ids only, never customer names, phones or emails', async () => {
    const results = await moveOnlineTeamToOnlineRep({ apply: false, organizationId: MAIN, splitLeads: 'promote' });
    const preview = onlineRepMoveReportLines(results, { apply: false, splitLeads: 'promote', organizationId: MAIN }).join('\n');
    expect(preview.split('\n')[0]).toBe('PREVIEW ONLY: nothing will be saved. Add --apply to save.');
    expect(preview).toContain(`Dealership ${MAIN}`);
    expect(preview).toContain('  Will move to the online rep spot: 4');
    expect(preview).toContain(`    - ${id('Plain')}`);
    expect(preview).toContain(`    - ${id('SplitActive')}`);
    expect(preview).not.toMatch(/Secret|Customer|@|\+1801|Olly|Sam Sales/);
    const many = onlineRepMoveReportLines(
      [{ ...results[0], moved: Array.from({ length: 25 }, () => String(new mongoose.Types.ObjectId())) }],
      { apply: true, splitLeads: 'leave' },
    );
    expect(many[0]).toBe('APPLY: saving changes.');
    expect(many.filter((line) => line.startsWith('    - ')).length).toBe(20 + results[0].partnerPromoted.length + results[0].splitRemoved.length + results[0].alreadyHasOnlineRep.length);
    expect(many).toContain('    ... and 5 more');
    expect(many).toContain('  Changed during the run and skipped: 0');
    expect(onlineRepMoveReportLines([], { apply: false, splitLeads: 'promote' })).toContain('No dealership has Online Team members.');
  });

  it('saving moves the open leads, promotes or removes split partners, and leaves everything else alone', async () => {
    const untouchedKeys = ['HasOnline', 'Sold', 'InFinance', 'Closed', 'Declined', 'NotALead', 'Combined', 'SalesLead', 'StaleLead', 'Unassigned'];
    const untouchedBefore = await Promise.all(untouchedKeys.map(raw));
    const otherBefore = await snapshot(noOnlineOrg);
    const [main] = await moveOnlineTeamToOnlineRep({ apply: true, organizationId: MAIN, splitLeads: 'promote' });
    expect(main.changedMeanwhile).toBe(0);
    expect(main.moved).toHaveLength(4);
    expect(main.partnerPromoted).toEqual([id('SplitActive')]);
    expect(main.splitRemoved).toHaveLength(2);

    const plain = await raw('Plain');
    expect(plain.assignedTo).toBeNull();
    expect(plain.assignedAt).toBeNull();
    expect(String(plain.onlineRep)).toBe(String(team.olly.user));
    expect(String(plain.assignmentUnseenBy)).toBe(String(team.sam.user));
    expect(plain.assignmentHistory).toHaveLength(1);
    expect(plain.onlineRepHistory).toEqual([expect.objectContaining({ from: null, to: team.olly.user, via: 'move_script' })]);
    expect(plain.onlineRepHistory[0].changedAt).toBeInstanceOf(Date);

    const gone = await raw('GoneOwner');
    expect(String(gone.onlineRep)).toBe(String(team.gina.user));
    expect(gone.assignedTo).toBeNull();
    expect(gone.assignmentUnseenBy).toBeNull();
    expect(String((await raw('CopyOwner')).onlineRep)).toBe(String(team.cory.user));

    const reopened = await raw('Reopened');
    expect(String(reopened.onlineRep)).toBe(String(team.olly.user));
    expect(String(reopened.soldCredit.sellerId)).toBe(String(team.olly.user));
    expect(reopened.soldCredit.partnerId).toBeNull();
    expect(plain.soldCredit).toBeUndefined();

    const promoted = await raw('SplitActive');
    expect(String(promoted.assignedTo)).toBe(String(team.sam.user));
    expect(promoted.assignedAt).toBeInstanceOf(Date);
    expect(String(promoted.onlineRep)).toBe(String(team.olly.user));
    expect(promoted.splitRep).toBeUndefined();
    expect(promoted.assignmentHistory).toHaveLength(1);
    expect(promoted.splitHistory).toEqual([expect.objectContaining({ from: team.sam.user, fromName: 'Sam Sales', to: null, reason: 'reassigned' })]);

    for (const [key, partner] of [['SplitQuit', team.quit], ['SplitOnline', team.cory]] as const) {
      const removed = await raw(key);
      expect(removed.assignedTo).toBeNull();
      expect(String(removed.onlineRep)).toBe(String(team.olly.user));
      expect(removed.splitRep).toBeUndefined();
      expect(removed.splitHistory).toEqual([expect.objectContaining({ from: partner.user, to: null, reason: 'unassigned' })]);
      expect(removed.assignmentHistory).toHaveLength(1);
    }

    expect(await Promise.all(untouchedKeys.map(raw))).toEqual(untouchedBefore);
    expect(await snapshot(noOnlineOrg)).toBe(otherBefore);
    expect(String((await raw('CopyOrgLead')).assignedTo)).toBe(String(copyOnly.user));
  });

  it('a second run finds nothing left to move', async () => {
    const before = await snapshot(mainOrg);
    const [main] = await moveOnlineTeamToOnlineRep({ apply: true, organizationId: MAIN, splitLeads: 'promote' });
    expect(main.candidates).toBe(1);
    expect(main.alreadyHasOnlineRep).toEqual([id('HasOnline')]);
    expect(main.moved).toEqual([]);
    expect(main.partnerPromoted).toEqual([]);
    expect(main.splitRemoved).toEqual([]);
    expect(main.changedMeanwhile).toBe(0);
    expect(await snapshot(mainOrg)).toBe(before);
  });

  it('a lead that changes during the run is counted and skipped', async () => {
    const realFreeze = soldCreditService.ensureSoldCreditSaved;
    const spy = jest.spyOn(soldCreditService, 'ensureSoldCreditSaved').mockImplementation(async (org: string, leadId: unknown, now?: Date) => {
      if (String(leadId) === id('RaceFirst')) await Lead.collection.updateOne({ _id: leadIds.RaceFirst }, { $set: { assignedTo: raceSales.user } });
      return realFreeze(org, leadId, now);
    });
    try {
      const [race] = await moveOnlineTeamToOnlineRep({ apply: true, organizationId: RACE, splitLeads: 'promote' });
      expect(race.candidates).toBe(2);
      expect(race.changedMeanwhile).toBe(1);
      expect(race.moved).toEqual([id('RaceSecond')]);
    } finally {
      spy.mockRestore();
    }
    const first = await raw('RaceFirst');
    expect(String(first.assignedTo)).toBe(String(raceSales.user));
    expect(first.onlineRep).toBeUndefined();
    expect(first.onlineRepHistory).toBeUndefined();
    expect(String((await raw('RaceSecond')).onlineRep)).toBe(String(raceOnline.user));
  });
});
