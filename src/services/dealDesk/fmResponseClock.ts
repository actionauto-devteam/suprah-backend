/**
 * Finance Manager response clock.
 *
 * DEAL_DESK_FM_RESPONSE_CLOCK defaults ON. Set it to false, 0, off, or no to
 * turn the clock, the chips, reassignment, and the scoreboard off.
 *
 * First action: 15 business minutes. After that, 30 business minutes between
 * steps. The clock pauses outside business hours. Defaults: Mon–Sat
 * 10:00–19:30 America/Denver.
 *
 * Never runs on signed, funded, cancelled, or dead deals. Only an open deal
 * with an assigned Finance Manager.
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskEvent, DealDeskFmPresence, DealDeskSettings } from '../../models/DealDeskSupport.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import CrmUser from '../../models/CrmUser.model';
import Notification from '../../models/Notification.model';
import SupraSpaceConversation from '../../models/SupraSpaceConversation.model';
import { envEnabled } from '../../utils/envFlag';
import { ApiError } from '../../utils/ApiError';
import { OPEN_STAGES } from './constants';
async function clockQueue() {
  return import('./queue');
}

async function clockRealtime() {
  return import('./realtime');
}

export const FM_CLOCK_FIRST_MINUTES = 15;
export const FM_CLOCK_STEP_MINUTES = 30;
export const FM_CLOCK_WARN_MINUTES = 10;
export const FM_CLOCK_MAX_REASSIGNMENTS = 2;
export const FM_CLOCK_EXISTING_GRACE_MINUTES = 15;

export const DEFAULT_FM_CLOCK_HOURS = {
  timezone: 'America/Denver',
  days: [1, 2, 3, 4, 5, 6],
  start: '10:00',
  end: '19:30',
};

export interface FmClockHours {
  timezone: string;
  days: number[];
  start: string;
  end: string;
}

export interface FmClockState {
  fmId?: string;
  fmName?: string;
  startedAt?: Date | string;
  lastActionAt?: Date | string | null;
  deadlineAt?: Date | string;
  phase?: 'first' | 'step';
  reassignmentCount?: number;
  blocked?: Array<{ fmId: string; day: string }>;
  previousFmId?: string;
  previousFmName?: string;
  escalatedAt?: Date | string | null;
  jasonFlag?: boolean;
  firstResponseMs?: number | null;
  forceExpiredAt?: Date | string | null;
  hours?: FmClockHours;
  lastReassignedAt?: Date | string | null;
  assignedAt?: Date | string | null;
}

export const FM_CLOCK_SWEEP_GAP_MS = 3 * 60 * 1000;
export const FM_CLOCK_REASSIGN_COOLDOWN_MINUTES = 30;

export function fmResponseClockEnabled(): boolean {
  return envEnabled('DEAL_DESK_FM_RESPONSE_CLOCK');
}

export function normalizeHours(raw?: Partial<FmClockHours> | null): FmClockHours {
  const days = Array.isArray(raw?.days) ? raw!.days.map(Number).filter((day) => day >= 0 && day <= 6) : DEFAULT_FM_CLOCK_HOURS.days;
  return {
    timezone: String(raw?.timezone || DEFAULT_FM_CLOCK_HOURS.timezone),
    days: days.length ? days : DEFAULT_FM_CLOCK_HOURS.days,
    start: /^\d{2}:\d{2}$/.test(String(raw?.start || '')) ? String(raw!.start) : DEFAULT_FM_CLOCK_HOURS.start,
    end: /^\d{2}:\d{2}$/.test(String(raw?.end || '')) ? String(raw!.end) : DEFAULT_FM_CLOCK_HOURS.end,
  };
}

function partsInZone(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const bag: Record<string, string> = {};
  for (const part of fmt.formatToParts(date)) bag[part.type] = part.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(bag.weekday);
  return {
    weekday,
    dayKey: `${bag.year}-${bag.month}-${bag.day}`,
    minutes: Number(bag.hour) * 60 + Number(bag.minute),
  };
}

function parseHm(value: string): number {
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
}

export function localDayKey(date: Date, timeZone = DEFAULT_FM_CLOCK_HOURS.timezone): string {
  return partsInZone(date, timeZone).dayKey;
}

export function isBusinessOpen(date: Date, hours: FmClockHours = DEFAULT_FM_CLOCK_HOURS): boolean {
  const local = partsInZone(date, hours.timezone);
  if (!hours.days.includes(local.weekday)) return false;
  const start = parseHm(hours.start);
  const end = parseHm(hours.end);
  return local.minutes >= start && local.minutes < end;
}

/** Add business minutes, skipping nights, the closed day, and time before open. */
export function addBusinessMinutes(from: Date, minutes: number, hours: FmClockHours = DEFAULT_FM_CLOCK_HOURS): Date {
  let left = Math.max(0, minutes);
  let cursor = new Date(from.getTime());
  let guard = 0;
  while (left > 0 && guard < 20000) {
    guard += 1;
    if (!isBusinessOpen(cursor, hours)) {
      cursor = new Date(cursor.getTime() + 60_000);
      continue;
    }
    cursor = new Date(cursor.getTime() + 60_000);
    left -= 1;
  }
  return cursor;
}

