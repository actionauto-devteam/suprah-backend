/**
 * Runs auto-advance and alternative structures against live deals.
 * Stage changes still go through transition(), so the F&I gate is unchanged.
 */
import { Types } from 'mongoose';
import CrmUser from '../../models/CrmUser.model';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskLender, DealDeskMessage } from '../../models/DealDeskSupport.model';
import Vehicle from '../../models/Vehicle.model';
import { holdPayload, type HoldContext } from './autoAdvanceHolds';
import { holdsBlockingAdvance } from './autoAdvanceDecision';
import { isCashDeal, STOCK_HOLDING_STAGES } from './constants';
import { normalizeStockNumber } from './duplicateStock';
import notificationService from '../notification.service';
import { orgIdVariants } from '../../utils/crmStaff';
import { announceReadyForFi } from './assignment';
import { attachStoredEligibilityRules } from './lenderRuleLookup';
import {
  alternativesChanged,
  alternativesNotice,
  buildAlternatives,
  qualificationGaps,
  vehicleClass,
  type InventoryUnit,
} from './alternatives';
import { getSettings } from './access';
import {
  alternativeRecipients,
  autoAdvanceStatus,
  builderErrorText,
  builderFailureLabel,
  dealLink,
  lenderDoesntQualify,
  deliverSigningDraft,
  historyOf,
  readyMessage,
  readyRecipients,
  signingOf,
  structureFingerprint,
  type AdvanceDecision,
} from './autoAdvanceDecision';
import { runAutoAdvanceLoop } from './autoAdvanceRun';
import { customerName, toDealSummary } from './serialize';
import { alternativesEnabled, autoAdvanceEnabled, autoAdvanceMinReadiness, autoSigningTextEnabled, isPurchaseContract } from './flags';
import { startAnalysis } from './pipeline';
import { logEvent, postSystemMessage, transition } from './queue';
import { emitDealChanged, emitToUser } from './realtime';

const AUTO_ACTOR = { id: 'auto', name: 'Auto', role: 'employee' as const, orgId: '' };

function plain(deal: any) {
  return typeof deal?.toObject === 'function' ? deal.toObject() : deal;
}

export function autoAdvancePayload(deal: any) {
  // Hold checks must see stored fields, not empty mongoose nested objects.
  const viewDeal = plain(deal);
  if (deal?.autoAdvanceHoldContext) viewDeal.autoAdvanceHoldContext = deal.autoAdvanceHoldContext;
  if (deal?.threadMessages) viewDeal.threadMessages = deal.threadMessages;
  const view = autoAdvanceStatus(viewDeal, { enabled: autoAdvanceEnabled(), minReadiness: autoAdvanceMinReadiness() });
  const reasons = holdsBlockingAdvance(viewDeal, viewDeal?.autoAdvanceHoldContext);
  return {
    ...view,
    minReadiness: autoAdvanceMinReadiness(),
    history: historyOf(viewDeal),
    signingText: signingOf(viewDeal),
    hold: holdPayload(reasons),
    autoAdvanceHold: holdPayload(reasons),
  };
}

async function loadHoldContext(deal: any): Promise<HoldContext> {
  const messages = await DealDeskMessage.find({ dealId: deal._id }).sort({ createdAt: -1 }).limit(200).lean();
  const stock = normalizeStockNumber(deal?.vehicle?.stockNumber);
  const vin = String(deal?.vehicle?.vin || '').trim().toUpperCase();
  const or: Record<string, unknown>[] = [];
  if (stock) {
    or.push({ 'vehicle.stockKey': stock });
    or.push({ 'vehicle.stockNumber': new RegExp(`^${stock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
  }
  if (vin) or.push({ 'vehicle.vin': vin });
  const otherDeals = or.length
    ? await DealDeskDeal.find({
        organizationId: deal.organizationId,
        _id: { $ne: deal._id },
        stage: { $in: STOCK_HOLDING_STAGES },
        'dead.at': null, 'duplicateOf.at': null,
        $or: or,
      })
        .select('dealNumber stage followUpFromStatus dead vehicle.stockNumber vehicle.vin')
        .lean()
    : [];
  let vehicle: HoldContext['vehicle'] = null;
  if (stock || vin) {
    const found: any = await Vehicle.findOne({
      organizationId: { $in: orgIdVariants(String(deal.organizationId)) },
      isDeleted: { $ne: true },
      $or: [...(vin ? [{ vin }] : []), ...(stock ? [{ stockNumber: new RegExp(`^${stock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }] : [])],
    })
      .select('status stockNumber vin isDeleted')
      .lean();
    vehicle = found || null;
  }
  return { messages, otherDeals, vehicle };
}

