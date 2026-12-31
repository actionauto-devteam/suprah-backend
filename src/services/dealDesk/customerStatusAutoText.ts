/**
 * Texts the customer when the status they see actually changes.
 * DEAL_DESK_CUSTOMER_STATUS_AUTO_TEXT defaults off. Outside the CRM sending
 * window the text waits, and the Deal Desk scheduler sends it once the
 * window opens. Opted-out numbers are skipped.
 */
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { isWithinSendingHours } from '../../utils/sendingWindow';
import { customerStatusAutoTextEnabled, customerStatusEnabled } from './flags';
import { gateAutomatedCustomerText } from './automatedCustomerText';
import { StatusChangePrevious } from './customerStatusNotify';
import {
  customerPhone,
  customerStage,
  markStatusAutoText,
  stageSnapshot,
} from './customerStatus';
import { crmStatusTextDeps, sendAutomatedCustomerStatusText, StatusTextDeps } from './customerStatusText';

async function setPending(deal: any, pending: boolean) {
  await DealDeskDeal.updateOne(
    { _id: deal._id, organizationId: deal.organizationId },
    { $set: { 'customerStatusLink.pendingAutoText': pending } },
  );
}

/** Send, defer, or skip. Does not compare stages — the caller already did. */
export async function deliverCustomerStatusUpdate(
  deal: any,
  deps: StatusTextDeps = crmStatusTextDeps(),
  now = new Date(),
) {
  const phone = customerPhone(deal);
  if (!phone) {
    await markStatusAutoText(deal, null, 'skipped', 'no_phone');
    return { action: 'skip' as const, reason: 'no_phone' as const };
  }
  const orgId = String(deal.organizationId || '');
  const gate = await gateAutomatedCustomerText({
    flagEnabled: customerStatusAutoTextEnabled(),
    organizationId: orgId,
    phone,
    now,
    isOptedOut: (id, to) => deps.isOptedOut(String(id), to),
  });
  if (!gate.allowed) {
    if (gate.reason === 'quiet_hours') {
      await setPending(deal, true);
      await markStatusAutoText(deal, null, 'skipped', 'quiet_hours');
      return { action: 'defer' as const };
    }
    await setPending(deal, false);
    await markStatusAutoText(deal, null, 'skipped', gate.reason);
    return { action: 'skip' as const, reason: gate.reason };
  }
  try {
    const result = await sendAutomatedCustomerStatusText(deal, deps, now);
    await setPending(deal, false);
    if (!result.sent) {
      const expiresAt = 'expiresAt' in result ? result.expiresAt || null : null;
      await markStatusAutoText(deal, expiresAt, 'skipped', result.reason);
      return { action: 'skip' as const, reason: result.reason };
    }
    await markStatusAutoText(deal, result.expiresAt, 'sent');
    return { action: 'send' as const };
  } catch (err) {
    console.error('[deal-desk] customer status auto-text failed', err);
    await setPending(deal, true).catch(() => undefined);
    await markStatusAutoText(deal, null, 'skipped', 'send_failed').catch(() => undefined);
    return { action: 'skip' as const, reason: 'send_failed' as const };
  }
}

export async function onCustomerStageChange(
  current: any,
  previous: StatusChangePrevious,
  deps: StatusTextDeps = crmStatusTextDeps(),
  now = new Date(),
) {
  if (!customerStatusEnabled() || !customerStatusAutoTextEnabled()) {
    return { action: 'skip' as const, reason: 'disabled' as const };
  }
  if (String(current?.stage || '') === 'follow_up' || String(previous?.stage || '') === 'follow_up') {
    return { action: 'skip' as const, reason: 'follow_up' as const };
  }
  const before = stageSnapshot(current, previous);
  if (customerStage(before) === customerStage(current)) {
    return { action: 'skip' as const, reason: 'unchanged' as const };
  }
  return deliverCustomerStatusUpdate(current, deps, now);
}

/** Sends one deferred text per deal. Safe to run on more than one server. */
export async function flushPendingCustomerStatusTexts(deps: StatusTextDeps = crmStatusTextDeps(), now = new Date()) {
  if (!customerStatusEnabled() || !customerStatusAutoTextEnabled()) return;
  if (!isWithinSendingHours(now)) return;
  const due = await DealDeskDeal.find({ 'customerStatusLink.pendingAutoText': true }).limit(50);
  for (const deal of due) {
    const claimed = await DealDeskDeal.findOneAndUpdate(
      { _id: deal._id, 'customerStatusLink.pendingAutoText': true },
      { $set: { 'customerStatusLink.pendingAutoText': false } },
      { new: true },
    );
    if (!claimed) continue;
    if (String((claimed as any).stage || '') === 'follow_up') continue;
    if ((claimed as any).duplicateOf?.at || (claimed as any).dead?.at) continue;
    await deliverCustomerStatusUpdate(claimed, deps, now);
  }
}