/** Business minutes from `from` until `to`. Negative when `to` is already past. */
export function businessMinutesBetween(from: Date, to: Date, hours: FmClockHours = DEFAULT_FM_CLOCK_HOURS): number {
  if (to.getTime() === from.getTime()) return 0;
  const sign = to.getTime() > from.getTime() ? 1 : -1;
  let cursor = new Date(Math.min(from.getTime(), to.getTime()));
  const end = Math.max(from.getTime(), to.getTime());
  let minutes = 0;
  let guard = 0;
  while (cursor.getTime() < end && guard < 20000) {
    guard += 1;
    if (isBusinessOpen(cursor, hours)) minutes += 1;
    cursor = new Date(cursor.getTime() + 60_000);
  }
  return sign * minutes;
}

export function clockApplies(deal: { stage?: string; dead?: { at?: unknown } | null; duplicateOf?: { at?: unknown } | null; financeManager?: { id?: unknown; name?: string | null; email?: string | null } | null }): boolean {
  if (!fmResponseClockEnabled()) return false;
  if (deal?.dead?.at) return false;
  if ((deal as { duplicateOf?: { at?: unknown } | null })?.duplicateOf?.at) return false;
  const stage = String(deal?.stage || '');
  if (stage === 'signed' || stage === 'funded' || stage === 'cancelled' || stage === 'draft') return false;
  if (!OPEN_STAGES.includes(stage as any) && stage !== 'follow_up') return false;
  if (!deal?.financeManager?.id) return false;
  if ((deal as { fmClockIgnored?: boolean }).fmClockIgnored) return false;
  if (isJasonBerryAccount(deal.financeManager)) return false;
  return true;
}

export function isJasonBerryAccount(person: { name?: string | null; email?: string | null } | null | undefined): boolean {
  const name = String(person?.name || '').trim().toLowerCase();
  const email = String(person?.email || '').trim().toLowerCase();
  return name === 'jason berry' || email.includes('jason') && email.includes('berry');
}

/** A clock FM must be an active finance-manager and not on the ignored list. */
export function fmEligibleForClock(input: { id?: string | null; active?: boolean; isFinanceManager?: boolean; ignoredIds?: Iterable<string> }): boolean {
  const id = String(input.id || '');
  if (!id || input.active === false || input.isFinanceManager !== true) return false;
  return ![...(input.ignoredIds || [])].map(String).includes(id);
}

export function publicFmClock(deal: any, now = new Date()) {
  if (!clockApplies(deal) || !deal?.fmClock?.deadlineAt) return null;
  const hours = normalizeHours(deal.fmClock.hours);
  const deadline = new Date(deal.fmClock.deadlineAt);
  const forced = !!deal.fmClock.forceExpiredAt;
  const paused = !forced && !isBusinessOpen(now, hours);
  const remaining = forced ? 0 : Math.max(0, businessMinutesBetween(now, deadline, hours));
  const overdue = forced || remaining <= 0 || now.getTime() >= deadline.getTime() && !paused && remaining <= 0;
  const tone = overdue || remaining <= 0 ? 'red' : remaining <= FM_CLOCK_WARN_MINUTES ? 'yellow' : 'green';
  return {
    phase: deal.fmClock.phase || 'first',
    remainingMinutes: overdue ? 0 : remaining,
    tone: overdue ? 'red' : tone,
    paused,
    overdue: overdue || remaining <= 0,
    deadlineAt: deadline.toISOString(),
    reassignmentCount: Number(deal.fmClock.reassignmentCount || 0),
    jasonFlag: deal.fmClock.jasonFlag === true,
    label: deal.fmClock.jasonFlag ? 'Needs Jason' : paused ? 'Clock paused' : `${overdue ? 0 : remaining} min`,
  };
}

export function isHardDeal(deal: any): boolean {
  const dti = Number(deal?.analysis?.dti);
  const ltv = Number(deal?.analysis?.ltv);
  const score = Number(deal?.creditApp?.creditScore);
  return (Number.isFinite(dti) && dti > 50) || (Number.isFinite(ltv) && ltv > 125) || (Number.isFinite(score) && score > 0 && score < 600);
}

export function blockedFmIds(clock: FmClockState | null | undefined, day: string): Set<string> {
  return new Set((clock?.blocked || []).filter((row) => row.day === day).map((row) => String(row.fmId)));
}

export function pickLightestOnDutyFm(
  candidates: Array<{ id: string; name: string; available: boolean; openDealCount: number }>,
  blocked: Set<string>,
  currentFmId?: string | null,
): { id: string; name: string } | null {
  const eligible = candidates
    .filter((row) => row.available && !blocked.has(row.id) && row.id !== currentFmId)
    .sort((a, b) => a.openDealCount - b.openDealCount || a.name.localeCompare(b.name));
  return eligible[0] ? { id: eligible[0].id, name: eligible[0].name } : null;
}

export function shouldEscalate(reassignmentCount: number): boolean {
  return reassignmentCount >= FM_CLOCK_MAX_REASSIGNMENTS;
}

