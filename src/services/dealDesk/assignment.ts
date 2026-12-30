/**
 * Finance Manager assignment — the 5-minute rotation.
 *
 *  - Eligible pool: FMs listed in settings, marked available, under their
 *    active-deal cap. Ordered round-robin by last assignment time.
 *  - Each offer lasts settings.acceptWindowSeconds (default 300). The timer
 *    lives in the database (offer.expiresAt) and is enforced by the
 *    scheduler, so it survives restarts and refreshes — never a browser timer.
 *  - Accept is atomic: only the offered FM, only before expiry, only once.
 *  - Decline or expiry moves to the next FM. After every eligible FM has
 *    passed in a round, a new round starts; past maxRoundsBeforeEscalation
 *    the deal is escalated to managers (and keeps rotating).
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskFmPresence } from '../../models/DealDeskSupport.model';
import { ApiError } from '../../utils/ApiError';
import { getSettings, Actor } from './access';
import { transition, postSystemMessage, logEvent } from './queue';
import { financeManagerAssigned } from './signedFm';
import { emitToStaff, emitToUser, emitDealChanged } from './realtime';
import { toDealSummary } from './serialize';

const oid = (v: string | Types.ObjectId) => (typeof v === 'string' ? new Types.ObjectId(v) : v);

export async function offerNext(dealId: string | Types.ObjectId): Promise<'offered' | 'waiting' | 'skipped'> {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || deal.stage !== 'ready_for_fi') return 'skipped';

  const orgId = String(deal.organizationId);
  const settings = await getSettings(orgId);
  // Manual mode: no rotation — the deal waits in "Ready for F&I" for someone to claim it.
  if ((settings.assignmentMode || 'manual') === 'manual') return 'skipped';
  const fmIds = (settings.financeManagerIds || []).map((x) => String(x));
  if (!fmIds.length) return 'waiting';

  const eligible = await DealDeskFmPresence.find({
    organizationId: deal.organizationId,
    userId: { $in: fmIds.map((id) => oid(id)) },
    available: true,
    activeDealCount: { $lt: settings.maxActiveDealsPerFm || 3 },
  })
    .sort({ lastAssignedAt: 1, updatedAt: 1 })
    .lean();

  if (!eligible.length) return 'waiting';

  let round = deal.offer?.round || 1;
  const triedThisRound = new Set(
    (deal.offerAttempts || []).filter((a) => (a.round || 1) === round).map((a) => String(a.fmId)),
  );
  let candidates = eligible.filter((p) => !triedThisRound.has(String(p.userId)));

  if (!candidates.length) {
    round += 1;
    candidates = eligible;
    if (round > (settings.maxRoundsBeforeEscalation || 1) && !deal.escalatedAt) {
      await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { escalatedAt: new Date() } });
      deal.escalatedAt = new Date();
      await postSystemMessage(deal, `No Finance Manager accepted after a full rotation. Escalated to managers.`);
      await logEvent(deal, null, 'escalated', { round });
      emitToStaff(orgId, 'deal:escalated', toDealSummary(deal));
    }
  }

  const pick = candidates[0];
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (settings.acceptWindowSeconds || 300) * 1000);

  const updated = await transition(deal, 'offered', null, {
    set: { offer: { fmId: pick.userId, fmName: pick.name, offeredAt: now, expiresAt, round } },
    action: 'offered',
    meta: { fmId: String(pick.userId), fmName: pick.name, round, expiresAt },
    quietConflict: true,
  });
  if (!updated) return 'skipped';

  emitToUser(String(pick.userId), 'offer:new', {
    deal: toDealSummary(updated),
    expiresAt,
    windowSeconds: settings.acceptWindowSeconds || 300,
  });
  return 'offered';
}

export async function acceptOffer(dealId: string, actor: Actor) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || String(deal.organizationId) !== actor.orgId) throw new ApiError(404, 'Deal not found');
  if (deal.stage !== 'offered' || String(deal.offer?.fmId) !== actor.id) {
    throw new ApiError(409, 'This offer is no longer yours.');
  }
  const now = new Date();
  if (deal.offer?.expiresAt && deal.offer.expiresAt.getTime() <= now.getTime()) {
    throw new ApiError(409, 'This offer has expired and moved to the next Finance Manager.');
  }

  // accepted → Working / Deposit (the FM presses Start F&I once the deposit is in)
  const updated = await transition(deal, 'working', actor, {
    match: { 'offer.fmId': oid(actor.id), 'offer.expiresAt': { $gt: now } },
    set: {
      financeManager: { id: oid(actor.id), name: actor.name },
      offer: { round: deal.offer?.round || 1 },
    },
    push: {
      offerAttempts: {
        fmId: oid(actor.id),
        fmName: actor.name,
        offeredAt: deal.offer?.offeredAt,
        outcome: 'accepted',
        at: now,
        round: deal.offer?.round || 1,
      },
    },
    action: 'offer_accepted',
    meta: { acceptSeconds: deal.offer?.offeredAt ? Math.round((now.getTime() - deal.offer.offeredAt.getTime()) / 1000) : undefined },
    systemMessage: `${actor.name} took the deal. It’s in Working / Deposit until they start F&I.`,
  });

  await DealDeskFmPresence.updateOne(
    { organizationId: deal.organizationId, userId: oid(actor.id) },
    { $inc: { activeDealCount: 1 }, $set: { lastAssignedAt: now } },
    { upsert: true },
  );
  emitToUser(actor.id, 'offer:cleared', { dealId, reason: 'accepted' });
  emitPresence(String(deal.organizationId)).catch(() => {});
  return updated;
}

async function moveOn(dealId: string, fmId: string, outcome: 'declined' | 'expired' | 'withdrawn', actor: Actor | null, offeredAt?: Date) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || deal.stage !== 'offered' || String(deal.offer?.fmId) !== fmId) return null;
  if (offeredAt && deal.offer?.offeredAt && deal.offer.offeredAt.getTime() !== offeredAt.getTime()) return null;

  const now = new Date();
  const name = deal.offer?.fmName || 'Finance Manager';
  const updated = await transition(deal, 'ready_for_fi', actor, {
    match: { 'offer.fmId': oid(fmId), 'offer.offeredAt': deal.offer?.offeredAt },
    set: { offer: { round: deal.offer?.round || 1 } },
    push: {
      offerAttempts: { fmId: oid(fmId), fmName: name, offeredAt: deal.offer?.offeredAt, outcome, at: now, round: deal.offer?.round || 1 },
    },
    action: `offer_${outcome}`,
    systemMessage:
      outcome === 'expired'
        ? `${name} didn't accept in time. Moving to the next Finance Manager.`
        : outcome === 'declined'
          ? `${name} passed. Moving to the next Finance Manager.`
          : undefined,
    quietConflict: outcome === 'expired',
  });
  emitToUser(fmId, 'offer:cleared', { dealId, reason: outcome });
  if (updated) await offerNext(updated._id as Types.ObjectId);
  return updated;
}

export async function declineOffer(dealId: string, actor: Actor) {
  const res = await moveOn(dealId, actor.id, 'declined', actor);
  if (!res) throw new ApiError(409, 'This offer is no longer yours.');
  return res;
}

export async function expireOffer(dealId: string, fmId: string, offeredAt?: Date) {
  return moveOn(dealId, fmId, 'expired', null, offeredAt);
}

/** FM hands a deal back (Working / Deposit or In F&I → ready_for_fi) — it goes back into rotation. */
export async function releaseDeal(dealId: string, actor: Actor, reason?: string) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || String(deal.organizationId) !== actor.orgId) throw new ApiError(404, 'Deal not found');
  const fmId = String(deal.financeManager?.id || '');
  const updated = await transition(deal, 'ready_for_fi', actor, {
    unset: ['financeManager'],
    set: { offer: { round: 1 }, escalatedAt: null },
    action: 'released',
    meta: { reason },
    systemMessage: `${actor.name} released the deal back to the F&I queue${reason ? `: ${reason}` : '.'}`,
  });
  if (fmId) await decrementFm(String(deal.organizationId), fmId);
  if (updated) {
    await offerNext(updated._id as Types.ObjectId);
    await announceReadyForFi(updated);
  }
  return updated;
}

