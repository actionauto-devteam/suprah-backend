import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import Lead from '../models/lead.model';
import Appointment from '../models/Appointment.model';
import AiAgentTask from '../models/AiAgentTask.model';
import LeadFollowUpTask from '../models/LeadFollowUpTask.model';
import { Conversation } from '../models/communication.model';
import WebChatSession from '../models/WebChatSession.model';
import LeadInquiry from '../models/LeadInquiry.model';
import LeadCombineRun from '../models/LeadCombineRun.model';
import LeadCombineRecord from '../models/LeadCombineRecord.model';
import LeadIntakeAudit from '../models/LeadIntakeAudit.model';
import LeadIntakeControl from '../models/LeadIntakeControl.model';
import User from '../models/User.model';
import { LIFECYCLE_ACTIVE_STATUSES, leadStatusBucketCondition } from '../constants/leadStatus';
import { staffName } from '../utils/crmStaff';
import { effectiveContact } from './leadLifecycle.service';
import { newestFirst } from './leadIntakeDecision';
import { leadIntakeLockKeys, withLeadIntakeLock } from './leadIntakeLock.service';
import { getLeadIntakeMode, onLeadIntakeResumed } from './leadIntakeControl.service';
import { emitToOrg } from '../utils/socketEmitter';
import { moveLeadAwaitingReply } from '../utils/leadActivity';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';
import { clearSplitAfterOwnerChange, isSoldStatus } from './leadSplit.service';
import { ensureSoldCreditSaved } from './leadSoldCredit.service';

export const MAX_COMBINE_GROUP_SIZE = 10;
const MAX_SCANNED_LEADS = 50_000;
const RUN_LEASE_MS = 10 * 60 * 1000;
export const MAX_COMBINE_RUN_ATTEMPTS = 3;
const UPCOMING_APPOINTMENT_STATUSES = ['scheduled', 'confirmed'];
const GROUP_FIELDS = '_id phone email normalizedPhone normalizedEmail identityEmailExcluded createdAt';
const COMBINE_FIELDS = `${GROUP_FIELDS} status assignedTo onlineRep splitRep inquiryCount lastInquiryAt`;

export interface GroupableLead {
  leadId: string;
  phone: string | null;
  email: string | null;
  createdAt?: Date | null;
}

export interface CombineResult {
  mainLeadId: string;
  combinedLeadIds: string[];
}

const toGroupable = (doc: any): GroupableLead => {
  const contact = effectiveContact(doc);
  return {
    leadId: String(doc._id),
    phone: contact.normalizedPhone,
    email: contact.normalizedEmail,
    createdAt: doc.createdAt ? new Date(doc.createdAt) : null,
  };
};

export function groupDuplicateLeads(leads: GroupableLead[]): string[][] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    let current = id;
    while (parent.get(current) !== root) {
      const next = parent.get(current) as string;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const byId = new Map<string, GroupableLead>();
  for (const lead of leads) {
    byId.set(lead.leadId, lead);
    parent.set(lead.leadId, lead.leadId);
  }
  const keyOwner = new Map<string, string>();
  for (const lead of byId.values()) {
    for (const key of [lead.phone ? `phone:${lead.phone}` : null, lead.email ? `email:${lead.email}` : null]) {
      if (!key) continue;
      const owner = keyOwner.get(key);
      if (!owner) {
        keyOwner.set(key, lead.leadId);
        continue;
      }
      const a = find(lead.leadId);
      const b = find(owner);
      if (a !== b) parent.set(a, b);
    }
  }
  const groups = new Map<string, GroupableLead[]>();
  for (const lead of byId.values()) {
    const root = find(lead.leadId);
    groups.set(root, [...(groups.get(root) || []), lead]);
  }
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .map((group) => [...group].sort(newestFirst).map((lead) => lead.leadId));
}

async function loadGroupableLeads(organizationId: string) {
  const docs = await Lead.find({
    organizationId,
    status: { $in: LIFECYCLE_ACTIVE_STATUSES },
    intakeIdentity: { $ne: 'unverified' },
    'combinedInto.leadId': { $exists: false },
  })
    .select(GROUP_FIELDS)
    .limit(MAX_SCANNED_LEADS + 1)
    .lean();
  return { leads: docs.slice(0, MAX_SCANNED_LEADS).map(toGroupable), complete: docs.length <= MAX_SCANNED_LEADS };
}