/** Existing when the current FM was assigned before go-live. */
export function isExistingFmDeal(assignedAt: Date | string | null | undefined, goLiveAt: Date | string | null | undefined): boolean {
  if (!assignedAt || !goLiveAt) return false;
  return new Date(assignedAt).getTime() < new Date(goLiveAt).getTime();
}

/** First deadline for a deal whose FM was assigned before go-live. */
export function existingDealDeadline(goLiveAt: Date, graceMinutes: number, hours: FmClockHours = DEFAULT_FM_CLOCK_HOURS): Date {
  return addBusinessMinutes(goLiveAt, graceMinutes, hours);
}

/** A live 15-minute deadline on an untouched existing deal must move out to the grace deadline. */
export function shouldExtendExistingDeadline(input: {
  assignedAt?: Date | string | null;
  goLiveAt: Date | string;
  lastActionAt?: Date | string | null;
  deadlineAt?: Date | string | null;
  graceDeadline: Date;
}): boolean {
  if (input.lastActionAt) return false;
  if (!isExistingFmDeal(input.assignedAt, input.goLiveAt)) return false;
  if (!input.deadlineAt) return true;
  return new Date(input.deadlineAt).getTime() < input.graceDeadline.getTime();
}

export function customerSuppressesChannel(deal: { customer?: { firstName?: string | null; lastName?: string | null } | null }): boolean {
  const name = `${deal?.customer?.firstName || ''} ${deal?.customer?.lastName || ''}`.trim();
  return name.startsWith('TEST ');
}

/** The merged clock saved 9:00 as its default. Move that default to 10:00 unless an admin changed the hours. */
export function isUneditedNineAmDefault(raw?: Partial<FmClockHours> | null): boolean {
  if (!raw || raw.start !== '09:00') return false;
  const end = raw.end || '19:30';
  const timezone = raw.timezone || 'America/Denver';
  const days = Array.isArray(raw.days) && raw.days.length ? raw.days.map(Number) : [1, 2, 3, 4, 5, 6];
  return end === '19:30' && timezone === 'America/Denver' && days.join(',') === '1,2,3,4,5,6';
}

export async function ensureFmClockGoLive(orgId: unknown, now = new Date()): Promise<{ goLiveAt: Date; graceMinutes: number }> {
  const existing: any = await DealDeskSettings.findOne({ organizationId: orgId }).select('fmClockGoLiveAt fmClockExistingGraceMinutes fmClockHours').lean();
  if (isUneditedNineAmDefault(existing?.fmClockHours)) {
    await DealDeskSettings.updateOne({ organizationId: orgId }, { $set: { 'fmClockHours.start': '10:00' } });
  }
  const grace = Number(existing?.fmClockExistingGraceMinutes);
  const graceMinutes = Number.isFinite(grace) && grace > 0 ? grace : FM_CLOCK_EXISTING_GRACE_MINUTES;
  if (existing?.fmClockGoLiveAt) {
    if (!existing.fmClockExistingGraceMinutes) {
      await DealDeskSettings.updateOne({ organizationId: orgId }, { $set: { fmClockExistingGraceMinutes: graceMinutes } });
    }
    return { goLiveAt: new Date(existing.fmClockGoLiveAt), graceMinutes };
  }
  const saved: any = await DealDeskSettings.findOneAndUpdate(
    { organizationId: orgId, $or: [{ fmClockGoLiveAt: null }, { fmClockGoLiveAt: { $exists: false } }] },
    { $set: { fmClockGoLiveAt: now, fmClockExistingGraceMinutes: graceMinutes }, $setOnInsert: { organizationId: orgId } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
  return { goLiveAt: new Date(saved?.fmClockGoLiveAt || now), graceMinutes };
}

const FM_ASSIGN_ACTIONS = ['assigned_fm', 'finance_manager_auto_assigned', 'offer_accepted', 'reassigned_fm', 'fm_clock_reassigned', 'claimed'];

export async function fmAssignedAt(deal: any): Promise<Date | null> {
  if (deal?.fmClock?.assignedAt) return new Date(deal.fmClock.assignedAt);
  const event: any = await DealDeskEvent.findOne({ dealId: deal._id, action: { $in: FM_ASSIGN_ACTIONS } }).sort({ createdAt: -1 }).select('createdAt').lean();
  if (event?.createdAt) return new Date(event.createdAt);
  if (deal?.stageEnteredAt) return new Date(deal.stageEnteredAt);
  return deal?.createdAt ? new Date(deal.createdAt) : null;
}

async function ignoredFmIds(orgId: unknown): Promise<Set<string>> {
  const settings: any = await DealDeskSettings.findOne({ organizationId: orgId }).select('fmClockIgnoredUserIds').lean();
  const stored = (settings?.fmClockIgnoredUserIds || []).map((id: unknown) => String(id)).filter(Boolean);
  if (stored.length) return new Set(stored);
  const jason: any[] = await CrmUser.find({
    organizationId: orgId,
    $or: [{ fullName: /^jason berry$/i }, { email: /jason.*berry|berry.*jason/i }],
  }).select('_id').lean();
  return new Set(jason.map((user) => String(user._id)));
}

async function fmClockEligibility(orgId: unknown, fmId: string): Promise<boolean> {
  const settings: any = await DealDeskSettings.findOne({ organizationId: orgId }).select('financeManagerIds').lean();
  const user: any = await CrmUser.findById(fmId).select('isActive role fullName email').lean();
  const ignored = await ignoredFmIds(orgId);
  const fmIds = new Set((settings?.financeManagerIds || []).map((id: unknown) => String(id)));
  return fmEligibleForClock({
    id: fmId,
    active: user?.isActive !== false,
    isFinanceManager: fmIds.has(fmId),
    ignoredIds: ignored,
  }) && !isJasonBerryAccount({ name: user?.fullName, email: user?.email });
}

async function hoursFor(orgId: unknown): Promise<FmClockHours> {
  const settings: any = await DealDeskSettings.findOne({ organizationId: orgId }).select('fmClockHours').lean();
  return normalizeHours(settings?.fmClockHours);
}

export async function startFmClock(deal: any, now = new Date()): Promise<void> {
  if (!clockApplies(deal)) return;
  if (!(await fmClockEligibility(deal.organizationId, String(deal.financeManager.id)))) return;
  const hours = await hoursFor(deal.organizationId);
  const live = await ensureFmClockGoLive(deal.organizationId, now);
  const fmId = String(deal.financeManager.id);
  const existing = deal.fmClock || {};
  if (existing.fmId === fmId && existing.deadlineAt && !existing.forceExpiredAt) return;
  const assignedAt = (await fmAssignedAt(deal)) || now;
  const existingDeal = isExistingFmDeal(assignedAt, live.goLiveAt);
  const clockStart = existingDeal ? live.goLiveAt : now;
  const firstMinutes = existingDeal ? live.graceMinutes : FM_CLOCK_FIRST_MINUTES;
  const day = localDayKey(now, hours.timezone);
  const blocked = [...(existing.blocked || [])];
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $set: {
        fmClock: {
          fmId,
          fmName: deal.financeManager.name || '',
          assignedAt,
          existingDeal,
          startedAt: clockStart,
          lastActionAt: null,
          deadlineAt: addBusinessMinutes(clockStart, firstMinutes, hours),
          existingGraceApplied: existingDeal,
          phase: 'first',
          reassignmentCount: Number(existing.reassignmentCount || 0),
          blocked,
          previousFmId: existing.previousFmId,
          previousFmName: existing.previousFmName,
          escalatedAt: existing.escalatedAt || null,
          jasonFlag: existing.jasonFlag === true,
          firstResponseMs: existing.firstResponseMs ?? null,
          forceExpiredAt: null,
          hours,
          day,
          lastReassignedAt: existing.lastReassignedAt || null,
        },
      },
    },
  );
}

