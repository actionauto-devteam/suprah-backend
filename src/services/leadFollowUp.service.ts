import mongoose from 'mongoose';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import LeadFollowUpTask, { FollowUpStatus } from '../models/LeadFollowUpTask.model';
import Lead from '../models/lead.model';
import User from '../models/User.model';
import CrmUser from '../models/CrmUser.model';
import NotificationService from './notification.service';
import { ApiError } from '../utils/ApiError';
import { COMPANY_TZ, addDaysToDateStr } from '../utils/companyTimezone';
import { orgIdVariants, resolveCrmStaff } from '../utils/crmStaff';
import logger from '../utils/logger';

export const FOLLOW_UP_PRESETS = ['1h', 'later_today', 'tomorrow_morning'] as const;
export type FollowUpPreset = (typeof FOLLOW_UP_PRESETS)[number];
export const FOLLOW_UP_NOTE_MAX = 500;
export const LATER_TODAY_HOUR = 17;
export const MORNING_HOUR = 9;
const MAX_OPEN_PER_OWNER = 500;
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const SWEEP_BATCH = 100;
const CLAIM_LEASE_MS = 5 * 60 * 1000;
const MAX_NOTIFY_ATTEMPTS = 5;

export interface FollowUpView {
  id: string;
  leadId: string;
  customerName: string;
  phone: string;
  email: string;
  leadStatus: string;
  leadMissing: boolean;
  dueAt: string;
  note: string;
  status: FollowUpStatus;
  overdue: boolean;
  notifiedAt: string | null;
  doneAt: string | null;
  createdAt: string;
}

interface FollowUpViewer {
  ownerId: string;
  ownerIds: string[];
  name: string;
}

function companyDateStr(date: Date): string {
  return formatInTimeZone(date, COMPANY_TZ, 'yyyy-MM-dd');
}

function atCompanyTime(dateStr: string, hour: number): Date {
  return fromZonedTime(`${dateStr}T${String(hour).padStart(2, '0')}:00:00`, COMPANY_TZ);
}

export function presetDueAt(preset: FollowUpPreset, now: Date = new Date()): Date {
  if (preset === '1h') return new Date(now.getTime() + 60 * 60 * 1000);
  const today = companyDateStr(now);
  if (preset === 'later_today') {
    const at = atCompanyTime(today, LATER_TODAY_HOUR);
    if (at.getTime() - now.getTime() < 15 * 60 * 1000) throw new ApiError(400, 'It is too late for "Later today". Pick another time.');
    return at;
  }
  return atCompanyTime(addDaysToDateStr(today, 1), MORNING_HOUR);
}

function localDueAt(value: string): Date {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) throw new ApiError(400, 'Pick a day and time for the reminder.');
  const due = fromZonedTime(`${match[1]}T${match[2]}:${match[3]}:00`, COMPANY_TZ);
  if (Number.isNaN(due.getTime())) throw new ApiError(400, 'Pick a day and time for the reminder.');
  return due;
}

export function resolveDueAt(input: { preset?: unknown; dueLocal?: unknown }, now: Date = new Date()): Date {
  let due: Date;
  if (typeof input.preset === 'string' && input.preset) {
    if (!FOLLOW_UP_PRESETS.includes(input.preset as FollowUpPreset)) throw new ApiError(400, 'Pick a time for the reminder.');
    due = presetDueAt(input.preset as FollowUpPreset, now);
  } else if (typeof input.dueLocal === 'string' && input.dueLocal.trim()) {
    due = localDueAt(input.dueLocal);
  } else {
    throw new ApiError(400, 'Pick a time for the reminder.');
  }
  if (due.getTime() <= now.getTime() + 60 * 1000) throw new ApiError(400, 'Pick a time later than now.');
  if (due.getTime() > now.getTime() + MAX_AHEAD_MS) throw new ApiError(400, 'Pick a time within the next year.');
  return due;
}

async function followUpViewer(orgId: string, crmUser: any): Promise<FollowUpViewer> {
  const staff = await resolveCrmStaff(orgId, crmUser);
  const ids = [staff.actorId, staff.userId].filter((id): id is string => Boolean(id) && mongoose.isValidObjectId(id));
  if (!mongoose.isValidObjectId(staff.actorId)) throw new ApiError(401, 'Please authenticate');
  return { ownerId: staff.actorId, ownerIds: [...new Set(ids)], name: staff.name };
}