export async function previewDuplicateLeads(organizationId: string) {
  const { leads, complete } = await loadGroupableLeads(organizationId);
  const groups = groupDuplicateLeads(leads);
  const ready = groups.filter((group) => group.length <= MAX_COMBINE_GROUP_SIZE);
  return {
    customers: ready.length,
    leads: ready.reduce((total, group) => total + group.length - 1, 0),
    skippedGroups: groups.length - ready.length,
    complete,
  };
}

export const MAX_POSSIBLE_DUPLICATES = 5;

export interface PossibleDuplicateLead {
  id: string;
  name: string;
  status: string;
  assignedRepName: string | null;
  matchedOn: 'phone' | 'email';
}

const OPEN_LEAD_STATUS = leadStatusBucketCondition('open') as { $nin: string[] };

export const isOpenLeadStatus = (status: unknown) => !OPEN_LEAD_STATUS.$nin.includes(String(status || ''));

export async function findOpenContactMatches(
  organizationId: string,
  contact: { normalizedPhone: string | null; normalizedEmail: string | null },
  options: { excludeLeadId?: string; skipUnverified?: boolean } = {},
): Promise<PossibleDuplicateLead[]> {
  const keys: Array<{ field: 'normalizedPhone' | 'normalizedEmail'; value: string; matchedOn: 'phone' | 'email' }> = [];
  if (contact.normalizedPhone) keys.push({ field: 'normalizedPhone', value: contact.normalizedPhone, matchedOn: 'phone' });
  if (contact.normalizedEmail) keys.push({ field: 'normalizedEmail', value: contact.normalizedEmail, matchedOn: 'email' });
  if (!keys.length) return [];
  const base: Record<string, unknown> = {
    organizationId,
    status: OPEN_LEAD_STATUS,
    'combinedInto.leadId': { $exists: false },
    ...(options.excludeLeadId ? { _id: { $ne: options.excludeLeadId } } : {}),
    ...(options.skipUnverified ? { intakeIdentity: { $ne: 'unverified' } } : {}),
  };
  const found = await Promise.all(keys.map(async (key) => {
    const docs = await Lead.find({ ...base, [key.field]: key.value })
      .select('_id firstName lastName status assignedTo createdAt')
      .sort({ createdAt: -1 })
      .limit(MAX_POSSIBLE_DUPLICATES)
      .lean();
    return docs.map((doc: any) => ({ doc, matchedOn: key.matchedOn }));
  }));
  const byId = new Map<string, { doc: any; matchedOn: 'phone' | 'email' }>();
  for (const entry of found.flat()) {
    if (!byId.has(String(entry.doc._id))) byId.set(String(entry.doc._id), entry);
  }
  const picked = [...byId.values()]
    .sort((a, b) => new Date(b.doc.createdAt || 0).getTime() - new Date(a.doc.createdAt || 0).getTime())
    .slice(0, MAX_POSSIBLE_DUPLICATES);
  const repIds = [...new Set(picked.map((entry) => entry.doc.assignedTo).filter(Boolean).map(String))];
  const reps: any[] = repIds.length ? await User.find({ _id: { $in: repIds } }).select('name email').lean() : [];
  const repNames = new Map(reps.map((rep) => [String(rep._id), staffName(rep)]));
  return picked.map(({ doc, matchedOn }) => ({
    id: String(doc._id),
    name: [doc.firstName, doc.lastName].filter(Boolean).join(' ').trim() || 'No name',
    status: String(doc.status || ''),
    assignedRepName: doc.assignedTo ? repNames.get(String(doc.assignedTo)) || null : null,
    matchedOn,
  }));
}

export async function findPossibleDuplicatesForLead(organizationId: string, leadId: string): Promise<PossibleDuplicateLead[]> {
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const lead: any = await Lead.findOne({ _id: leadId, organizationId })
    .select(`${GROUP_FIELDS} status intakeIdentity combinedInto`)
    .lean();
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.combinedInto?.leadId || lead.intakeIdentity === 'unverified' || !isOpenLeadStatus(lead.status)) return [];
  return findOpenContactMatches(organizationId, effectiveContact(lead), { excludeLeadId: leadId, skipUnverified: true });
}

function lockKeysFor(docs: any[]): string[] {
  const keys = new Set<string>();
  for (const doc of docs) {
    const contact = effectiveContact(doc);
    for (const key of leadIntakeLockKeys({ phone: contact.normalizedPhone, email: contact.normalizedEmail })) keys.add(key);
  }
  return [...keys];
}

async function moveRecords(model: any, filter: Record<string, unknown>, mainLeadId: mongoose.Types.ObjectId) {
  const found: any[] = await model.find(filter).select('_id leadId').lean();
  if (found.length) await model.updateMany({ _id: { $in: found.map((entry) => entry._id) } }, { $set: { leadId: mainLeadId } });
  return found.map((entry) => ({ id: entry._id, fromLeadId: entry.leadId }));
}