export async function noteFmAction(deal: any, kind: string, now = new Date()): Promise<void> {
  if (!clockApplies(deal)) return;
  const fresh: any = await DealDeskDeal.findById(deal._id).lean();
  if (!fresh || !clockApplies(fresh)) return;
  if (!fresh.fmClock?.deadlineAt) {
    await startFmClock(fresh, now);
    return;
  }
  const hours = normalizeHours(fresh.fmClock.hours);
  const first = !fresh.fmClock.lastActionAt;
  const started = new Date(fresh.fmClock.startedAt || now);
  await DealDeskDeal.updateOne(
    { _id: fresh._id },
    {
      $set: {
        'fmClock.lastActionAt': now,
        'fmClock.phase': 'step',
        'fmClock.deadlineAt': addBusinessMinutes(now, FM_CLOCK_STEP_MINUTES, hours),
        'fmClock.forceExpiredAt': null,
        ...(first ? { 'fmClock.firstResponseMs': Math.max(0, now.getTime() - started.getTime()) } : {}),
      },
    },
  );
  const { logEvent } = await clockQueue();
  await logEvent(fresh, null, 'fm_clock_action', { kind });
}

async function dcActivitySince(deal: any, since: Date): Promise<boolean> {
  try {
    const dcId = String(deal?.dcDealNumber || deal?.externalRefs?.dealersCloud?.dealId || '').trim();
    if (!dcId) return false;
    const row: any = await DealersCloudClosedDeal.findOne({ organizationId: deal.organizationId, dealId: dcId }).select('syncedAt updatedAt').lean();
    const at = row?.syncedAt || row?.updatedAt;
    return !!at && new Date(at).getTime() > since.getTime();
  } catch {
    return false;
  }
}

