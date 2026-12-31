/**
 * The Deal Queue engine. EVERY stage change goes through transition():
 *   - validates the move against STAGE_TRANSITIONS
 *   - closes the current stageHistory entry with its exact duration
 *   - stamps milestone timestamps (first pickup, approved, accepted, …)
 *   - uses an optimistic lock (stage + stageEnteredAt) so two people or two
 *     server instances can never both move the same deal
 *   - writes an audit event, optional system message, and broadcasts live
 */
import { Types } from 'mongoose';
import DealDeskDeal, { IDealDeskDeal } from '../../models/DealDeskDeal.model';
import { DealDeskEvent, DealDeskMessage } from '../../models/DealDeskSupport.model';
import { ApiError } from '../../utils/ApiError';
import { assertFiAdvance, assertSubmitComplete } from './completeness';
import { DealStage, STAGE_LABELS, STAGE_TRANSITIONS } from './constants';
import { emitDealChanged, emitDealMessage } from './realtime';
import { trackApprovalTransition } from './approvalAccuracy.service';
import { shouldClearManualMoveBack } from './stageMoves';
import { noteCustomerStatusChange } from './customerStatusNotify';
import { ensureFinanceManagerForSigned } from './signedFm';
import { getSettings, rolesFor, type Actor } from './access';
import {
  FOLLOW_UP_CLEAR_FIELDS,
  FOLLOW_UP_STAGE,
  assertCanEnterFollowUp,
  assertCanLeaveFollowUp,
  followUpEnterFields,
  isFollowUpStage,
} from './followUp';

export interface TransitionOptions {
  /** Let a Dead deal move (only restoring does this). */
  allowDead?: boolean;
  /** Extra filter conditions that must still hold (e.g. offer.fmId). */
  match?: Record<string, unknown>;
  set?: Record<string, unknown>;
  unset?: string[];
  push?: Record<string, unknown>;
  action?: string;
  meta?: Record<string, unknown>;
  systemMessage?: string;
  /** Skip the STAGE_TRANSITIONS check (internal, e.g. admin repair). */
  force?: boolean;
  /** Return null instead of throwing when the lock is lost (scheduler use). */
  quietConflict?: boolean;
  /** Staff override: allow Submitted even when the intake gate is short. */
  submitOverride?: boolean;
}

const MILESTONE: Partial<Record<DealStage, { field: string; firstOnly: boolean }>> = {
  submitted: { field: 'timestamps.submittedAt', firstOnly: true },
  picked_up: { field: 'timestamps.firstPickedUpAt', firstOnly: true },
  structured: { field: 'timestamps.analyzedAt', firstOnly: false },
  ready_for_fi: { field: 'timestamps.approvedAt', firstOnly: false },
  offered: { field: 'timestamps.firstOfferedAt', firstOnly: true },
  // the FM takes the deal → Working / Deposit; F&I itself starts later
  working: { field: 'timestamps.acceptedAt', firstOnly: false },
  in_fi: { field: 'timestamps.fiStartedAt', firstOnly: false },
  signed: { field: 'timestamps.signedAt', firstOnly: false },
  funded: { field: 'timestamps.fundedAt', firstOnly: false },
  cancelled: { field: 'timestamps.cancelledAt', firstOnly: false },
};

function getPath(obj: any, path: string) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

/** CRM ids are 24 hex characters. System actors such as auto-advance are not. */
function actorObjectId(actor: { id?: string } | null | undefined): Types.ObjectId | undefined {
  const id = actor?.id;
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) return undefined;
  return new Types.ObjectId(id);
}