type StaffActor = { userId?: string | null; name?: string | null };

async function combineWithinLock(
  organizationId: string,
  docs: any[],
  options: { runId?: string | null; confirmHeld: () => Promise<void>; mainLeadId?: string; actor?: StaffActor; note?: string | null },
): Promise<CombineResult | null> {
  const ordered = [...docs].sort((a, b) => newestFirst(toGroupable(a), toGroupable(b)));
  const main = options.mainLeadId ? docs.find((doc) => String(doc._id) === options.mainLeadId) : ordered[0];
  const duplicates = options.mainLeadId ? docs.filter((doc) => String(doc._id) !== options.mainLeadId) : ordered.slice(1);
  if (!main || !duplicates.length) return null;
  const staff = options.actor || null;
  const changedBy = staff?.userId && mongoose.isValidObjectId(staff.userId) ? new mongoose.Types.ObjectId(staff.userId) : undefined;
  const historyReason = staff
    ? `Merged into lead ${main._id}${staff.name ? ` by ${staff.name}` : ''}${options.note ? `: ${options.note}` : ''}`
    : `Combined into lead ${main._id}`;
  await options.confirmHeld();
  const record = await LeadCombineRecord.create({
    organizationId,
    runId: options.runId || null,
    mainLeadId: main._id,
    combinedLeads: duplicates.map((doc) => ({ leadId: doc._id, previousStatus: doc.status })),
    moved: { appointments: [], aiTasks: [], conversations: [], webChatSessions: [], followUps: [] },
    mainBefore: {
      assignedTo: main.assignedTo || null,
      inquiryCount: main.inquiryCount ?? null,
      intakeIdentity: main.intakeIdentity || null,
      onlineRep: main.onlineRep || null,
    },
    mainAfter: {},
    state: 'applying',
  });

  const now = new Date();
  const combined: any[] = [];
  for (const doc of duplicates) {
    const result = await Lead.updateOne(
      { _id: doc._id, organizationId, status: doc.status, 'combinedInto.leadId': { $exists: false } },
      {
        $set: { status: 'Closed', combinedInto: { leadId: main._id, at: now, previousStatus: doc.status } },
        $push: { statusHistory: { from: doc.status, to: 'Closed', changedAt: now, ...(changedBy ? { changedBy } : {}), reason: historyReason } },
      },
    );
    if (result.modifiedCount === 1) combined.push(doc);
  }
  if (!combined.length) {
    await LeadCombineRecord.deleteOne({ _id: record._id });
    return null;
  }

  const combinedIds = combined.map((doc) => doc._id);
  const orgIds = { $in: [organizationId, new mongoose.Types.ObjectId(organizationId)] };
  const [appointments, aiTasks, conversations, webChatSessions, followUps] = await Promise.all([
    moveRecords(Appointment, {
      organizationId: String(organizationId),
      leadId: { $in: combinedIds },
      status: { $in: UPCOMING_APPOINTMENT_STATUSES },
      startTime: { $gte: now },
    }, main._id),
    moveRecords(AiAgentTask, { organizationId: String(organizationId), leadId: { $in: combinedIds }, status: 'pending' }, main._id),
    moveRecords(Conversation, { orgId: orgIds, leadId: { $in: combinedIds } }, main._id),
    moveRecords(WebChatSession, { organizationId: String(organizationId), leadId: { $in: combinedIds } }, main._id),
    moveRecords(LeadFollowUpTask, { organizationId, leadId: { $in: combinedIds }, status: 'open' }, main._id),
  ]);

  const inquiryCount = [main, ...combined].reduce((total, doc) => total + (doc.inquiryCount || 1), 0);
  const lastInquiryAt = [main, ...combined]
    .map((doc) => new Date(doc.lastInquiryAt || doc.createdAt || 0).getTime())
    .reduce((latest, time) => Math.max(latest, time), 0);
  const mainOnlineId = String(main.onlineRep || '');
  let newAssignee = main.assignedTo
    ? null
    : combined.find((doc) => doc.assignedTo && String(doc.assignedTo) !== mainOnlineId)?.assignedTo || null;
  const salesIds = [String(newAssignee || main.assignedTo || ''), String(main.splitRep?.userId || '')];
  const onlineCandidates = main.onlineRep
    ? []
    : combined.map((doc) => doc.onlineRep).filter((id) => id && !salesIds.includes(String(id)));
  const activeOnline = onlineCandidates.length
    ? new Set((await User.find({ _id: { $in: onlineCandidates }, isActive: { $ne: false } }).select('_id').lean()).map((user: any) => String(user._id)))
    : new Set<string>();
  let newOnline = onlineCandidates.find((id) => activeOnline.has(String(id))) || null;
  const mainContact = effectiveContact(main);
  const phoneDonor = !mainContact.normalizedPhone && !String(main.phone || '').trim()
    ? combined.find((doc) => effectiveContact(doc).normalizedPhone)
    : null;
  const emailDonor = !main.identityEmailExcluded && !mainContact.normalizedEmail && !String(main.email || '').trim()
    ? combined.find((doc) => effectiveContact(doc).normalizedEmail)
    : null;
  const filledContact = { phone: phoneDonor ? String(phoneDonor.phone) : null, email: emailDonor ? String(emailDonor.email) : null };
  const confirmsChat = Boolean(staff) && main.intakeIdentity === 'unverified';
  await Lead.findOneAndUpdate(
    { _id: main._id, organizationId },
    {
      ...(confirmsChat ? { $unset: { intakeIdentity: 1 } } : {}),
      $set: {
        ...(confirmsChat ? { 'customerLink.status': 'pending', 'customerLink.nextRetryAt': now } : {}),
        inquiryCount,
        ...(lastInquiryAt ? { lastInquiryAt: new Date(lastInquiryAt) } : {}),
        ...(phoneDonor ? { phone: phoneDonor.phone, normalizedPhone: effectiveContact(phoneDonor).normalizedPhone } : {}),
        ...(emailDonor ? { email: emailDonor.email, normalizedEmail: effectiveContact(emailDonor).normalizedEmail } : {}),
      },
    },
  );
  if (newAssignee) {
    await ensureSoldCreditSaved(organizationId, main._id, now);
    const filled = await Lead.updateOne(
      { _id: main._id, organizationId, assignedTo: null, onlineRep: { $ne: newAssignee } },
      {
        $set: { assignedTo: newAssignee, assignedAt: now },
        $push: { assignmentHistory: { from: null, to: newAssignee, changedAt: now } },
      },
    );
    if (filled.modifiedCount === 0) newAssignee = null;
  }
  if (newOnline) {
    const filled = await Lead.updateOne(
      { _id: main._id, organizationId, onlineRep: null, assignedTo: { $ne: newOnline }, 'splitRep.userId': { $ne: newOnline } },
      {
        $set: { onlineRep: newOnline },
        $push: {
          onlineRepHistory: {
            from: null,
            to: newOnline,
            changedAt: now,
            ...(changedBy ? { changedBy } : {}),
            ...(staff?.name ? { changedByName: String(staff.name).slice(0, 120) } : {}),
            via: 'combine',
          },
        },
      },
    );
    if (filled.modifiedCount === 0) newOnline = null;
  }
  await moveLeadAwaitingReply(combinedIds, main._id, organizationId);

  await LeadCombineRecord.updateOne(
    { _id: record._id },
    {
      $set: {
        state: 'applied',
        combinedLeads: combined.map((doc) => ({ leadId: doc._id, previousStatus: doc.status })),
        moved: { appointments, aiTasks, conversations, webChatSessions, followUps },
        mainAfter: { assignedTo: newAssignee || main.assignedTo || null, inquiryCount, onlineRep: newOnline || main.onlineRep || null },
        filledContact,
      },
    },
  );
  if (staff) await settleChatReviews(organizationId, main, combined, staff, now);
  await LeadIntakeAudit.create({
    organizationId,
    event: 'duplicates_combined',
    actor: staff
      ? { kind: 'staff', userId: staff.userId || null, name: staff.name || null }
      : { kind: 'system', userId: null, name: 'Automatic lead matching' },
    leadId: main._id,
    reason: staff
      ? `Merged ${combinedIds.map(String).join(', ')} into this lead by hand${options.note ? `: ${options.note}` : ''}`
      : `Combined ${combined.length} duplicate ${combined.length === 1 ? 'lead' : 'leads'} into this lead: ${combinedIds.map(String).join(', ')}`,
  });
  for (const id of [main._id, ...combinedIds]) {
    emitToOrg(organizationId, 'lead:update', { _id: String(id), leadId: String(id) });
  }
  return { mainLeadId: String(main._id), combinedLeadIds: combinedIds.map(String) };
}