async function openDealCounts(orgId: unknown): Promise<Map<string, number>> {
  const rows = await DealDeskDeal.aggregate([
    { $match: { organizationId: orgId, stage: { $in: [...OPEN_STAGES, 'follow_up'] }, 'dead.at': null, 'duplicateOf.at': null, 'financeManager.id': { $ne: null } } },
    { $group: { _id: '$financeManager.id', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row: any) => [String(row._id), Number(row.n) || 0]));
}

async function findJason(orgId: unknown, managerIds: unknown[]): Promise<{ id: string; name: string } | null> {
  const users: any[] = await CrmUser.find({
    organizationId: orgId,
    isActive: { $ne: false },
    $or: [{ fullName: /^jason\b/i }, { _id: { $in: managerIds || [] } }],
  }).select('fullName').lean();
  const named = users.find((user) => /^jason\b/i.test(String(user.fullName || '')));
  const pick = named || users[0];
  return pick ? { id: String(pick._id), name: pick.fullName || 'Jason' } : null;
}

async function postDealDeskChannel(orgId: unknown, text: string, deal?: any): Promise<boolean> {
  if (deal && customerSuppressesChannel(deal)) return false;
  try {
    const matches: any[] = await SupraSpaceConversation.find({ name: /^deal desk$/i, type: 'group' }).limit(3).lean();
    if (matches.length !== 1) return false;
    const conversation = matches[0];
    const sender = conversation.createdBy || conversation.ownerId || conversation.members?.[0];
    if (!sender) return false;
    const { createSupraSpaceMessageOnce } = await import('../supraspaceDelivery.service');
    await createSupraSpaceMessageOnce({
      conversationId: conversation._id,
      sender,
      content: text,
      type: 'text',
    });
    return true;
  } catch (err) {
    console.error('[deal-desk] FM clock channel post skipped', err);
    return false;
  }
}

async function escalateToJason(deal: any, reason: string): Promise<void> {
  const settings: any = await DealDeskSettings.findOne({ organizationId: deal.organizationId }).select('managerIds').lean();
  const jason = await findJason(deal.organizationId, settings?.managerIds || []);
  await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { 'fmClock.escalatedAt': new Date(), 'fmClock.jasonFlag': true, 'fmClock.forceExpiredAt': null } });
  const { logEvent, postSystemMessage } = await clockQueue();
  await logEvent(deal, null, 'fm_clock_escalated', { reason, jasonId: jason?.id || null });
  await postSystemMessage(deal, `FM response clock: ${reason}. Flagged for Jason. Reassignment stopped.`);
  if (jason) {
    const notification = await Notification.create({
      userId: jason.id,
      organizationId: String(deal.organizationId),
      type: 'deal_desk_fm_clock',
      category: 'crm',
      title: `Deal #${deal.dealNumber}: FM clock escalated`,
      message: reason,
      metadata: { dealId: String(deal._id), route: `/crm/deal-desk/${deal._id}` },
    });
    try {
      const { emitToUser } = await clockRealtime();
      emitToUser(jason.id, 'notification:new', notification);
    } catch { /* optional */ }
  }
  await postDealDeskChannel(deal.organizationId, `Deal #${deal.dealNumber}: ${reason}. Flagged for Jason.`, deal);
  const { emitDealChanged } = await clockRealtime();
  emitDealChanged(deal, 'fm_clock');
}

export async function reassignOverdueDeal(deal: any, now = new Date()): Promise<'reassigned' | 'escalated' | 'skipped'> {
  if (!clockApplies(deal) || deal.fmClock?.jasonFlag) return 'skipped';
  if (!(await autoReassignEnabled(deal.organizationId))) return 'skipped';
  if (clockReassignCooldownActive(deal, now)) return 'skipped';
  const hours = normalizeHours(deal.fmClock?.hours);
  const day = localDayKey(now, hours.timezone);
  const count = Number(deal.fmClock?.reassignmentCount || 0);
  if (shouldEscalate(count)) {
    await escalateToJason(deal, `No FM action after ${count} reassignments`);
    return 'escalated';
  }
  const currentId = String(deal.financeManager?.id || '');
  const blocked = blockedFmIds(deal.fmClock, day);
  if (currentId) blocked.add(currentId);
  const presence = await DealDeskFmPresence.find({ organizationId: deal.organizationId, available: true }).lean();
  const counts = await openDealCounts(deal.organizationId);
  const settings: any = await DealDeskSettings.findOne({ organizationId: deal.organizationId }).select('financeManagerIds').lean();
  const fmIds = new Set((settings?.financeManagerIds || []).map((id: unknown) => String(id)));
  const ignored = await ignoredFmIds(deal.organizationId);
  const users: any[] = await CrmUser.find({ _id: { $in: presence.map((row: any) => row.userId) } }).select('isActive fullName email').lean();
  const userById = new Map(users.map((user) => [String(user._id), user]));
  const pick = pickLightestOnDutyFm(
    presence
      .filter((row: any) => {
        const user = userById.get(String(row.userId));
        return fmEligibleForClock({
          id: String(row.userId),
          active: user?.isActive !== false,
          isFinanceManager: fmIds.has(String(row.userId)),
          ignoredIds: ignored,
        }) && !isJasonBerryAccount({ name: user?.fullName || row.name, email: user?.email });
      })
      .map((row: any) => ({ id: String(row.userId), name: row.name || 'Finance Manager', available: row.available === true, openDealCount: counts.get(String(row.userId)) || 0 })),
    blocked,
    currentId,
  );
  if (!pick) {
    await escalateToJason(deal, 'No on-duty Finance Manager was available to take the overdue deal');
    return 'escalated';
  }
  const blockedNext = [...(deal.fmClock?.blocked || []).filter((row: any) => row.day === day), { fmId: currentId, day }];
  // Reassignment changes the Finance Manager and the clock only. Stage,
  // stageEnteredAt, and stage history stay on the deal, including Structured.
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, stage: deal.stage, 'financeManager.id': deal.financeManager.id },
    {
      $set: {
        financeManager: { id: new Types.ObjectId(pick.id), name: pick.name },
        lastActivityAt: now,
        fmClock: {
          fmId: pick.id,
          fmName: pick.name,
          startedAt: now,
          lastActionAt: null,
          deadlineAt: addBusinessMinutes(now, FM_CLOCK_FIRST_MINUTES, hours),
          phase: 'first',
          reassignmentCount: count + 1,
          blocked: blockedNext,
          previousFmId: currentId,
          previousFmName: deal.financeManager?.name || '',
          escalatedAt: null,
          jasonFlag: false,
          firstResponseMs: deal.fmClock?.firstResponseMs ?? null,
          forceExpiredAt: null,
          hours,
          day,
          assignedAt: now,
          lastReassignedAt: now,
        },
      },
    },
    { new: true },
  );
  if (!updated) return 'skipped';
  const reason = `FM response clock expired with no action. Moved from ${deal.financeManager?.name || 'the assigned FM'} to ${pick.name}.`;
  const { logEvent, postSystemMessage } = await clockQueue();
  const { emitDealChanged, emitToUser } = await clockRealtime();
  await logEvent(updated, null, 'fm_clock_reassigned', { from: currentId, to: pick.id, reason, reassignmentCount: count + 1 });
  await postSystemMessage(updated, reason);
  await postDealDeskChannel(deal.organizationId, `Deal #${deal.dealNumber}: ${reason}`, deal);
  emitDealChanged(updated, 'fm_clock');
  emitToUser(pick.id, 'deal:assigned', { dealId: String(deal._id), role: 'fm', by: 'FM response clock' });
  if (currentId) emitToUser(currentId, 'deal:unassigned', { dealId: String(deal._id), role: 'fm' });
  return 'reassigned';
}