async function withHoldContext(deal: any) {
  const ctx = await loadHoldContext(deal);
  const plainDeal = plain(deal);
  plainDeal.autoAdvanceHoldContext = ctx;
  plainDeal.threadMessages = ctx.messages;
  if (typeof deal.set === 'function') {
    deal.autoAdvanceHoldContext = ctx;
    deal.threadMessages = ctx.messages;
  }
  return typeof deal.toObject === 'function' ? Object.assign(deal, { autoAdvanceHoldContext: ctx, threadMessages: ctx.messages }) : plainDeal;
}

async function persistHold(deal: any) {
  const reasons = holdsBlockingAdvance(deal, deal?.autoAdvanceHoldContext);
  const hold = holdPayload(reasons);
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    hold
      ? { $set: { autoAdvanceHold: hold, 'autoAdvance.hold': hold } }
      : { $unset: { autoAdvanceHold: '', 'autoAdvance.hold': '' } },
  );
  return hold;
}

export function alternativesPayload(deal: any) {
  const stored = deal?.alternatives;
  return {
    generatedAt: stored?.generatedAt || null,
    reasons: stored?.reasons || [],
    inputs: stored?.inputs || null,
    options: (stored?.options || []).map((option: any) => ({
      rank: option.rank,
      kind: option.kind,
      generatedAt: option.generatedAt,
      inputs: option.inputs || stored?.inputs || null,
      lenderId: option.lenderId || null,
      lender: option.lender || null,
      term: option.term ?? null,
      rate: option.rate ?? null,
      payment: option.payment ?? null,
      down: option.down ?? null,
      ltv: option.ltv ?? null,
      amountFinanced: option.amountFinanced ?? null,
      approvalOdds: option.approvalOdds ?? null,
      gross: option.gross ?? null,
      changed: option.changed || '',
      needsCoSigner: !!option.needsCoSigner,
      vehicle: option.vehicle?.stockNumber || option.vehicle?.year || option.vehicle?.make
        ? {
            stockNumber: option.vehicle.stockNumber || null,
            year: option.vehicle.year ?? null,
            make: option.vehicle.make || null,
            model: option.vehicle.model || null,
            price: option.vehicle.price ?? null,
            bodyStyle: option.vehicle.bodyStyle || null,
          }
        : null,
    })),
  };
}

async function managerIds(orgId: string): Promise<string[]> {
  const rows = await CrmUser.find({
    organizationId: { $in: orgIdVariants(orgId) },
    role: { $in: ['manager', 'admin'] },
    isActive: { $ne: false },
  })
    .select('_id')
    .lean();
  return rows.map((row: any) => String(row._id));
}

async function notifyUsers(deal: any, userIds: string[], title: string, message: string, type: 'deal_desk_ready' | 'deal_desk_options', idempotencyKey: string) {
  const route = dealLink(String(deal._id));
  const event = type === 'deal_desk_ready' ? 'deal:ready_for_fi' : 'deal:alternatives';
  for (const userId of userIds) {
    emitToUser(userId, event, { deal: toDealSummary(deal), message, route });
    try {
      await notificationService.createNotification({
        userId,
        organizationId: String(deal.organizationId),
        type,
        title,
        message,
        metadata: { dealId: String(deal._id), dealNumber: deal.dealNumber, route },
        idempotencyKey,
      });
    } catch (err) {
      console.error('[deal-desk] notification failed', String(deal._id), (err as any)?.message || err);
    }
  }
}

async function notifyReady(deal: any) {
  const settings = await getSettings(String(deal.organizationId));
  const managers = deal.financeManager?.id ? [] : await managerIds(String(deal.organizationId));
  const ids = readyRecipients(deal, settings, managers);
  const lenderName = deal.selectedLender?.name || (isCashDeal(deal) ? 'cash' : isPurchaseContract(deal) ? 'the in-house contract' : 'the desk');
  const message = readyMessage({ dealNumber: deal.dealNumber, customerName: customerName(deal.customer), lenderName });
  await notifyUsers(deal, ids, `Deal #${deal.dealNumber} is ready to sign`, message, 'deal_desk_ready', `ready:${deal._id}:${deal.stageEnteredAt ? new Date(deal.stageEnteredAt).toISOString() : ''}`);
  await announceReadyForFi(deal);
}