async function settleChatReviews(organizationId: string, main: any, combined: any[], staff: StaffActor, now: Date) {
  const combinedIds = new Set(combined.map((doc) => String(doc._id)));
  for (const doc of [main, ...combined]) {
    if (doc.intakeIdentity !== 'unverified' || !doc.sourceInquiryId) continue;
    const isMain = String(doc._id) === String(main._id);
    const inquiry: any = await LeadInquiry.findOne({
      _id: doc.sourceInquiryId,
      organizationId,
      'review.state': 'pending',
      'review.kind': 'possible_match',
    })
      .select('review.candidateLeadIds')
      .lean();
    if (!inquiry) continue;
    if (isMain && !(inquiry.review?.candidateLeadIds || []).some((id: unknown) => combinedIds.has(String(id)))) continue;
    const settled = await LeadInquiry.updateOne(
      { _id: inquiry._id, organizationId, 'review.state': 'pending' },
      {
        $set: {
          'review.state': 'resolved',
          'review.resolution': 'associated',
          'review.resolvedBy': { userId: staff.userId || undefined, name: staff.name || undefined },
          'review.resolvedAt': now,
          'review.note': `Combined with lead ${isMain ? [...combinedIds].join(', ') : String(main._id)}`,
        },
        $inc: { version: 1 },
      },
    );
    if (settled.modifiedCount !== 1) continue;
    await LeadIntakeAudit.create({
      organizationId,
      event: 'review_resolved',
      actor: { kind: 'staff', userId: staff.userId || null, name: staff.name || null },
      inquiryId: inquiry._id,
      leadId: main._id,
      resolution: 'associated',
      reason: 'Settled by combining the leads',
    }).catch((err) => logger.warn({ err, inquiryId: String(inquiry._id) }, '[LeadCombine] Review audit was not saved'));
    emitToOrg(organizationId, 'lead:review', { inquiryId: String(inquiry._id), resolved: true });
  }
}