export async function extendExistingDealClock(deal: any, now = new Date()): Promise<any> {
  if (!clockApplies(deal) || !deal.fmClock?.deadlineAt || deal.fmClock?.lastActionAt) return deal;
  const live = await ensureFmClockGoLive(deal.organizationId, now);
  const hours = await hoursFor(deal.organizationId);
  const assignedAt = deal.fmClock.assignedAt || (await fmAssignedAt(deal));
  const graceDeadline = existingDealDeadline(live.goLiveAt, live.graceMinutes, hours);
  if (!shouldExtendExistingDeadline({
    assignedAt,
    goLiveAt: live.goLiveAt,
    lastActionAt: deal.fmClock.lastActionAt,
    deadlineAt: deal.fmClock.deadlineAt,
    graceDeadline,
  })) return deal;
  await DealDeskDeal.updateOne(
    { _id: deal._id, 'fmClock.lastActionAt': null },
    { $set: { 'fmClock.deadlineAt': graceDeadline, 'fmClock.startedAt': live.goLiveAt, 'fmClock.existingDeal': true, 'fmClock.existingGraceApplied': true, 'fmClock.assignedAt': assignedAt, 'fmClock.hours': hours, 'fmClock.forceExpiredAt': null } },
  );
  return (await DealDeskDeal.findById(deal._id)) || deal;
}

export function fmClockAutoReassignOn(settings?: { fmClockAutoReassign?: boolean | null } | null): boolean {
  return settings?.fmClockAutoReassign !== false;
}

export function sweepGapMs(lastSweepAt: Date | string | null | undefined, now = new Date()): number {
  if (!lastSweepAt) return 0;
  return Math.max(0, now.getTime() - new Date(lastSweepAt).getTime());
}

export function sweepGapIsDowntime(lastSweepAt: Date | string | null | undefined, now = new Date()): boolean {
  return sweepGapMs(lastSweepAt, now) > FM_CLOCK_SWEEP_GAP_MS;
}

export function pushDeadlineByGap(deadlineAt: Date | string, gapMs: number): Date {
  return new Date(new Date(deadlineAt).getTime() + Math.max(0, gapMs));
}

/** Real FM action is fmClock.lastActionAt from noteFmAction. lastActivityAt never counts. */
export function currentFmActionAt(deal: any): Date | null {
  const last = deal?.fmClock?.lastActionAt;
  if (!last) return null;
  const assigned = deal?.fmClock?.startedAt || deal?.fmClock?.assignedAt;
  const at = new Date(last);
  if (assigned && at.getTime() < new Date(assigned).getTime()) return null;
  return at;
}

export function clockReassignCooldownActive(deal: any, now = new Date()): boolean {
  const last = deal?.fmClock?.lastReassignedAt;
  if (!last) return false;
  const hours = normalizeHours(deal?.fmClock?.hours);
  return businessMinutesBetween(new Date(last), now, hours) < FM_CLOCK_REASSIGN_COOLDOWN_MINUTES;
}

export function clockOverdueFromRealInactivity(deal: any, now = new Date()): boolean {
  const view = publicFmClock(deal, now);
  if (!view?.overdue) return false;
  const acted = currentFmActionAt(deal);
  if (!acted) return true;
  return view.overdue;
}

async function autoReassignEnabled(orgId: unknown): Promise<boolean> {
  const settings: any = await DealDeskSettings.findOne({ organizationId: orgId }).select('fmClockAutoReassign').lean();
  return fmClockAutoReassignOn(settings);
}