async function saveSigningDraft(deal: any, draft: { status: 'pending' | 'sent'; body: string; draftedAt: Date; sentAt?: Date }) {
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $set: {
        'autoAdvance.signingText': {
          status: draft.status,
          body: draft.body,
          draftedAt: draft.draftedAt,
          ...(draft.sentAt ? { sentAt: draft.sentAt } : {}),
        },
      },
    },
  );
}

/** Automated signing text. Flag, consent, STOP, and quiet hours all apply. */
export async function sendSigningSms(deal: any, body: string): Promise<boolean> {
  const phone = String(deal?.customer?.phone || '').trim();
  const salespersonId = deal?.salesperson?.id;
  if (!phone || !salespersonId) return false;
  const { sendGatedAutomatedCustomerText } = await import('./automatedCustomerText');
  const result = await sendGatedAutomatedCustomerText({
    flagEnabled: autoSigningTextEnabled(),
    organizationId: deal.organizationId,
    phone,
    body,
    customerName: customerName(deal.customer),
    leadId: deal.customer?.leadId,
  });
  return result.sent;
}

async function draftSigning(deal: any) {
  await deliverSigningDraft(deal, {
    save: (draft) => saveSigningDraft(deal, draft),
    send: autoSigningTextEnabled() ? (phone, body) => sendSigningSms({ ...plain(deal), customer: { ...plain(deal).customer, phone } }, body) : undefined,
  });
}

async function moveDeal(deal: any, to: 'picked_up' | 'ready_for_fi', entry: any, note: string) {
  const stored = {
    from: entry.from,
    to: entry.to,
    at: entry.at,
    by: 'auto' as const,
    reasons: [...entry.reasons],
    readiness: entry.readiness,
    lenderId: entry.lenderId,
  };
  return transition(deal, to, AUTO_ACTOR, {
    action: 'auto_advanced',
    meta: stored,
    systemMessage: note,
    push: { 'autoAdvance.history': stored },
    set: {
      'autoAdvance.status': to === 'ready_for_fi' ? 'ready' : 'advancing',
      'autoAdvance.waitingOn': [],
      'autoAdvance.blockers': [],
      'autoAdvance.lastEvaluatedAt': new Date(),
      autoAdvanceHold: null,
      'autoAdvance.hold': null,
    },
    quietConflict: true,
  });
}

async function selectLender(deal: any, match: any) {
  if (lenderDoesntQualify(match, deal?.doesntQualify)) return null;
  const lenderId = match.lenderId && /^[a-f0-9]{24}$/i.test(String(match.lenderId)) ? new Types.ObjectId(String(match.lenderId)) : undefined;
  const selected = {
    ...match,
    ...(lenderId ? { lenderId } : {}),
    selectedAt: new Date(),
    selectedBy: { name: 'Auto' },
    note: 'Selected automatically',
  };
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, stage: deal.stage },
    { $set: { selectedLender: selected, lastActivityAt: new Date() } },
    { new: true },
  );
  if (!updated) return null;
  await logEvent(updated, AUTO_ACTOR, 'auto_lender_selected', {
    lender: match.name,
    lenderId: lenderId ? String(lenderId) : null,
    rate: match.rate,
    term: match.term,
    payment: match.payment,
    fit: match.fit,
  });
  await postSystemMessage(updated, `Auto-selected ${match.name}${match.rate != null ? ` — ${match.rate}% for ${match.term} mo` : ''}.`);
  const { refreshStoredFundingNotes } = await import('./pipeline');
  const noted = (await refreshStoredFundingNotes(String(updated._id)).catch(() => null)) || updated;
  emitDealChanged(noted, 'lender_selected');
  return noted;
}

async function runBuilder(deal: any) {
  const fingerprint = structureFingerprint(deal);
  const marked = await DealDeskDeal.updateOne(
    { _id: deal._id, stage: 'picked_up' },
    { $set: { 'autoAdvance.builderResult': 'running', 'autoAdvance.builderFingerprint': fingerprint, 'autoAdvance.lastEvaluatedAt': new Date() } },
  );
  if (!marked.matchedCount) return;
  await startAnalysis(String(deal._id), { ...AUTO_ACTOR, orgId: String(deal.organizationId) }, { automatic: true });
}