export async function combineLeadGroup(
  organizationId: string,
  leadIds: string[],
  options: { runId?: string | null } = {},
): Promise<CombineResult[]> {
  const docs = await Lead.find({ _id: { $in: leadIds }, organizationId }).select(GROUP_FIELDS).lean();
  const keys = lockKeysFor(docs);
  if (docs.length < 2 || !keys.length) return [];
  return withLeadIntakeLock(organizationId, keys, async ({ confirmHeld }) => {
    const fresh = await Lead.find({
      _id: { $in: leadIds },
      organizationId,
      status: { $in: LIFECYCLE_ACTIVE_STATUSES },
      intakeIdentity: { $ne: 'unverified' },
      'combinedInto.leadId': { $exists: false },
    })
      .select(COMBINE_FIELDS)
      .lean();
    const byId = new Map(fresh.map((doc: any) => [String(doc._id), doc]));
    const results: CombineResult[] = [];
    for (const group of groupDuplicateLeads(fresh.map(toGroupable))) {
      if (group.length > MAX_COMBINE_GROUP_SIZE) continue;
      const result = await combineWithinLock(organizationId, group.map((id) => byId.get(id)), { runId: options.runId, confirmHeld });
      if (result) results.push(result);
    }
    return results;
  });
}

export async function combineLeadsManually(input: {
  organizationId: string;
  keepLeadId: string;
  mergeLeadId: string;
  actor: StaffActor;
  note?: string | null;
  allowSold?: boolean;
}): Promise<CombineResult> {
  const { organizationId } = input;
  const allowSold = input.allowSold !== false;
  const keepLeadId = String(input.keepLeadId || '');
  const mergeLeadId = String(input.mergeLeadId || '');
  if (!mongoose.isValidObjectId(keepLeadId) || !mongoose.isValidObjectId(mergeLeadId)) throw new ApiError(400, 'Pick the lead to merge.');
  if (keepLeadId === mergeLeadId) throw new ApiError(400, 'Pick a different lead.');
  const note = input.note ? String(input.note).replace(/\s+/g, ' ').trim().slice(0, 500) || null : null;
  const load = async () => Lead.find({ _id: { $in: [keepLeadId, mergeLeadId] }, organizationId })
    .select(`${COMBINE_FIELDS} intakeIdentity sourceInquiryId combinedInto`)
    .lean();
  const ensureMergeable = (docs: any[]) => {
    if (docs.length !== 2) throw new ApiError(404, 'That lead was not found.');
    if (docs.some((doc) => doc.combinedInto?.leadId)) {
      throw new ApiError(409, 'One of these leads was already merged into another lead. Open that lead instead.');
    }
    if (!allowSold && docs.some((doc) => isSoldStatus(doc.status))) {
      throw new ApiError(403, 'One of these leads is sold, so only a manager or an admin can combine it.');
    }
  };
  const first = await load();
  ensureMergeable(first);
  const run = async (confirmHeld: () => Promise<void>) => {
    const fresh = await load();
    ensureMergeable(fresh);
    const result = await combineWithinLock(organizationId, fresh, { mainLeadId: keepLeadId, actor: input.actor, note, confirmHeld });
    if (!result) throw new ApiError(409, 'These leads changed while you were merging. Refresh and try again.');
    return result;
  };
  const keys = lockKeysFor(first);
  const result = keys.length
    ? await withLeadIntakeLock(organizationId, keys, ({ confirmHeld }) => run(confirmHeld))
    : await run(async () => undefined);
  if (first.some((doc: any) => String(doc._id) === keepLeadId && doc.intakeIdentity === 'unverified')) {
    try {
      const { syncLeadCustomerSafely } = await import('./customerIdentity.service');
      await syncLeadCustomerSafely(organizationId, keepLeadId);
    } catch (err) {
      logger.warn({ err, leadId: keepLeadId }, '[LeadCombine] Customer record link will be retried');
    }
  }
  return result;
}