export async function decrementFm(orgId: string, fmId: string) {
  await DealDeskFmPresence.updateOne(
    { organizationId: oid(orgId), userId: oid(fmId), activeDealCount: { $gt: 0 } },
    { $inc: { activeDealCount: -1 } },
  );
  emitPresence(orgId).catch(() => {});
}

export async function setAvailability(actor: Actor, available: boolean) {
  const presence = await DealDeskFmPresence.findOneAndUpdate(
    { organizationId: oid(actor.orgId), userId: oid(actor.id) },
    { $set: { available, name: actor.name } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  await emitPresence(actor.orgId);
  if (available) await offerWaitingDeals(actor.orgId);
  return presence;
}

/** Try to place every ready_for_fi deal in an org (oldest first). */
export async function offerWaitingDeals(orgId: string) {
  const waiting = await DealDeskDeal.find({ organizationId: oid(orgId), stage: 'ready_for_fi', 'dead.at': null })
    .sort({ stageEnteredAt: 1 })
    .select('_id')
    .limit(50)
    .lean();
  for (const d of waiting) {
    const r = await offerNext(d._id as Types.ObjectId);
    if (r === 'waiting') break; // nobody free — stop early
  }
}

export async function listPresence(orgId: string) {
  const settings = await getSettings(orgId);
  const ids = (settings.financeManagerIds || []).map((x) => String(x));
  const rows = await DealDeskFmPresence.find({ organizationId: oid(orgId), userId: { $in: ids.map((i) => oid(i)) } }).lean();
  const byId = new Map(rows.map((r) => [String(r.userId), r]));
  return ids.map((id) => {
    const r: any = byId.get(id);
    return {
      userId: id,
      name: r?.name || '',
      available: !!r?.available,
      activeDealCount: r?.activeDealCount || 0,
      lastAssignedAt: r?.lastAssignedAt || null,
    };
  });
}

export async function emitPresence(orgId: string) {
  emitToStaff(orgId, 'fm:presence', await listPresence(orgId));
}

/** Called when a deal leaves in_fi for signed/cancelled. */
export async function onLeaveFi(deal: any) {
  if (deal.financeManager?.id) await decrementFm(String(deal.organizationId), String(deal.financeManager.id));
}

export { emitDealChanged };

/* ───────────────────────── manual assignment ───────────────────────── */

export type AssignRole = 'fm' | 'reviewer' | 'salesperson';
export interface AssignTarget {
  id: string;
  name: string;
}

async function bumpFm(orgId: string, fm: AssignTarget, now = new Date()) {
  await DealDeskFmPresence.updateOne(
    { organizationId: oid(orgId), userId: oid(fm.id) },
    { $inc: { activeDealCount: 1 }, $set: { lastAssignedAt: now, name: fm.name } },
    { upsert: true },
  );
}

/**
 * Hand a deal to a specific person — used when someone is already working
 * it (an FM who has the customer in their office, a desk manager who took
 * the call). Skips the rotation; every change is audited and broadcast.
 *
 *  fm          structured* / ready_for_fi / offered → in_fi with that FM
 *              in_fi → swap FMs (active-deal counts move with it)
 *              signed / funded → corrects the FM on record
 *              (*structured needs `force` — managers only, enforced by caller)
 *  reviewer    submitted → picked_up; any other open stage just changes owner
 *  salesperson changes the salesperson on record
 */
export async function assignDeal(
  dealId: string,
  role: AssignRole,
  target: AssignTarget,
  actor: Actor,
  opts: { note?: string; force?: boolean } = {},
) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || String(deal.organizationId) !== actor.orgId) throw new ApiError(404, 'Deal not found');
  const orgId = String(deal.organizationId);
  const person = { id: oid(target.id), name: target.name };
  const by = actor.id === target.id ? `${actor.name} took` : `${actor.name} assigned`;
  const forWho = actor.id === target.id ? '' : ` to ${target.name}`;
  const note = opts.note ? ` — ${opts.note}` : '';
  const now = new Date();
  const stage = deal.stage === 'follow_up' ? String((deal as any).followUpFromStatus || deal.stage) : deal.stage;
  let updated: any = null;

  if (role === 'fm') {
    if (['structured', 'ready_for_fi', 'offered'].includes(stage)) {
      if (stage === 'structured' && !opts.force) throw new ApiError(400, 'Approve the deal for F&I first, or have a manager assign it directly.');
      const prevOffer = stage === 'offered' ? String(deal.offer?.fmId || '') : '';
      // the FM gets it in Working / Deposit
      updated = await transition(deal, 'working', actor, {
        set: { financeManager: person, offer: { round: deal.offer?.round || 1 }, escalatedAt: null },
        push:
          prevOffer && prevOffer !== target.id
            ? { offerAttempts: { fmId: oid(prevOffer), fmName: deal.offer?.fmName, offeredAt: deal.offer?.offeredAt, outcome: 'withdrawn', at: now, round: deal.offer?.round || 1 } }
            : prevOffer === target.id
              ? { offerAttempts: { fmId: oid(prevOffer), fmName: deal.offer?.fmName, offeredAt: deal.offer?.offeredAt, outcome: 'accepted', at: now, round: deal.offer?.round || 1 } }
              : undefined,
        action: 'assigned_fm',
        meta: { fmId: target.id, fmName: target.name, from: stage, note: opts.note },
        force: stage === 'structured',
        systemMessage: `${by} the deal${forWho} as Finance Manager${note}.`,
      });
      await bumpFm(orgId, target, now);
      if (prevOffer) emitToUser(prevOffer, 'offer:cleared', { dealId, reason: prevOffer === target.id ? 'accepted' : 'withdrawn' });
    } else if (stage === 'working' || stage === 'in_fi' || stage === 'signed' || stage === 'funded') {
      const prev = String(deal.financeManager?.id || '');
      if (prev === target.id) throw new ApiError(400, `${target.name} is already the Finance Manager on this deal.`);
      updated = await DealDeskDeal.findOneAndUpdate(
        { _id: deal._id, stage, ...(prev ? { 'financeManager.id': oid(prev) } : {}) },
        { $set: { financeManager: person, lastActivityAt: now } },
        { new: true },
      );
      if (!updated) throw new ApiError(409, 'Someone else just updated this deal. Refresh and try again.');
      if (stage === 'in_fi' || stage === 'working') {
        if (prev) await decrementFm(orgId, prev);
        await bumpFm(orgId, target, now);
      }
      await logEvent(updated, actor, 'reassigned_fm', { from: prev || undefined, fromName: deal.financeManager?.name, to: target.id, toName: target.name, note: opts.note });
      await postSystemMessage(updated, `${actor.name} moved the deal from ${deal.financeManager?.name || 'no one'} to ${target.name}${note}.`);
      emitDealChanged(updated, 'reassigned');
      if (prev && prev !== actor.id) emitToUser(prev, 'deal:unassigned', { deal: toDealSummary(updated), role });
    } else {
      throw new ApiError(400, 'A Finance Manager can be assigned once the deal is structured.');
    }
    emitPresence(orgId).catch(() => {});
  } else if (role === 'reviewer') {
    if (['signed', 'funded', 'cancelled', 'draft'].includes(stage)) throw new ApiError(400, 'This deal has no desk owner to change at this stage.');
    if (stage === 'submitted') {
      updated = await transition(deal, 'picked_up', actor, {
        set: { reviewer: person },
        action: 'assigned_reviewer',
        meta: { reviewerId: target.id, reviewerName: target.name, note: opts.note },
        systemMessage: `${by} the deal${forWho}${note}.`,
      });
    } else {
      const prev = String(deal.reviewer?.id || '');
      if (prev === target.id) throw new ApiError(400, `${target.name} is already working this deal.`);
      updated = await DealDeskDeal.findOneAndUpdate({ _id: deal._id, stage }, { $set: { reviewer: person, lastActivityAt: now } }, { new: true });
      if (!updated) throw new ApiError(409, 'Someone else just updated this deal. Refresh and try again.');
      await logEvent(updated, actor, 'reassigned_reviewer', { from: prev || undefined, fromName: deal.reviewer?.name, to: target.id, toName: target.name, note: opts.note });
      await postSystemMessage(updated, `${actor.name} handed the desk work to ${target.name}${note}.`);
      emitDealChanged(updated, 'reassigned');
      if (prev && prev !== actor.id) emitToUser(prev, 'deal:unassigned', { deal: toDealSummary(updated), role });
    }
  } else {
    if (['funded', 'cancelled'].includes(stage)) throw new ApiError(400, 'This deal is closed.');
    const prev = String(deal.salesperson?.id || '');
    if (prev === target.id) throw new ApiError(400, `${target.name} is already the salesperson.`);
    updated = await DealDeskDeal.findOneAndUpdate(
      { _id: deal._id },
      { $set: { salesperson: person, 'worksheet.salesRepName': target.name, lastActivityAt: now } },
      { new: true },
    );
    if (!updated) throw new ApiError(409, 'Someone else just updated this deal. Refresh and try again.');
    const savedId = String(updated.salesperson?.id || '');
    if (savedId !== String(target.id)) throw new ApiError(500, 'The salesperson change did not save. Refresh and try again.');
    await logEvent(updated, actor, 'reassigned_salesperson', { from: prev || undefined, fromName: deal.salesperson?.name, to: target.id, toName: target.name, note: opts.note });
    await postSystemMessage(updated, `${actor.name} set the salesperson to ${target.name}${note}.`);
    emitDealChanged(updated, 'reassigned');
  }

  if (updated && target.id !== actor.id) emitToUser(target.id, 'deal:assigned', { deal: toDealSummary(updated), role, by: actor.name });
  return updated;
}