async function saveStatus(deal: any, decision: AdvanceDecision) {
  const reasons = holdsBlockingAdvance(deal, deal?.autoAdvanceHoldContext);
  const hold = holdPayload(reasons);
  await DealDeskDeal.updateOne(
    { _id: deal._id, stage: deal.stage },
    {
      $set: {
        'autoAdvance.status': decision.status,
        'autoAdvance.waitingOn': decision.blockers.map((item) => item.label),
        'autoAdvance.blockers': decision.blockers,
        'autoAdvance.lastEvaluatedAt': new Date(),
        ...(hold ? { autoAdvanceHold: hold, 'autoAdvance.hold': hold } : {}),
      },
      ...(hold ? {} : { $unset: { autoAdvanceHold: '', 'autoAdvance.hold': '' } }),
    },
  );
}

async function loadSimilarInventory(deal: any): Promise<{ units: InventoryUnit[]; dealClass: string }> {
  const orgId = String(deal.organizationId);
  const stock = String(deal?.vehicle?.stockNumber || '').trim();
  const price = Number(deal?.fourSquare?.salePrice || deal?.vehicle?.price || 0);
  if (!(price > 0)) return { units: [], dealClass: '' };
  let body = vehicleClass(deal.vehicle);
  if (!body && stock) {
    const current: any = await Vehicle.findOne({
      organizationId: { $in: orgIdVariants(orgId) },
      stockNumber: stock,
      isDeleted: { $ne: true },
    })
      .select('bodyStyle vehicleType')
      .lean();
    body = vehicleClass(current);
  }
  if (!body) return { units: [], dealClass: '' };
  const rows: any[] = await Vehicle.find({
    organizationId: { $in: orgIdVariants(orgId) },
    isDeleted: { $ne: true },
    isArchived: { $ne: true },
    status: { $in: ['Ready for Sale', 'In Transit'] },
    price: { $gt: 0, $lt: price },
    $or: [{ bodyStyle: new RegExp(`^${body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }, { vehicleType: new RegExp(`^${body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }],
    ...(stock ? { stockNumber: { $ne: stock } } : {}),
  })
    .select('stockNumber year make modelName price bodyStyle vehicleType cost mileage')
    .limit(20)
    .lean();
  return {
    dealClass: body,
    units: rows.map((row) => ({
      stockNumber: row.stockNumber,
      year: row.year,
      make: row.make,
      model: row.modelName,
      price: row.price,
      bodyStyle: row.bodyStyle,
      vehicleType: row.vehicleType,
      cost: row.cost,
      mileage: row.mileage,
    })),
  };
}

async function clearAlternatives(deal: any) {
  if (!deal?.alternatives?.generatedAt && !(deal?.alternatives?.options || []).length) return;
  await DealDeskDeal.updateOne({ _id: deal._id }, { $unset: { alternatives: '' } });
}

export async function refreshAlternatives(deal: any) {
  if (!alternativesEnabled()) return;
  const current = plain(deal);
  if (isCashDeal(current) || !current?.analysis?.computedAt) {
    if (isCashDeal(current)) await clearAlternatives(current);
    return;
  }
  const analysis = {
    ...(current.analysis || {}),
    lenderMatches: current.lenderMatches || current.analysis?.lenderMatches || [],
    doesntQualify: current.doesntQualify || current.analysis?.doesntQualify || [],
  };
  const gaps = qualificationGaps(current, analysis);
  if (!gaps.length) {
    await clearAlternatives(current);
    return;
  }
  const lenders = await attachStoredEligibilityRules(
    current.organizationId,
    await DealDeskLender.find({ organizationId: current.organizationId, active: true }).lean(),
  );
  const inventory = await loadSimilarInventory(current);
  const built = buildAlternatives({
    deal: current,
    lenders: lenders as any,
    inventory: inventory.units,
    analysis,
    dealClass: inventory.dealClass,
    now: new Date(),
  });
  if (!built) {
    await clearAlternatives(current);
    return;
  }
  const alreadyTold = current.alternatives?.notifiedFingerprint === built.fingerprint;
  if (current.alternatives?.fingerprint === built.fingerprint && (alreadyTold || !built.options.length)) return;
  if (current.alternatives?.fingerprint !== built.fingerprint) {
    await DealDeskDeal.updateOne(
      { _id: current._id },
      {
        $set: {
          alternatives: {
            generatedAt: new Date(built.generatedAt),
            reasons: built.reasons,
            inputs: built.inputs,
            fingerprint: built.fingerprint,
            notifiedFingerprint: current.alternatives?.notifiedFingerprint,
            options: built.options.map((option) => ({ ...option, generatedAt: new Date(option.generatedAt) })),
          },
        },
      },
    );
  }
  if (!built.options.length || alreadyTold || !alternativesChanged(current.alternatives?.notifiedFingerprint, built.fingerprint)) return;
  const settings = await getSettings(String(current.organizationId));
  const managers = current.financeManager?.id ? [] : await managerIds(String(current.organizationId));
  const ids = alternativeRecipients(current, settings, managers);
  const message = alternativesNotice(current.dealNumber, customerName(current.customer), built.options);
  await notifyUsers(current, ids, `Deal #${current.dealNumber} has other options`, message, 'deal_desk_options', `alts:${current._id}:${built.fingerprint}`);
  await DealDeskDeal.updateOne({ _id: current._id }, { $set: { 'alternatives.notifiedFingerprint': built.fingerprint } });
}

export async function advanceDeal(dealOrId: any) {
  if (!autoAdvanceEnabled()) return null;
  const id = dealOrId?._id || dealOrId;
  let deal = await DealDeskDeal.findById(id);
  if (!deal) return null;
  deal = await withHoldContext(deal);
  await persistHold(deal);
  return runAutoAdvanceLoop(deal, {
    enabled: autoAdvanceEnabled,
    minReadiness: autoAdvanceMinReadiness,
    move: moveDeal,
    selectLender,
    runBuilder,
    notifyReady,
    draftSigning,
    saveStatus,
  });
}

const inflight = new Set<string>();

/** Schedule a pass after the current request finishes. Safe to call often. */
export function kickAutoAdvance(dealId: unknown) {
  const id = String(dealId || '');
  if (!id || inflight.has(id)) return;
  if (!autoAdvanceEnabled() && !alternativesEnabled()) return;
  inflight.add(id);
  setImmediate(() => {
    runDeal(id)
      .catch((err) => console.error('[deal-desk] auto-advance failed', id, (err as any)?.message || err))
      .finally(() => inflight.delete(id));
  });
}

async function runDeal(dealId: string) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || deal.dead?.at || (deal as any).duplicateOf?.at) return;
  if (alternativesEnabled() && deal.analysis?.computedAt) await refreshAlternatives(deal);
  if (autoAdvanceEnabled()) await advanceDeal(deal._id);
}