async function claimRun(organizationId: string, owner: string) {
  const now = new Date();
  const lease = { state: 'running' as const, owner, leaseUntil: new Date(now.getTime() + RUN_LEASE_MS), startedAt: now };
  const reclaimed = await LeadCombineRun.findOneAndUpdate(
    {
      organizationId,
      $or: [
        { state: 'failed', attempts: { $lt: MAX_COMBINE_RUN_ATTEMPTS } },
        { state: 'running', leaseUntil: { $lt: now } },
      ],
    },
    { $set: lease, $inc: { attempts: 1 } },
    { new: true },
  );
  if (reclaimed) return reclaimed;
  if (await LeadCombineRun.exists({ organizationId })) return null;
  try {
    return await LeadCombineRun.create({ organizationId, ...lease, attempts: 1 });
  } catch (err: any) {
    if (err?.code === 11000) return null;
    throw err;
  }
}

export async function runDuplicateCombine(organizationId: string) {
  if (String(process.env.LEAD_DUPLICATE_COMBINE || '').toLowerCase() === 'off') return null;
  if (!mongoose.isValidObjectId(organizationId)) return null;
  if ((await getLeadIntakeMode(organizationId)) !== 'active') return null;
  const owner = randomUUID();
  const run = await claimRun(organizationId, owner);
  if (!run) return null;
  const stats = { customers: 0, leadsCombined: 0, skippedGroups: 0, failedGroups: 0, complete: true };
  try {
    const { leads, complete } = await loadGroupableLeads(organizationId);
    stats.complete = complete;
    for (const group of groupDuplicateLeads(leads)) {
      if (group.length > MAX_COMBINE_GROUP_SIZE) {
        stats.skippedGroups += 1;
        continue;
      }
      await LeadCombineRun.updateOne({ _id: run._id, owner }, { $set: { leaseUntil: new Date(Date.now() + RUN_LEASE_MS) } });
      try {
        for (const result of await combineLeadGroup(organizationId, group, { runId: String(run._id) })) {
          stats.customers += 1;
          stats.leadsCombined += result.combinedLeadIds.length;
        }
      } catch (err) {
        stats.failedGroups += 1;
        logger.warn({ err, organizationId, leadIds: group }, '[LeadCombine] A duplicate group could not be combined');
      }
    }
    const retry = stats.failedGroups > 0 && run.attempts < MAX_COMBINE_RUN_ATTEMPTS;
    await LeadCombineRun.updateOne(
      { _id: run._id, owner },
      {
        $set: {
          state: retry ? 'failed' : 'done',
          finishedAt: new Date(),
          leaseUntil: null,
          skippedGroups: stats.skippedGroups,
          failedGroups: stats.failedGroups,
          error: stats.failedGroups
            ? `${stats.failedGroups} duplicate ${stats.failedGroups === 1 ? 'group' : 'groups'} could not be combined`
            : complete ? null : 'Only the first 50,000 open leads were checked',
        },
        $inc: { customers: stats.customers, leadsCombined: stats.leadsCombined },
      },
    );
    logger.info({ organizationId, ...stats }, '[LeadCombine] Duplicate leads combined');
    return stats;
  } catch (err: any) {
    await LeadCombineRun.updateOne(
      { _id: run._id, owner },
      { $set: { state: 'failed', leaseUntil: null, error: String(err?.message || err).slice(0, 500) }, $inc: { customers: stats.customers, leadsCombined: stats.leadsCombined } },
    ).catch(() => undefined);
    throw err;
  }
}