async function readSweepHeartbeat(): Promise<Date | null> {
  const rows: any[] = await DealDeskSettings.find({ fmClockLastSweepAt: { $ne: null } }).select('fmClockLastSweepAt').lean();
  let latest = 0;
  for (const row of rows) {
    const at = row?.fmClockLastSweepAt ? new Date(row.fmClockLastSweepAt).getTime() : 0;
    if (at > latest) latest = at;
  }
  return latest ? new Date(latest) : null;
}

async function writeSweepHeartbeat(now: Date): Promise<void> {
  await DealDeskSettings.updateMany({}, { $set: { fmClockLastSweepAt: now } });
}

async function pushOpenClockDeadlines(gapMs: number): Promise<void> {
  if (gapMs <= 0) return;
  const deals: any[] = await DealDeskDeal.find({
    stage: { $in: [...OPEN_STAGES, 'follow_up'] },
    'dead.at': null, 'duplicateOf.at': null,
    'fmClock.deadlineAt': { $ne: null },
  }).select('_id fmClock.deadlineAt');
  for (const deal of deals) {
    if (!deal?.fmClock?.deadlineAt) continue;
    await DealDeskDeal.updateOne(
      { _id: deal._id },
      { $set: { 'fmClock.deadlineAt': pushDeadlineByGap(deal.fmClock.deadlineAt, gapMs) } },
    );
  }
}

export async function evaluateDealClock(deal: any, now = new Date(), opts?: { skipReassign?: boolean }): Promise<any> {
  if (!fmResponseClockEnabled() || !deal) return deal;
  if (deal.financeManager?.id && !(await fmClockEligibility(deal.organizationId, String(deal.financeManager.id)))) {
    if (deal.fmClock) await DealDeskDeal.updateOne({ _id: deal._id }, { $unset: { fmClock: 1 } });
    deal.fmClock = undefined;
    deal.fmClockIgnored = true;
    return deal;
  }
  if (!clockApplies(deal)) return deal;
  if (!deal.fmClock?.deadlineAt) {
    await startFmClock(deal, now);
    deal = (await DealDeskDeal.findById(deal._id)) || deal;
  } else {
    deal = await extendExistingDealClock(deal, now);
  }
  const since = new Date(deal.fmClock.lastActionAt || deal.fmClock.startedAt || now);
  if (await dcActivitySince(deal, since)) {
    await noteFmAction(deal, 'dealerscloud', now);
    return (await DealDeskDeal.findById(deal._id)) || deal;
  }
  const canMove = !opts?.skipReassign
    && (await autoReassignEnabled(deal.organizationId))
    && !clockReassignCooldownActive(deal, now)
    && clockOverdueFromRealInactivity(deal, now);
  if (canMove) await reassignOverdueDeal(deal, now);
  return (await DealDeskDeal.findById(deal._id)) || deal;
}

let sweeping = false;
let lastSweepEndedAt = 0;

export function resetFmClockSweepStateForTests(): void {
  sweeping = false;
  lastSweepEndedAt = 0;
}

export async function sweepFmClocks(now = new Date()): Promise<number> {
  if (!fmResponseClockEnabled()) return 0;
  if (sweeping || (lastSweepEndedAt > 0 && Date.now() - lastSweepEndedAt < 45_000)) return 0;
  sweeping = true;
  let succeeded = false;
  try {
    const lastSweepAt = await readSweepHeartbeat();
    const gapMs = sweepGapMs(lastSweepAt, now);
    const downtime = sweepGapIsDowntime(lastSweepAt, now);
    if (downtime) await pushOpenClockDeadlines(gapMs);
    const deals = await DealDeskDeal.find({
      stage: { $in: [...OPEN_STAGES, 'follow_up'] },
      'dead.at': null, 'duplicateOf.at': null,
      'financeManager.id': { $ne: null },
      'fmClock.jasonFlag': { $ne: true },
    }).select('-stageHistory -creditApp.ssnEncrypted -analysis.extraction -analysis.aiSummary').limit(200);
    let changed = 0;
    for (const deal of deals) {
      const before = String((deal as any).financeManager?.id || '');
      const next = await evaluateDealClock(deal, now, { skipReassign: downtime });
      if (String(next?.financeManager?.id || '') !== before || next?.fmClock?.jasonFlag) changed += 1;
    }
    succeeded = true;
    return changed;
  } finally {
    sweeping = false;
    lastSweepEndedAt = Date.now();
    if (succeeded) await writeSweepHeartbeat(now).catch((err) => console.error('[deal-desk] FM clock heartbeat write failed', err));
  }
}

export interface FmClockRestoreRow {
  dealNumber: number;
  currentFm: { id: string | null; name: string | null };
  restoreToFm: { id: string | null; name: string | null };
  kept?: boolean;
}