/** Called when the Deal Builder lands a deal on Structured. */
export async function onDealStructured(deal: any) {
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    { $set: { 'autoAdvance.builderResult': 'structured' }, $unset: { 'autoAdvance.builderError': '' } },
  );
  const fresh = (await DealDeskDeal.findById(deal._id)) || deal;
  if (alternativesEnabled()) await refreshAlternatives(fresh);
  if (autoAdvanceEnabled()) await advanceDeal(fresh._id);
}

/** Builder priced the deal and left it in review because a packet item is still needed. */
export async function noteBuilderHeld(dealId: string) {
  await DealDeskDeal.updateOne(
    { _id: dealId },
    {
      $set: { 'autoAdvance.builderResult': 'held', 'autoAdvance.lastEvaluatedAt': new Date() },
      $unset: { 'autoAdvance.builderError': '' },
    },
  );
  kickAutoAdvance(dealId);
}

/** The Deal Builder threw. Remember why, and don't retry the same worksheet. */
export async function noteBuilderFailed(dealId: string, err?: unknown) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal) return;
  const builderError = builderErrorText(err);
  const label = builderFailureLabel({ autoAdvance: { builderError } });
  await DealDeskDeal.updateOne(
    { _id: deal._id },
    {
      $set: {
        'autoAdvance.builderResult': 'failed',
        'autoAdvance.builderFingerprint': structureFingerprint(deal),
        'autoAdvance.builderError': builderError,
        'autoAdvance.status': 'waiting',
        'autoAdvance.waitingOn': [label],
        'autoAdvance.blockers': [{ code: 'builder', label }],
        'autoAdvance.lastEvaluatedAt': new Date(),
      },
    },
  );
}

export async function autoAdvanceSweep() {
  if (!autoAdvanceEnabled()) return;
  const deals = await DealDeskDeal.find({
    stage: { $in: ['submitted', 'picked_up', 'structured'] },
    'dead.at': null, 'duplicateOf.at': null,
    'autoAdvance.paused': { $ne: true },
  })
    .select('_id')
    .sort({ 'autoAdvance.lastEvaluatedAt': 1, stageEnteredAt: 1 })
    .limit(200)
    .lean();
  for (const deal of deals) {
    await runDeal(String(deal._id)).catch((err) => console.error('[deal-desk] auto-advance sweep failed', String(deal._id), (err as any)?.message || err));
  }
}