export async function runPendingDuplicateCombines() {
  const controls = await LeadIntakeControl.find({ mode: 'active' }).select('organizationId').lean();
  const results: Array<{ organizationId: string; stats: unknown }> = [];
  for (const control of controls) {
    const organizationId = String(control.organizationId);
    const stats = await runDuplicateCombine(organizationId).catch((err) => {
      logger.error({ err, organizationId }, '[LeadCombine] Duplicate combine failed');
      return null;
    });
    if (stats) results.push({ organizationId, stats });
  }
  return results;
}

export async function getDuplicateCombineStatus(organizationId: string) {
  const run: any = await LeadCombineRun.findOne({ organizationId }).lean();
  const summary = run
    ? {
        state: run.state,
        finishedAt: run.finishedAt || null,
        customers: run.customers || 0,
        leadsCombined: run.leadsCombined || 0,
        skippedGroups: run.skippedGroups || 0,
        failedGroups: run.failedGroups || 0,
      }
    : null;
  if (run?.state === 'done') return { run: summary, preview: null };
  return { run: summary, preview: await previewDuplicateLeads(organizationId) };
}

export async function combineInfoForLead(organizationId: string, lead: any) {
  if (lead?.combinedInto?.leadId) {
    const main: any = await Lead.findOne({ _id: lead.combinedInto.leadId, organizationId }).select('firstName lastName').lean();
    return {
      combinedInto: {
        leadId: String(lead.combinedInto.leadId),
        name: main ? [main.firstName, main.lastName].filter(Boolean).join(' ').trim() || 'Lead' : 'Lead',
        at: lead.combinedInto.at,
        via: lead.combinedInto.via === 'link' ? 'link' : 'combine',
      },
    };
  }
  const record: any = await LeadCombineRecord.findOne({ organizationId, mainLeadId: lead._id, state: 'applied' })
    .sort({ createdAt: -1 })
    .select('combinedLeads createdAt')
    .lean();
  return record ? { combined: { count: record.combinedLeads.length, at: record.createdAt } } : null;
}

const latestAppliedRecord = (organizationId: string, leadId: string) => LeadCombineRecord.findOne({
  organizationId,
  state: 'applied',
  $or: [{ mainLeadId: leadId }, { 'combinedLeads.leadId': leadId }],
})
  .sort({ createdAt: -1 })
  .lean();

const soldInCombine = (record: any, docs: any[]) =>
  record.combinedLeads.some((entry: any) => isSoldStatus(entry.previousStatus)) || docs.some((doc) => isSoldStatus(doc.status));

export async function undoNeedsManager(organizationId: string, leadId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(leadId)) return false;
  const record: any = await latestAppliedRecord(organizationId, leadId);
  if (!record) return false;
  const leadIds = [record.mainLeadId, ...record.combinedLeads.map((entry: any) => entry.leadId)];
  const docs = await Lead.find({ _id: { $in: leadIds }, organizationId }).select('status').lean();
  return soldInCombine(record, docs);
}

