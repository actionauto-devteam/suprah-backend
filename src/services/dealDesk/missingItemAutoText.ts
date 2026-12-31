/**
 * Missing-item reminder texts.
 * DEAL_DESK_MISSING_ITEM_AUTO_TEXT stays off unless the env var is exactly `true`.
 * At most 3 reminders: at submit, 2 hours later, then next day 10 AM America/Denver.
 * Sends only 9 AM–8 PM Mountain, and never asks for SSN or date of birth.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { CALENDAR_TZ } from '../../constants/calendarTimezone';
import { isWithinSendingHours, nextSendingDayStart } from '../../utils/sendingWindow';
import { customerNeeds, customerFirstName, customerPhone } from './customerStatus';
import { missingItemAutoTextEnabled } from './flags';
import { gateAutomatedCustomerText, sendGatedAutomatedCustomerText } from './automatedCustomerText';
import { customerName } from './serialize';

export const MISSING_ITEM_REMINDER_LIMIT = 3;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const COLLECTION_STAGES = new Set(['submitted', 'picked_up', 'processing', 'needs_info']);
const SENSITIVE_NEED = /\b(ssn|social security|date of birth|dob|birth date)\b/i;

export function missingItemReminderNeeds(deal: any): string[] {
  return customerNeeds(deal).filter((label) => !SENSITIVE_NEED.test(label));
}

export function missingItemReminderBody(deal: any, needs = missingItemReminderNeeds(deal)): string {
  const first = customerFirstName(deal) || 'there';
  const list = needs.join(', ');
  return `Hi ${first}, we still need a few items for your deal: ${list}. Reply STOP to opt out.`;
}

export function dealStillCollectingItems(deal: any): boolean {
  if (!deal || deal?.dead?.at || deal?.duplicateOf?.at) return false;
  const stage = String(deal.stage || '');
  if (!COLLECTION_STAGES.has(stage)) return false;
  return missingItemReminderNeeds(deal).length > 0;
}

function denverDay(date: Date): string {
  return formatInTimeZone(date, CALENDAR_TZ, 'yyyy-MM-dd');
}

export function nextDayTenAm(after: Date): Date {
  const todayNoon = fromZonedTime(`${denverDay(after)}T12:00:00`, CALENDAR_TZ);
  const tomorrow = formatInTimeZone(new Date(todayNoon.getTime() + 24 * 60 * 60 * 1000), CALENDAR_TZ, 'yyyy-MM-dd');
  return fromZonedTime(`${tomorrow}T10:00:00`, CALENDAR_TZ);
}

export function nextMissingItemDueAt(sentCount: number, lastSentAt: Date | null, now: Date): Date | null {
  if (sentCount <= 0) return now;
  if (sentCount === 1 && lastSentAt) return new Date(lastSentAt.getTime() + TWO_HOURS_MS);
  if (sentCount === 2 && lastSentAt) return nextDayTenAm(lastSentAt);
  return null;
}

function reminderState(deal: any) {
  const stored = deal?.missingItemReminders || {};
  return {
    sentCount: Number(stored.sentCount || 0),
    lastSentAt: stored.lastSentAt ? new Date(stored.lastSentAt) : null,
    nextDueAt: stored.nextDueAt ? new Date(stored.nextDueAt) : null,
    stoppedAt: stored.stoppedAt ? new Date(stored.stoppedAt) : null,
  };
}

async function stopReminders(deal: any, reason: string, now: Date) {
  await DealDeskDeal.updateOne(
    { _id: deal._id, organizationId: deal.organizationId },
    { $set: { 'missingItemReminders.stoppedAt': now, 'missingItemReminders.stopReason': reason, 'missingItemReminders.nextDueAt': null } },
  );
}

export async function scheduleMissingItemReminders(deal: any, now = new Date()) {
  if (!deal?._id) return;
  if (!dealStillCollectingItems(deal)) {
    if (deal?.missingItemReminders && !deal.missingItemReminders.stoppedAt) {
      await stopReminders(deal, missingItemReminderNeeds(deal).length ? 'moved_on' : 'received', now);
    }
    return;
  }
  const state = reminderState(deal);
  if (state.stoppedAt || state.sentCount >= MISSING_ITEM_REMINDER_LIMIT) return;
  if (state.nextDueAt) return;
  const due = nextMissingItemDueAt(state.sentCount, state.lastSentAt, now) || now;
  await DealDeskDeal.updateOne(
    { _id: deal._id, organizationId: deal.organizationId },
    { $set: { 'missingItemReminders.nextDueAt': due, 'missingItemReminders.sentCount': state.sentCount } },
  );
}

export interface MissingItemTextDeps {
  now?: Date;
  send?: (deal: any, body: string) => Promise<boolean>;
  gate?: typeof gateAutomatedCustomerText;
}

export async function deliverMissingItemReminder(deal: any, deps: MissingItemTextDeps = {}) {
  const now = deps.now || new Date();
  if (!missingItemAutoTextEnabled()) return { action: 'skip' as const, reason: 'flag_off' as const };
  if (!dealStillCollectingItems(deal)) {
    await stopReminders(deal, missingItemReminderNeeds(deal).length ? 'moved_on' : 'received', now);
    return { action: 'skip' as const, reason: 'stopped' as const };
  }
  const state = reminderState(deal);
  if (state.sentCount >= MISSING_ITEM_REMINDER_LIMIT) {
    await stopReminders(deal, 'limit', now);
    return { action: 'skip' as const, reason: 'limit' as const };
  }
  if (state.nextDueAt && state.nextDueAt.getTime() > now.getTime()) {
    return { action: 'skip' as const, reason: 'not_due' as const };
  }

  const phone = customerPhone(deal);
  const gate = await (deps.gate || gateAutomatedCustomerText)({
    flagEnabled: true,
    organizationId: deal.organizationId,
    phone,
    now,
  });
  if (!gate.allowed) {
    if (gate.reason === 'quiet_hours') {
      const next = isWithinSendingHours(now) ? now : nextSendingDayStart(now);
      await DealDeskDeal.updateOne(
        { _id: deal._id, organizationId: deal.organizationId },
        { $set: { 'missingItemReminders.nextDueAt': next } },
      );
      return { action: 'defer' as const, reason: 'quiet_hours' as const };
    }
    return { action: 'skip' as const, reason: gate.reason };
  }

  const body = missingItemReminderBody(deal);
  if (SENSITIVE_NEED.test(body) || /\bssn\b|\bdob\b/i.test(body)) {
    return { action: 'skip' as const, reason: 'unsafe_body' as const };
  }

  const sent = deps.send
    ? await deps.send(deal, body)
    : (await sendGatedAutomatedCustomerText({
        flagEnabled: true,
        organizationId: deal.organizationId,
        phone,
        now,
        body,
        customerName: customerName(deal.customer),
        leadId: deal.customer?.leadId,
      })).sent;

  if (!sent) return { action: 'skip' as const, reason: 'send_failed' as const };

  const sentCount = state.sentCount + 1;
  const nextDueAt = sentCount >= MISSING_ITEM_REMINDER_LIMIT ? null : nextMissingItemDueAt(sentCount, now, now);
  await DealDeskDeal.updateOne(
    { _id: deal._id, organizationId: deal.organizationId },
    {
      $set: {
        'missingItemReminders.sentCount': sentCount,
        'missingItemReminders.lastSentAt': now,
        'missingItemReminders.firstSentAt': state.sentCount === 0 ? now : deal.missingItemReminders?.firstSentAt || now,
        'missingItemReminders.nextDueAt': nextDueAt,
      },
    },
  );
  return { action: 'send' as const, sentCount };
}

export async function flushMissingItemReminders(deps: MissingItemTextDeps = {}) {
  if (!missingItemAutoTextEnabled()) return;
  const now = deps.now || new Date();
  if (!isWithinSendingHours(now)) return;

  const open = await DealDeskDeal.find({
    stage: { $in: [...COLLECTION_STAGES] },
    'dead.at': null, 'duplicateOf.at': null,
    $or: [
      { 'missingItemReminders.nextDueAt': { $lte: now } },
      { missingItemReminders: { $exists: false } },
      { 'missingItemReminders.nextDueAt': null, 'missingItemReminders.stoppedAt': null, 'missingItemReminders.sentCount': { $lt: MISSING_ITEM_REMINDER_LIMIT } },
    ],
  }).limit(50);

  for (const deal of open) {
    await scheduleMissingItemReminders(deal, now);
    const fresh = await DealDeskDeal.findById(deal._id);
    if (!fresh) continue;
    const due = (fresh as any).missingItemReminders?.nextDueAt;
    if (due && new Date(due).getTime() > now.getTime()) continue;
    await deliverMissingItemReminder(fresh, { ...deps, now });
  }
}