function customerName(lead: any): string {
  if (!lead) return 'Lead';
  return [lead.firstName, lead.lastName]
    .map((part: unknown) => String(part || '').trim())
    .filter((part: string) => part && part !== '-' && !/^unknown$/i.test(part))
    .join(' ') || String(lead.phone || lead.email || 'Lead');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function iso(value: unknown): string | null {
  return value ? new Date(value as Date).toISOString() : null;
}

function toView(task: any, lead: any, now: Date): FollowUpView {
  return {
    id: String(task._id),
    leadId: String(task.leadId),
    customerName: customerName(lead),
    phone: String(lead?.phone || ''),
    email: String(lead?.email || ''),
    leadStatus: String(lead?.status || ''),
    leadMissing: !lead,
    dueAt: new Date(task.dueAt).toISOString(),
    note: String(task.note || ''),
    status: task.status,
    overdue: task.status === 'open' && new Date(task.dueAt).getTime() <= now.getTime(),
    notifiedAt: iso(task.notifiedAt),
    doneAt: iso(task.doneAt),
    createdAt: iso(task.createdAt) || now.toISOString(),
  };
}

async function findLead(orgId: string, leadId: string) {
  return Lead.findOne({ _id: leadId, organizationId: { $in: orgIdVariants(orgId) } })
    .select('firstName lastName phone email status')
    .lean();
}

export async function createFollowUp(
  orgId: string,
  crmUser: any,
  input: { leadId?: unknown; preset?: unknown; dueLocal?: unknown; note?: unknown },
  now: Date = new Date(),
): Promise<FollowUpView> {
  const viewer = await followUpViewer(orgId, crmUser);
  const leadId = String(input.leadId || '');
  if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
  const lead = await findLead(orgId, leadId);
  if (!lead) throw new ApiError(404, 'Lead not found');
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (note.length > FOLLOW_UP_NOTE_MAX) throw new ApiError(400, `Keep the note under ${FOLLOW_UP_NOTE_MAX} characters.`);
  const dueAt = resolveDueAt(input, now);
  const open = await LeadFollowUpTask.countDocuments({ organizationId: orgId, ownerId: { $in: viewer.ownerIds }, status: 'open' });
  if (open >= MAX_OPEN_PER_OWNER) throw new ApiError(400, 'You have too many open reminders. Mark some as done first.');
  const task = await LeadFollowUpTask.create({
    organizationId: orgId,
    leadId,
    ownerId: viewer.ownerId,
    ownerName: viewer.name.slice(0, 200),
    dueAt,
    note,
    status: 'open',
  });
  return toView(task.toObject(), lead, now);
}

export async function listFollowUps(
  orgId: string,
  crmUser: any,
  query: { status?: unknown; leadId?: unknown; page?: unknown; limit?: unknown; q?: unknown },
  now: Date = new Date(),
) {
  const viewer = await followUpViewer(orgId, crmUser);
  const status: FollowUpStatus = query.status === 'done' ? 'done' : 'open';
  const filter: Record<string, unknown> = { organizationId: orgId, ownerId: { $in: viewer.ownerIds }, status };
  if (query.leadId !== undefined && query.leadId !== '') {
    const leadId = String(query.leadId);
    if (!mongoose.isValidObjectId(leadId)) throw new ApiError(404, 'Lead not found');
    filter.leadId = leadId;
  }
  const search = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : '';
  if (search) {
    const words = search.split(/\s+/).filter(Boolean).slice(0, 5);
    const leadIds = await LeadFollowUpTask.distinct('leadId', { organizationId: orgId, ownerId: { $in: viewer.ownerIds }, status });
    const matched: any[] = leadIds.length
      ? await Lead.find({
        _id: { $in: leadIds },
        organizationId: { $in: orgIdVariants(orgId) },
        $and: words.map((word) => {
          const pattern = new RegExp(escapeRegex(word), 'i');
          return { $or: [{ firstName: pattern }, { lastName: pattern }, { phone: pattern }, { email: pattern }] };
        }),
      }).select('_id').lean()
      : [];
    filter.$or = [{ note: new RegExp(escapeRegex(search), 'i') }, { leadId: { $in: matched.map((lead) => lead._id) } }];
  }
  const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 50));
  const requestedPage = Math.max(1, Math.floor(Number(query.page)) || 1);
  const [total, due] = await Promise.all([
    LeadFollowUpTask.countDocuments(filter),
    LeadFollowUpTask.countDocuments({ organizationId: orgId, ownerId: { $in: viewer.ownerIds }, status: 'open', dueAt: { $lte: now } }),
  ]);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, pages);
  const tasks: any[] = await LeadFollowUpTask.find(filter)
    .sort(status === 'open' ? { dueAt: 1, _id: 1 } : { doneAt: -1, _id: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();
  const leadIds = [...new Set(tasks.map((task) => String(task.leadId)))];
  const leads: any[] = leadIds.length
    ? await Lead.find({ _id: { $in: leadIds }, organizationId: { $in: orgIdVariants(orgId) } }).select('firstName lastName phone email status').lean()
    : [];
  const leadById = new Map(leads.map((lead) => [String(lead._id), lead]));
  return {
    items: tasks.map((task) => toView(task, leadById.get(String(task.leadId)) || null, now)),
    total,
    page,
    pages,
    due,
    asOf: now.toISOString(),
  };
}

export async function setFollowUpDone(orgId: string, crmUser: any, id: string, done: boolean, now: Date = new Date()): Promise<FollowUpView> {
  const viewer = await followUpViewer(orgId, crmUser);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Reminder not found');
  const task: any = await LeadFollowUpTask.findOneAndUpdate(
    { _id: id, organizationId: orgId, ownerId: { $in: viewer.ownerIds } },
    { $set: done ? { status: 'done', doneAt: now } : { status: 'open', doneAt: null } },
    { new: true },
  ).lean();
  if (!task) throw new ApiError(404, 'Reminder not found');
  return toView(task, await findLead(orgId, String(task.leadId)), now);
}

export async function deleteFollowUp(orgId: string, crmUser: any, id: string): Promise<void> {
  const viewer = await followUpViewer(orgId, crmUser);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Reminder not found');
  const result = await LeadFollowUpTask.deleteOne({ _id: id, organizationId: orgId, ownerId: { $in: viewer.ownerIds } });
  if (!result.deletedCount) throw new ApiError(404, 'Reminder not found');
}

async function ownerCanReceive(task: any): Promise<boolean> {
  const ownerId = String(task.ownerId);
  const user: any = await User.findById(ownerId).select('isActive organizationId').lean();
  const owner: any = user || await CrmUser.findById(ownerId).select('isActive isOffboarded organizationId').lean();
  if (!owner || owner.isActive === false || owner.isOffboarded === true) return false;
  return String(owner.organizationId) === String(task.organizationId);
}

async function notifyOwner(task: any): Promise<boolean> {
  if (!(await ownerCanReceive(task))) return false;
  const orgId = String(task.organizationId);
  const lead = await findLead(orgId, String(task.leadId));
  const name = customerName(lead);
  const note = String(task.note || '').trim();
  await NotificationService.createNotification({
    userId: String(task.ownerId),
    organizationId: orgId,
    type: 'reminder',
    title: `Reminder: ${name}`.slice(0, 200),
    message: (note || `You asked to be reminded about ${name}.`).slice(0, 1000),
    idempotencyKey: `lead-follow-up:${task._id}`,
    metadata: {
      kind: 'lead_follow_up',
      leadId: String(task.leadId),
      followUpId: String(task._id),
      customerName: name,
      route: `/crm/leads?leadId=${task.leadId}`,
    },
  });
  return true;
}

export async function sendDueFollowUps(now: Date = new Date(), limit: number = SWEEP_BATCH) {
  const stats = { sent: 0, skipped: 0, failed: 0 };
  const tried: mongoose.Types.ObjectId[] = [];
  const leaseCutoff = new Date(now.getTime() - CLAIM_LEASE_MS);
  for (let index = 0; index < limit; index += 1) {
    const task: any = await LeadFollowUpTask.findOneAndUpdate(
      {
        _id: { $nin: tried },
        status: 'open',
        notifiedAt: null,
        dueAt: { $lte: now },
        notifyAttempts: { $not: { $gte: MAX_NOTIFY_ATTEMPTS } },
        $or: [{ claimedAt: null }, { claimedAt: { $lte: leaseCutoff } }],
      },
      { $set: { claimedAt: now }, $inc: { notifyAttempts: 1 } },
      { sort: { dueAt: 1 }, new: true },
    ).lean();
    if (!task) break;
    tried.push(task._id);
    try {
      const sent = await notifyOwner(task);
      await LeadFollowUpTask.updateOne({ _id: task._id, claimedAt: now }, { $set: { notifiedAt: now, claimedAt: null } });
      if (sent) stats.sent += 1;
      else stats.skipped += 1;
    } catch (err) {
      stats.failed += 1;
      await LeadFollowUpTask.updateOne({ _id: task._id, claimedAt: now }, { $set: { claimedAt: null } }).catch(() => undefined);
      logger.error({ err, followUpId: String(task._id), attempt: task.notifyAttempts }, '[LeadFollowUp] Could not send the reminder, will try again');
    }
  }
  return stats;
}