export async function undoLeadCombine(
  organizationId: string,
  leadId: string,
  actor: { userId?: string | null; name?: string | null },
  options: { allowSold?: boolean } = {},
) {
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const record: any = await latestAppliedRecord(organizationId, leadId);
  if (!record) throw new ApiError(404, 'There is no combined lead to undo here.');
  const leadIds = [record.mainLeadId, ...record.combinedLeads.map((entry: any) => entry.leadId)];
  const docs = await Lead.find({ _id: { $in: leadIds }, organizationId }).select(`${GROUP_FIELDS} status`).lean();
  if (options.allowSold === false && soldInCombine(record, docs)) {
    throw new ApiError(403, 'One of these leads is sold, so only a manager or an admin can undo this.');
  }
  const keys = lockKeysFor(docs);
  const run = async () => {
    const now = new Date();
    const claimed = await LeadCombineRecord.findOneAndUpdate(
      { _id: record._id, state: 'applied' },
      { $set: { state: 'undone', undoneAt: now, undoneBy: { userId: actor.userId || null, name: actor.name || null } } },
      { new: true },
    );
    if (!claimed) throw new ApiError(409, 'This combine was already undone.');
    const changedBy = actor.userId && mongoose.isValidObjectId(actor.userId) ? new mongoose.Types.ObjectId(actor.userId) : undefined;
    const restored: string[] = [];
    for (const entry of record.combinedLeads) {
      const result = await Lead.updateOne(
        { _id: entry.leadId, organizationId, 'combinedInto.leadId': record.mainLeadId },
        {
          $set: { status: entry.previousStatus },
          $unset: { combinedInto: 1 },
          $push: { statusHistory: { from: 'Closed', to: entry.previousStatus, changedAt: now, ...(changedBy ? { changedBy } : {}), reason: 'Combine undone' } },
        },
      );
      if (result.modifiedCount === 1) restored.push(String(entry.leadId));
    }
    const moveBack = async (model: any, moves: any[]) => {
      for (const move of moves) {
        await model.updateOne({ _id: move.id, leadId: record.mainLeadId }, { $set: { leadId: move.fromLeadId } });
      }
    };
    await moveBack(Appointment, record.moved?.appointments || []);
    await moveBack(AiAgentTask, record.moved?.aiTasks || []);
    await moveBack(Conversation, record.moved?.conversations || []);
    await moveBack(WebChatSession, record.moved?.webChatSessions || []);
    await moveBack(LeadFollowUpTask, record.moved?.followUps || []);

    const main: any = await Lead.findOne({ _id: record.mainLeadId, organizationId }).select('inquiryCount assignedTo onlineRep phone email').lean();
    if (main) {
      const set: Record<string, unknown> = {};
      const unset: Record<string, 1> = {};
      const push: Record<string, unknown> = {};
      if (main.inquiryCount === record.mainAfter?.inquiryCount) {
        if (record.mainBefore?.inquiryCount == null) unset.inquiryCount = 1;
        else set.inquiryCount = record.mainBefore.inquiryCount;
      }
      const assignedByCombine = record.mainAfter?.assignedTo && String(record.mainAfter.assignedTo) !== String(record.mainBefore?.assignedTo || '');
      if (assignedByCombine && String(main.assignedTo || '') === String(record.mainAfter.assignedTo)) {
        if (record.mainBefore?.assignedTo) set.assignedTo = record.mainBefore.assignedTo;
        else unset.assignedTo = 1;
      }
      if (record.filledContact?.phone && main.phone === record.filledContact.phone) {
        unset.phone = 1;
        unset.normalizedPhone = 1;
      }
      if (record.filledContact?.email && main.email === record.filledContact.email) {
        unset.email = 1;
        unset.normalizedEmail = 1;
      }
      if (record.mainBefore?.intakeIdentity === 'unverified') set.intakeIdentity = 'unverified';
      const onlineByCombine = record.mainAfter?.onlineRep && String(record.mainAfter.onlineRep) !== String(record.mainBefore?.onlineRep || '');
      if (onlineByCombine && String(main.onlineRep || '') === String(record.mainAfter.onlineRep)) {
        if (record.mainBefore?.onlineRep) set.onlineRep = record.mainBefore.onlineRep;
        else unset.onlineRep = 1;
        push.onlineRepHistory = {
          from: main.onlineRep,
          to: record.mainBefore?.onlineRep || null,
          changedAt: now,
          ...(changedBy ? { changedBy } : {}),
          ...(actor.name ? { changedByName: String(actor.name).slice(0, 120) } : {}),
          via: 'undo',
        };
      }
      if (Object.keys(set).length || Object.keys(unset).length) {
        if ('assignedTo' in set || 'assignedTo' in unset) await ensureSoldCreditSaved(organizationId, record.mainLeadId, now);
        await Lead.findOneAndUpdate(
          { _id: record.mainLeadId, organizationId },
          {
            ...(Object.keys(set).length ? { $set: set } : {}),
            ...(Object.keys(unset).length ? { $unset: unset } : {}),
            ...(Object.keys(push).length ? { $push: push } : {}),
          },
        );
      }
      if ('assignedTo' in set || 'assignedTo' in unset) {
        await clearSplitAfterOwnerChange(organizationId, record.mainLeadId, 'assignedTo' in set ? String(set.assignedTo) : null, { userId: actor.userId || null, name: actor.name || undefined });
      }
    }
    await LeadIntakeAudit.create({
      organizationId,
      event: 'duplicates_uncombined',
      actor: { kind: 'staff', userId: actor.userId || null, name: actor.name || null },
      leadId: record.mainLeadId,
      reason: `Undid the combine of ${restored.length} ${restored.length === 1 ? 'lead' : 'leads'}: ${restored.join(', ')}`,
    });
    for (const id of [String(record.mainLeadId), ...restored]) {
      emitToOrg(organizationId, 'lead:update', { _id: id, leadId: id });
    }
    return { mainLeadId: String(record.mainLeadId), restoredLeadIds: restored };
  };
  return keys.length ? withLeadIntakeLock(organizationId, keys, run) : run();
}

onLeadIntakeResumed((organizationId) => {
  runDuplicateCombine(organizationId).catch((err) =>
    logger.error({ err, organizationId }, '[LeadCombine] Duplicate combine after turning matching on failed'));
});