export async function restoreFmClockMoves(input: {
  orgId: string;
  since: Date;
  dryRun: boolean;
  keep: Array<number | string>;
  actor?: { id: string; name: string } | null;
}): Promise<FmClockRestoreRow[]> {
  const keep = new Set(input.keep.map((n) => Number(n)).filter((n) => Number.isFinite(n)));
  const events: any[] = await DealDeskEvent.find({
    organizationId: new Types.ObjectId(input.orgId),
    action: 'fm_clock_reassigned',
    createdAt: { $gte: input.since },
  }).sort({ createdAt: 1 }).lean();
  const firstByDeal = new Map<string, any>();
  for (const event of events) {
    const id = String(event.dealId);
    if (!firstByDeal.has(id)) firstByDeal.set(id, event);
  }
  const rows: FmClockRestoreRow[] = [];
  for (const event of firstByDeal.values()) {
    const deal: any = await DealDeskDeal.findById(event.dealId);
    if (!deal) continue;
    const restoreId = String(event?.meta?.from || '');
    const user: any = restoreId ? await CrmUser.findById(restoreId).select('fullName').lean() : null;
    const row: FmClockRestoreRow = {
      dealNumber: Number(deal.dealNumber),
      currentFm: {
        id: deal.financeManager?.id ? String(deal.financeManager.id) : null,
        name: deal.financeManager?.name || null,
      },
      restoreToFm: {
        id: restoreId || null,
        name: user?.fullName || null,
      },
    };
    if (keep.has(Number(deal.dealNumber))) {
      rows.push({ ...row, kept: true });
      continue;
    }
    rows.push(row);
    if (input.dryRun || !restoreId || !user) continue;
    const stage = deal.stage;
    const stageEnteredAt = deal.stageEnteredAt;
    await DealDeskDeal.updateOne(
      { _id: deal._id },
      {
        $set: { financeManager: { id: user._id, name: user.fullName || 'Finance Manager' } },
        $unset: { fmClock: 1 },
      },
    );
    const restored: any = await DealDeskDeal.findById(deal._id);
    if (restored) {
      restored.stage = stage;
      restored.stageEnteredAt = stageEnteredAt;
      await startFmClock(restored);
    }
    const { logEvent } = await clockQueue();
    await logEvent(deal, input.actor as any, 'fm_clock_restored', {
      from: row.currentFm.id,
      to: restoreId,
      since: input.since.toISOString(),
    });
  }
  return rows;
}

export async function assertFmMayTakeDeal(deal: any, fmId: string, now = new Date()): Promise<void> {
  if (!fmResponseClockEnabled() || !deal?.fmClock) return;
  const hours = normalizeHours(deal.fmClock.hours);
  const day = localDayKey(now, hours.timezone);
  if (blockedFmIds(deal.fmClock, day).has(String(fmId))) {
    throw new ApiError(409, 'You were moved off this deal today and can’t take it back until tomorrow.');
  }
}

export async function fmClockScoreboard(orgId: string, now = new Date()) {
  const hours = await hoursFor(orgId);
  const day = localDayKey(now, hours.timezone);
  const start = new Date(now.getTime() - 36 * 60 * 60 * 1000);
  const deals: any[] = await DealDeskDeal.find({
    organizationId: orgId,
    'duplicateOf.at': null,
    $or: [{ 'fmClock.startedAt': { $gte: start } }, { updatedAt: { $gte: start } }],
  }).select('financeManager fmClock analysis creditApp stage duplicateOf').lean();
  const byFm = new Map<string, { fmId: string; name: string; firstResponses: number[]; dealsWorked: number; hardDeals: number; reassignedAway: number }>();
  const rowFor = (id: string, name: string) => {
    const hit = byFm.get(id) || { fmId: id, name, firstResponses: [], dealsWorked: 0, hardDeals: 0, reassignedAway: 0 };
    byFm.set(id, hit);
    return hit;
  };
  for (const deal of deals) {
    const clock = deal.fmClock || {};
    if (clock.startedAt && localDayKey(new Date(clock.startedAt), hours.timezone) !== day && !(clock.blocked || []).some((row: any) => row.day === day)) continue;
    const fmId = String(deal.financeManager?.id || clock.fmId || '');
    if (fmId && !(await fmClockEligibility(orgId, fmId))) continue;
    if (fmId) {
      const row = rowFor(fmId, deal.financeManager?.name || clock.fmName || 'Finance Manager');
      row.dealsWorked += 1;
      if (isHardDeal(deal)) row.hardDeals += 1;
      if (clock.firstResponseMs != null) row.firstResponses.push(Number(clock.firstResponseMs));
    }
    for (const block of clock.blocked || []) {
      if (block.day !== day) continue;
      const row = rowFor(String(block.fmId), clock.previousFmName || 'Finance Manager');
      row.reassignedAway += 1;
    }
  }
  const median = (values: number[]) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  };
  return {
    day,
    hardDealDefinition: 'Hard deal: DTI over 50%, LTV over 125%, or credit score under 600.',
    rows: [...byFm.values()].map((row) => ({
      fmId: row.fmId,
      name: row.name,
      dealsWorked: row.dealsWorked,
      hardDeals: row.hardDeals,
      reassignedAway: row.reassignedAway,
      averageFirstResponseMs: row.firstResponses.length ? Math.round(row.firstResponses.reduce((sum, n) => sum + n, 0) / row.firstResponses.length) : null,
      medianFirstResponseMs: median(row.firstResponses),
    })),
  };
}