export async function transition(
  dealOrId: IDealDeskDeal | string | Types.ObjectId,
  to: DealStage,
  actor: Actor | null,
  opts: TransitionOptions = {},
): Promise<IDealDeskDeal | null> {
  const deal =
    typeof dealOrId === 'string' || dealOrId instanceof Types.ObjectId
      ? await DealDeskDeal.findById(dealOrId)
      : dealOrId;
  if (!deal) throw new ApiError(404, 'Deal not found');

  const from = deal.stage as DealStage;
  // A dead deal is frozen until someone restores it.
  if ((deal as any).dead?.at && !opts.allowDead) {
    if (opts.quietConflict) return null;
    throw new ApiError(409, 'This deal is marked Dead. Restore it first.');
  }
  if ((deal as any).duplicateOf?.at) {
    if (opts.quietConflict) return null;
    throw new ApiError(409, 'This deal is closed as a duplicate. Reopen it first.');
  }
  if (to === FOLLOW_UP_STAGE) {
    try {
      assertCanEnterFollowUp(deal as any);
    } catch (err) {
      if (opts.quietConflict) return null;
      throw err;
    }
  } else if (isFollowUpStage(from)) {
    try {
      assertCanLeaveFollowUp(deal as any, to);
    } catch (err) {
      if (opts.quietConflict) return null;
      throw err;
    }
  }
  if (!opts.force && !STAGE_TRANSITIONS[from]?.includes(to)) {
    if (opts.quietConflict) return null;
    throw new ApiError(409, `This deal is "${STAGE_LABELS[from]}" and can't move to "${STAGE_LABELS[to]}".`);
  }
  // Gates use the stage the deal came from while it is parked in Follow Up.
  const gateFrom = isFollowUpStage(from) ? String((deal as any).followUpFromStatus || from) : from;
  // Entering Follow Up is never gated. Leaving it still uses the normal gates.
  if (to !== FOLLOW_UP_STAGE) {
    // Sold, archived, or missing-from-feed vehicles used to hard-block F&I.
    // Signed and the F&I steps that lead to it now continue; callers may attach a warning.
    if (to === 'ready_for_fi' || to === 'in_fi') {
      const { assertFiNotBlockedBySoldVehicle } = await import('./vehicleSoldGuard');
      assertFiNotBlockedBySoldVehicle(deal, to);
    }
    // Forward moves into Structured / Ready for F&I / In F&I need the packet.
    // A step back (Ready for F&I → Structured, In F&I → Structured) does not.
    // Pending $set paths count, so the Deal Builder can fill fields from documents
    // in the same transition that tries to structure the deal.
    assertFiAdvance(deal, gateFrom, to, opts.set);
    // Entering Submitted is the live-desk gate. Deals already past Submitted
    // are not pulled back here. Auto-advance and every other source use this path.
    if (to === 'submitted' && (gateFrom === 'draft' || gateFrom === 'needs_info') && !opts.submitOverride) {
      assertSubmitComplete(deal, opts.set);
    }
  }
  // Every Signed path (Mark signed, undo Funded, repairs) needs an FM on the deal.
  // If none is set, assign the acting user when their role can be an FM.
  let autoAssignedFm: { id: unknown; name: string } | null = null;
  if (to === 'signed') {
    const settings = actor ? await getSettings(String(deal.organizationId)) : null;
    const roles = actor && settings ? rolesFor(actor, settings) : null;
    autoAssignedFm = ensureFinanceManagerForSigned(deal, actor, roles, opts.set);
    if (autoAssignedFm) {
      opts.set = { ...(opts.set || {}), financeManager: autoAssignedFm };
    }
  }

  const now = new Date();
  const history = (deal.stageHistory || []).map((h: any) => (typeof h.toObject === 'function' ? h.toObject() : { ...h }));
  const last = history[history.length - 1];
  if (last && !last.exitedAt) {
    last.exitedAt = now;
    last.durationMs = Math.max(0, now.getTime() - new Date(last.enteredAt).getTime());
  }
  history.push({
    stage: to,
    enteredAt: now,
    actorId: actorObjectId(actor),
    actorName: actor?.name || 'System',
  });

  const $set: Record<string, unknown> = {
    stage: to,
    stageEnteredAt: now,
    stageHistory: history,
    lastActivityAt: now,
    ...(opts.set || {}),
  };
  if (to === FOLLOW_UP_STAGE) Object.assign($set, followUpEnterFields(from, actor, now));
  const milestone = MILESTONE[to];
  if (milestone && (!milestone.firstOnly || !getPath(deal, milestone.field))) $set[milestone.field] = now;
  // First contract date and the FM at that signing stay put if the deal is signed again.
  if (to === 'signed' && !getPath(deal, 'timestamps.firstSignedAt')) $set['timestamps.firstSignedAt'] = now;
  if (to === 'signed' && !getPath(deal, 'signedFinanceManager.id')) {
    const fm = (opts.set as any)?.financeManager || (deal as any).financeManager;
    if (fm?.id) $set.signedFinanceManager = { id: fm.id, name: fm.name || '' };
  }
  if (shouldClearManualMoveBack(from, to, actor?.id) && (deal as any).autoAdvance?.manualMoveBack?.at && !(deal as any).autoAdvance?.manualMoveBack?.clearedAt) {
    $set['autoAdvance.manualMoveBack.clearedAt'] = now;
  }

  const update: Record<string, unknown> = { $set };
  const $unset: Record<string, ''> = { slaNotifiedStage: '' };
  for (const k of opts.unset || []) $unset[k] = '';
  if (isFollowUpStage(from) && to !== FOLLOW_UP_STAGE) {
    for (const k of FOLLOW_UP_CLEAR_FIELDS) $unset[k] = '';
  }
  update.$unset = $unset;
  if (opts.push) update.$push = opts.push;

  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, stage: from, stageEnteredAt: deal.stageEnteredAt, ...(opts.match || {}) },
    update,
    { new: true },
  );

  if (!updated) {
    if (opts.quietConflict) return null;
    throw new ApiError(409, 'Someone else just updated this deal. Refresh and try again.');
  }

  if (to === 'signed' || to === 'funded') {
    try {
      const { markLinkedLeadSoldSafe } = await import('./leadSoldOnSigned');
      await markLinkedLeadSoldSafe(updated, from, to, actor, (deal as any).followUpFromStatus);
    } catch (err) {
      console.error('[deal-desk] marking linked CRM lead Sold failed', err);
    }
  }

  try {
    await trackApprovalTransition({ deal: updated, from, to, actor, override: !!opts.meta?.override });
  } catch (err) {
    console.error('[deal-desk] approval tracking failed', err);
  }

  await DealDeskEvent.create({
    organizationId: updated.organizationId,
    dealId: updated._id,
    action: opts.action || 'stage_changed',
    actorId: actorObjectId(actor),
    actorName: actor?.name || 'System',
    from,
    to,
    meta: opts.meta,
  }).catch((err: unknown) => console.error('[deal-desk] audit write failed', err));

  if (opts.systemMessage) await postSystemMessage(updated, opts.systemMessage);
  if (autoAssignedFm && actor) {
    await logEvent(updated, actor, 'finance_manager_auto_assigned', {
      fmId: String(autoAssignedFm.id),
      fmName: autoAssignedFm.name,
      reason: 'signed',
    });
    await postSystemMessage(updated, `${actor.name} was assigned as Finance Manager when the deal was marked Signed.`);
  }

  emitDealChanged(updated, opts.action || 'stage_changed');
  // Parking or unparking must not text the customer.
  if (to !== FOLLOW_UP_STAGE && !isFollowUpStage(from)) {
    noteCustomerStatusChange(updated, { stage: from, dead: (deal as any).dead || null });
  }
  import('./missingItemAutoText')
    .then(({ scheduleMissingItemReminders }) => scheduleMissingItemReminders(updated))
    .catch((err) => console.error('[deal-desk] missing-item reminder schedule failed', err));
  if (to === 'signed' || to === 'funded') {
    import('./vehicleSoldGuard')
      .then(({ propagateSoldFromDeal }) => propagateSoldFromDeal(updated))
      .catch((err) => console.error('[deal-desk] vehicle sold propagate failed', err));
    import('./turnCars')
      .then(({ recordTurnCarOutcome }) => recordTurnCarOutcome(updated, true))
      .catch((err) => console.error('[deal-desk] turn car outcome failed', err));
  }
  // A deal that was Signed/Funded and is moved back or cancelled no longer sells its unit:
  // clear the "sold on deal #N" flags it left on other deals.
  if ((from === 'signed' || from === 'funded' || to === 'cancelled') && to !== 'signed' && to !== 'funded') {
    import('./vehicleSoldGuard')
      .then(({ releaseSoldFlagsFromDeal }) => releaseSoldFlagsFromDeal(updated))
      .catch((err) => console.error('[deal-desk] releasing sold flags failed', err));
  }
  return updated;
}

