import mongoose from 'mongoose';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import { leadStatusBucketCondition } from '../constants/leadStatus';
import { orgIdVariants, staffTeamQuery } from '../utils/crmStaff';
import { isOnlineTeamDepartment, loadOnlineTeamUserIds } from '../utils/leadRepSlot';
import { ensureSoldCreditSaved } from './leadSoldCredit.service';

export type OnlineRepMoveSplitLeads = 'promote' | 'leave';

export type OnlineRepMoveOrg = {
  organizationId: string;
  onlineTeam: number;
  candidates: number;
  moved: string[];
  partnerPromoted: string[];
  splitRemoved: string[];
  leftForManager: string[];
  alreadyHasOnlineRep: string[];
  changedMeanwhile: number;
};

type MoveKind = 'moved' | 'partnerPromoted' | 'splitRemoved';

const SAMPLE_IDS = 20;

const idOf = (value: unknown): string => {
  const id = value ? String((value as any)?._id ?? value) : '';
  return mongoose.isValidObjectId(id) ? id : '';
};

async function orgsWithOnlineTeam(): Promise<string[]> {
  const [crmRows, userRows] = await Promise.all([
    CrmUser.aggregate([
      { $match: { department: { $exists: true, $nin: [null, ''] } } },
      { $group: { _id: { org: '$organizationId', department: '$department' } } },
    ]),
    User.aggregate([
      { $match: { 'personalInfo.department': { $exists: true, $nin: [null, ''] } } },
      { $group: { _id: { org: '$organizationId', department: '$personalInfo.department' } } },
    ]),
  ]);
  const orgs = new Set<string>();
  for (const row of [...crmRows, ...userRows] as any[]) {
    const org = idOf(row?._id?.org);
    if (org && isOnlineTeamDepartment(row?._id?.department)) orgs.add(org);
  }
  return Array.from(orgs).sort();
}

async function writeMove(orgId: string, lead: any, kind: MoveKind, onlineId: string, partnerId: string, now: Date): Promise<boolean> {
  await ensureSoldCreditSaved(orgId, lead._id, now);
  const online = new mongoose.Types.ObjectId(onlineId);
  const partner = partnerId ? new mongoose.Types.ObjectId(partnerId) : null;
  const filter = {
    _id: lead._id,
    organizationId: { $in: orgIdVariants(orgId) },
    assignedTo: online,
    status: lead.status,
    onlineRep: null,
    'combinedInto.leadId': { $exists: false },
    ...(partner ? { 'splitRep.userId': partner } : { 'splitRep.userId': { $exists: false } }),
  };
  const onlineEntry = { from: null, to: online, changedAt: now, via: 'move_script' };
  const splitEntry = partner
    ? { from: partner, fromName: lead.splitRep?.name || undefined, to: null, changedAt: now, reason: kind === 'partnerPromoted' ? 'reassigned' : 'unassigned' }
    : null;
  const update = kind === 'partnerPromoted'
    ? {
        $set: { assignedTo: partner, assignedAt: now, onlineRep: online, assignmentUnseenBy: null },
        $unset: { splitRep: '' },
        $push: { splitHistory: splitEntry, onlineRepHistory: onlineEntry },
      }
    : {
        $set: {
          assignedTo: null,
          assignedAt: null,
          onlineRep: online,
          ...(idOf(lead.assignmentUnseenBy) === onlineId ? { assignmentUnseenBy: null } : {}),
        },
        ...(splitEntry ? { $unset: { splitRep: '' } } : {}),
        $push: { onlineRepHistory: onlineEntry, ...(splitEntry ? { splitHistory: splitEntry } : {}) },
      };
  const result = await Lead.updateOne(filter, update);
  return result.modifiedCount === 1;
}

