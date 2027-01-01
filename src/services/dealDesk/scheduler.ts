/**
 * Deal Desk background loop.
 *   every 30s  SLA breach alerts (a deal turning red in its stage)
 *   every 60s  rescue deals stuck in "AI processing" (server restarted mid-run, AI hung)
 *   every 10m  auto-advance deals that are ready for the next stage
 *
 * Safe with several API instances: every write is an atomic conditional
 * update, so two instances can never apply the same sweep twice.
 */
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { AUTO_ADVANCE_SWEEP_MS, SLA_WATCH_STAGES, STAGE_LABELS, DealStage } from './constants';
import { getSettings, slaFor } from './access';
import { slaStatus, postSystemMessage, transition } from './queue';
import { emitToStaff, emitToUser } from './realtime';
import { toDealSummary } from './serialize';
import { isAnalysisRunning } from './pipeline';
import { customerStatusAutoTextEnabled, customerStatusEnabled, missingItemAutoTextEnabled } from './flags';
import { isWithinSendingHours } from '../../utils/sendingWindow';

let started = false;
const busy = { sla: false, stuck: false, advance: false, statusText: false, missingItems: false, sold: false };

export { AUTO_ADVANCE_SWEEP_MS };

/** The Deal Builder normally finishes in well under a minute. */
export const STUCK_PROCESSING_MS = 6 * 60_000;

async function guarded(key: keyof typeof busy, fn: () => Promise<void>) {
  if (busy[key]) return;
  busy[key] = true;
  try {
    await fn();
  } catch (err: any) {
    // Mongo not connected yet during boot — stay quiet, retry next tick.
    if (!/buffering timed out|ECONNREFUSED|topology/i.test(String(err?.message))) console.error(`[deal-desk] scheduler ${key} failed`, err);
  } finally {
    busy[key] = false;
  }
}

/**
 * A deal is stuck in "processing" when the server restarted (deploy, crash) while the
 * Deal Builder was running, or the AI never answered. Nobody could act on it and it
 * dropped out of everyone's "Needs me". Put it back in review so the desk sees it.
 */
export async function stuckProcessingTick() {
  const cutoff = new Date(Date.now() - STUCK_PROCESSING_MS);
  const stuck = await DealDeskDeal.find({ stage: 'processing', stageEnteredAt: { $lte: cutoff }, 'duplicateOf.at': null }).limit(50);
  for (const deal of stuck) {
    if (isAnalysisRunning(String(deal._id))) continue;
    await transition(deal, 'picked_up', null, {
      action: 'analysis_timed_out',
      systemMessage: 'The Deal Builder didn’t finish (the server may have restarted). The deal is back in review — run it again when ready.',
      quietConflict: true,
    }).catch(() => {});
  }
}

async function advanceTick() {
  const { autoAdvanceSweep } = await import('./autoAdvance');
  await autoAdvanceSweep();
}

async function soldTick() {
  const { sweepVehicleSold } = await import('./vehicleSoldGuard');
  await sweepVehicleSold();
}

async function slaTick() {
  const open = await DealDeskDeal.find({ stage: { $in: SLA_WATCH_STAGES }, 'dead.at': null, 'duplicateOf.at': null })
    .select('_id organizationId stage stageEnteredAt slaNotifiedStage dealNumber customer vehicle salesperson reviewer financeManager offer analysis offerAttempts escalatedAt documents timestamps createdAt updatedAt lastActivityAt source')
    .limit(2000)
    .lean();
  const now = Date.now();
  for (const d of open as any[]) {
    if (d.slaNotifiedStage === d.stage) continue;
    const settings = await getSettings(String(d.organizationId));
    if (slaStatus(d.stage, d.stageEnteredAt, slaFor(settings), now) !== 'late') continue;
    const res = await DealDeskDeal.updateOne(
      { _id: d._id, stage: d.stage, stageEnteredAt: d.stageEnteredAt, slaNotifiedStage: { $ne: d.stage } },
      { $set: { slaNotifiedStage: d.stage } },
    );
    if (!res.modifiedCount) continue;
    const mins = Math.round((now - new Date(d.stageEnteredAt).getTime()) / 60000);
    const summary = toDealSummary(d);
    emitToStaff(String(d.organizationId), 'deal:sla', { deal: summary, minutes: mins });
    const owner = d.stage === 'needs_info' ? d.salesperson?.id : (d.stage === 'in_fi' || d.stage === 'working') ? d.financeManager?.id : d.reviewer?.id;
    if (owner) emitToUser(String(owner), 'deal:sla', { deal: summary, minutes: mins });
    await postSystemMessage(d, `Over target: ${mins} min in "${STAGE_LABELS[d.stage as DealStage]}".`);
  }
}

async function customerStatusTextTick() {
  if (!customerStatusEnabled() || !customerStatusAutoTextEnabled()) return;
  if (!isWithinSendingHours()) return;
  const mod = await import('./customerStatusAutoText');
  await mod.flushPendingCustomerStatusTexts();
}

async function missingItemTextTick() {
  if (!missingItemAutoTextEnabled()) return;
  if (!isWithinSendingHours()) return;
  const mod = await import('./missingItemAutoText');
  await mod.flushMissingItemReminders();
}

export function startDealDeskScheduler() {
  if (started || process.env.DEAL_DESK_SCHEDULER === 'off') return;
  started = true;
  const timers = [
    setInterval(() => guarded('sla', slaTick), 30000),
    setInterval(() => guarded('stuck', stuckProcessingTick), 60000),
    setInterval(() => guarded('advance', advanceTick), AUTO_ADVANCE_SWEEP_MS),
    setInterval(() => guarded('statusText', customerStatusTextTick), 60000),
    setInterval(() => guarded('missingItems', missingItemTextTick), 60000),
    setInterval(() => guarded('sold', soldTick), 60_000),
  ];
  timers.forEach((t) => (t as any).unref?.());
  setImmediate(() => guarded('sold', soldTick));
}