export async function postSystemMessage(deal: { _id: any; organizationId: any }, body: string, kind: 'system' | 'ai' = 'system') {
  try {
    const msg = await DealDeskMessage.create({
      organizationId: deal.organizationId,
      dealId: deal._id,
      kind,
      authorName: kind === 'ai' ? 'System · Deal Builder' : 'System',
      body,
    });
    emitDealMessage(msg);
    return msg;
  } catch (err) {
    console.error('[deal-desk] system message failed', err);
    return null;
  }
}

/** Skip a repeat of the same builder line already sitting at the end of the thread. */
export async function postSystemMessageOnce(deal: { _id: any; organizationId: any }, body: string, kind: 'system' | 'ai' = 'system') {
  try {
    const last: any = await DealDeskMessage.findOne({ dealId: deal._id }).sort({ createdAt: -1 }).select('body kind').lean();
    if (last && String(last.body || '') === body) return last;
  } catch (err) {
    console.error('[deal-desk] system message lookup failed', err);
  }
  return postSystemMessage(deal, body, kind);
}

export async function logEvent(deal: any, actor: Actor | null, action: string, meta?: Record<string, unknown>) {
  await DealDeskEvent.create({
    organizationId: deal.organizationId,
    dealId: deal._id,
    action,
    actorId: actorObjectId(actor),
    actorName: actor?.name || 'System',
    meta,
  }).catch((err: unknown) => console.error('[deal-desk] audit write failed', err));
}

/** Time a deal has been in its current stage, in ms. */
export function ageInStage(deal: { stageEnteredAt?: Date }, now = Date.now()): number {
  return deal.stageEnteredAt ? Math.max(0, now - new Date(deal.stageEnteredAt).getTime()) : 0;
}

/** green until target, amber until 2× target, red after. */
export function slaStatus(stage: string, enteredAt: Date | undefined, sla: Record<string, number>, now = Date.now()): 'ok' | 'warn' | 'late' | 'none' {
  if (stage === 'follow_up') return 'none';
  const target = sla[stage];
  if (!target || !enteredAt) return 'none';
  const mins = (now - new Date(enteredAt).getTime()) / 60000;
  if (mins <= target) return 'ok';
  if (mins <= target * 2) return 'warn';
  return 'late';
}