async function moveOrg(orgId: string, apply: boolean, splitLeads: OnlineRepMoveSplitLeads, now: Date): Promise<OnlineRepMoveOrg | null> {
  const onlineIds = await loadOnlineTeamUserIds(orgId, { includeInactive: true });
  if (!onlineIds.size) return null;
  const result: OnlineRepMoveOrg = {
    organizationId: orgId,
    onlineTeam: onlineIds.size,
    candidates: 0,
    moved: [],
    partnerPromoted: [],
    splitRemoved: [],
    leftForManager: [],
    alreadyHasOnlineRep: [],
    changedMeanwhile: 0,
  };
  const leads: any[] = await Lead.find({
    organizationId: { $in: orgIdVariants(orgId) },
    assignedTo: { $in: Array.from(onlineIds).map((id) => new mongoose.Types.ObjectId(id)) },
    'combinedInto.leadId': { $exists: false },
    status: leadStatusBucketCondition('open') as Record<string, unknown>,
  })
    .select('_id assignedTo status onlineRep splitRep assignmentUnseenBy')
    .sort({ _id: 1 })
    .lean();
  result.candidates = leads.length;

  const partnerIds = Array.from(new Set(leads.map((lead) => idOf(lead.splitRep?.userId)).filter(Boolean)));
  const activePartners = new Set<string>(
    partnerIds.length
      ? ((await User.find({ _id: { $in: partnerIds }, ...staffTeamQuery(orgId) }).select('_id').lean()) as any[]).map((user) => String(user._id))
      : [],
  );

  for (const lead of leads) {
    const leadId = String(lead._id);
    if (idOf(lead.onlineRep)) {
      result.alreadyHasOnlineRep.push(leadId);
      continue;
    }
    const onlineId = idOf(lead.assignedTo);
    const partnerId = idOf(lead.splitRep?.userId);
    let kind: MoveKind = 'moved';
    if (partnerId) {
      if (splitLeads === 'leave') {
        result.leftForManager.push(leadId);
        continue;
      }
      kind = activePartners.has(partnerId) && !onlineIds.has(partnerId) && partnerId !== onlineId ? 'partnerPromoted' : 'splitRemoved';
    }
    if (!apply) {
      result[kind].push(leadId);
      continue;
    }
    if (await writeMove(orgId, lead, kind, onlineId, partnerId, now)) result[kind].push(leadId);
    else result.changedMeanwhile += 1;
  }
  return result;
}

export async function moveOnlineTeamToOnlineRep(input: {
  apply: boolean;
  organizationId?: string;
  splitLeads: OnlineRepMoveSplitLeads;
}): Promise<OnlineRepMoveOrg[]> {
  const orgs = input.organizationId ? [String(input.organizationId)] : await orgsWithOnlineTeam();
  const now = new Date();
  const results: OnlineRepMoveOrg[] = [];
  for (const orgId of orgs) {
    if (!mongoose.isValidObjectId(orgId)) continue;
    const result = await moveOrg(orgId, input.apply, input.splitLeads, now);
    if (result) results.push(result);
  }
  return results;
}

export function onlineRepMoveReportLines(
  results: OnlineRepMoveOrg[],
  options: { apply: boolean; splitLeads: OnlineRepMoveSplitLeads; organizationId?: string },
): string[] {
  const lines: string[] = [
    options.apply ? 'APPLY: saving changes.' : 'PREVIEW ONLY: nothing will be saved. Add --apply to save.',
    options.organizationId ? `Dealership: ${options.organizationId}` : 'Dealership: all',
    options.splitLeads === 'leave'
      ? 'Split deals: left as they are, listed for a manager.'
      : 'Split deals: the split partner becomes the sales rep when they are active and not Online Team.',
  ];
  const bucket = (label: string, ids: string[]) => {
    lines.push(`  ${label}: ${ids.length}`);
    for (const id of ids.slice(0, SAMPLE_IDS)) lines.push(`    - ${id}`);
    if (ids.length > SAMPLE_IDS) lines.push(`    ... and ${ids.length - SAMPLE_IDS} more`);
  };
  if (!results.length) lines.push('', 'No dealership has Online Team members.');
  for (const org of results) {
    lines.push('', `Dealership ${org.organizationId}`);
    lines.push(`  Online Team people: ${org.onlineTeam}`);
    lines.push(`  Open leads with an Online Team sales rep: ${org.candidates}`);
    bucket(options.apply ? 'Moved to the online rep spot' : 'Will move to the online rep spot', org.moved);
    bucket(options.apply ? 'Split partner made the sales rep' : 'Split partner will be the sales rep', org.partnerPromoted);
    bucket(options.apply ? 'Split removed' : 'Split will be removed', org.splitRemoved);
    bucket('Split deals left for a manager', org.leftForManager);
    bucket('Skipped, already has an online rep', org.alreadyHasOnlineRep);
    if (options.apply) lines.push(`  Changed during the run and skipped: ${org.changedMeanwhile}`);
  }
  lines.push('', options.apply ? 'Done. Changes saved.' : 'Preview finished. Nothing was saved.');
  return lines;
}