/** Undo the FM decrement made when a deal left in_fi (signed → back to in_fi). */
export async function reattachFm(deal: any) {
  if (deal.financeManager?.id) await bumpFm(String(deal.organizationId), { id: String(deal.financeManager.id), name: deal.financeManager.name || '' });
  emitPresence(String(deal.organizationId)).catch(() => {});
}

/* ───────────────────────── claim ───────────────────────── */

/**
 * A Finance Manager takes a deal themselves ("Claim"). Works in both modes:
 * from Ready for F&I, or from an offer that is still open. Respects the
 * per-FM active-deal limit unless the person is a manager.
 */
export async function claimDeal(dealId: string, actor: Actor, opts: { isManager?: boolean } = {}) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || String(deal.organizationId) !== actor.orgId) throw new ApiError(404, 'Deal not found');
  if (!['ready_for_fi', 'offered'].includes(deal.stage)) throw new ApiError(409, 'This deal isn’t waiting for a Finance Manager any more.');
  const { assertFmMayTakeDeal } = await import('./fmResponseClock');
  await assertFmMayTakeDeal(deal, actor.id);
  if (deal.stage === 'offered' && String(deal.offer?.fmId) === actor.id) return acceptOffer(dealId, actor);
  // Claiming fills an empty FM. An existing FM is left in place unless this claim replaces them through assignDeal.
  if (financeManagerAssigned(deal) && String(deal.financeManager?.id) !== actor.id && !opts.isManager) {
    throw new ApiError(409, `${deal.financeManager?.name || 'Another Finance Manager'} is already assigned to this deal.`);
  }
  if (!opts.isManager) {
    const settings = await getSettings(actor.orgId);
    const me = await DealDeskFmPresence.findOne({ organizationId: deal.organizationId, userId: oid(actor.id) }).lean();
    const limit = settings.maxActiveDealsPerFm || 3;
    if (me && (me.activeDealCount || 0) >= limit)
      throw new ApiError(400, `You already have ${me.activeDealCount} deals in F&I (limit ${limit}). Finish or release one first, or ask a manager to assign it.`);
  }
  return assignDeal(dealId, 'fm', { id: actor.id, name: actor.name }, actor, { note: 'claimed' });
}

/** In manual mode, let every Finance Manager know a deal is ready to claim. */
export async function announceReadyForFi(deal: any) {
  const settings = await getSettings(String(deal.organizationId));
  if ((settings.assignmentMode || 'manual') !== 'manual') return;
  for (const id of (settings.financeManagerIds || []).map(String)) emitToUser(id, 'deal:claimable', toDealSummary(deal));
}
