/**
 * The AI Deal Builder pipeline:
 *   1. Ingest       — documents already in R2
 *   2. Extract      — AI reads docs, fills empty fields, flags conflicts
 *   3. Analyze      — rules engine: amount financed, LTV, DTI, PTI
 *   4. Match        — lender matrix
 *   5. Recommend    — best lenders, rate range, payment
 *   6. Summarize    — plain-English F&I summary
 * Runs in the background; progress is pushed live to the deal workspace.
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskLender } from '../../models/DealDeskSupport.model';
import { ApiError } from '../../utils/ApiError';
import { analyzeDeal } from './analysis';
import { manualMoveBackActive } from './autoAdvanceHolds';
import { packetBlockers, structureFingerprint } from './autoAdvanceDecision';
import { applyPendingSet, fiAdvanceProblems } from './completeness';
import { isCashDeal } from './constants';
import { lenderEligibilityEnabled } from './lenderEligibility';
import { attachStoredEligibilityRules } from './lenderRuleLookup';
import { extractFromDocuments, mergeExtraction, summarizeDeal, aiProvider, heldDealAiDocumentKinds, dealAiHoldNote } from './ai';
import { getSettings, Actor } from './access';
import { transition, postSystemMessage, postSystemMessageOnce } from './queue';
import { isPurchaseContract, multiTradeEnabled, purchaseContractEnabled } from './flags';
import { vehicleLabel } from './serialize';
import { tradeTotals } from './trades';
import { emitToUser } from './realtime';
import { decorateAnalysisWithTrackRecord } from './approvalAccuracy.service';
import { refreshLenderHitRates } from './lenderHitRate';
import { applyUnverifiedLenderRanking } from './unverifiedLenders';
import { applyCuMembershipRanking } from './cuMembership';
import { applyFundingNotes, selectedLenderWithPoi } from './fundingNotes';
import { syncDealLocalityTax } from './localityTax';
import {
  BUILDER_TIMEOUT_MS,
  BuilderRunError,
  builderFatalMessage,
  collectBuilderMissing,
  logBuilderRun,
  previewBuilderRun,
  withTimeout,
} from './builderRun';
import { syncDealStockFromVin } from './stockSyncByVin';

const running = new Set<string>();
/** True while this server process is running the Deal Builder for the deal. */
export const isAnalysisRunning = (dealId: string) => running.has(dealId);

/** Cash and purchase-contract packet gaps stay labeled needed items after the builder finishes. */
export function cashBuilderNeededMessage(problems: Array<{ code?: string; label?: string }>): string {
  if (problems.length === 1 && problems[0]?.code === 'payment_method') {
    return 'Deal Builder finished the cash totals. Pick the payment method (cash, check, cashier\'s check, or card).';
  }
  const labels = problems.map((item) =>
    item.code === 'payment_method' ? 'payment method (cash, check, cashier\'s check, or card)' : item.label || item.code || 'item',
  );
  return labels.length
    ? `Deal Builder finished. Still needed: ${labels.join(', ')}.`
    : 'Deal Builder finished. A few desk items are still needed.';
}

/** Packet gaps on a financed deal stay labeled needed items after the builder prices the deal. */
export function financeBuilderNeededMessage(problems: Array<{ code?: string; label?: string }>): string {
  const labels = problems.map((item) => item.label || item.code || 'item');
  return labels.length
    ? `Deal Builder finished. Still needed: ${labels.join(', ')}.`
    : 'Deal Builder finished. A few desk items are still needed.';
}

/** Chat line when the numbers are in but Structured is still blocked. Names every open item. */
export function structureHoldMessage(problems: Array<{ code?: string; label?: string }>, deal?: { fourSquare?: { purchaseType?: string } | null } | null): string {
  if (isCashDeal(deal) || isPurchaseContract(deal)) return cashBuilderNeededMessage(problems);
  return financeBuilderNeededMessage(problems);
}

/** Lender ids are 24 hex characters. A partner key or other string must not crash the save. */
function asObjectId(id: unknown): Types.ObjectId | undefined {
  if (id == null || id === '') return undefined;
  if (id instanceof Types.ObjectId) return id;
  const text = String(id).trim();
  if (!/^[a-f0-9]{24}$/i.test(text)) return undefined;
  return new Types.ObjectId(text);
}

function sanitizeMatch(match: any) {
  if (!match || typeof match !== 'object') return match;
  const next: any = { ...match, lenderId: asObjectId(match.lenderId) };
  if (!next.lenderId) delete next.lenderId;
  if (Array.isArray(next.appliedRules)) {
    next.appliedRules = next.appliedRules.map((rule: any) => {
      if (!rule || typeof rule !== 'object') return rule;
      const id = asObjectId(rule.id);
      const copy = { ...rule };
      if (id) copy.id = id;
      else delete copy.id;
      return copy;
    });
  }
  if (Array.isArray(next.fmNotes)) {
    next.fmNotes = next.fmNotes.map((note: any) => {
      if (!note || typeof note !== 'object') return note;
      const id = asObjectId(note.id);
      const { author: _author, ...rest } = note;
      if (id) return { ...rest, id };
      delete rest.id;
      return rest;
    });
  }
  return next;
}

function setPath(obj: any, path: string, value: unknown) {
  const keys = path.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    o[keys[i]] = o[keys[i]] ?? {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
}

export async function startAnalysis(dealId: string, actor: Actor, opts?: { automatic?: boolean }) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal || (!opts?.automatic && String(deal.organizationId) !== actor.orgId)) {
    logBuilderRun({ dealId, outcome: 'rejected', missingFields: [], errorCode: 'DEAL_NOT_FOUND', durationMs: 0 });
    throw new ApiError(404, 'Deal not found');
  }
  if (deal.stage === 'processing' || running.has(dealId)) {
    logBuilderRun({ dealId, outcome: 'rejected', missingFields: collectBuilderMissing(deal).map((item) => item.field), errorCode: 'BUILDER_RUNNING', durationMs: 0 });
    throw new ApiError(409, 'The Deal Builder is already running on this deal.');
  }
  if (deal.stage === 'needs_info') {
    logBuilderRun({ dealId, outcome: 'rejected', missingFields: collectBuilderMissing(deal).map((item) => item.field), errorCode: 'NEEDS_INFO', durationMs: 0 });
    throw new ApiError(409, 'This deal is waiting on more info. Move it back to In review before running the Deal Builder.');
  }
  if (!['picked_up', 'structured'].includes(deal.stage)) {
    logBuilderRun({ dealId, outcome: 'rejected', missingFields: collectBuilderMissing(deal).map((item) => item.field), errorCode: 'NOT_PICKED_UP', durationMs: 0 });
    throw new ApiError(409, 'Pick up the deal before running the Deal Builder.');
  }

  const stageActor = opts?.automatic ? { ...actor, id: 'auto', name: 'Auto', orgId: String(deal.organizationId) } : actor;
  let processing;
  try {
    processing = await transition(deal, 'processing', stageActor, {
      action: opts?.automatic ? 'auto_analysis_started' : 'analysis_started',
      systemMessage: opts?.automatic ? 'System: Auto started the Deal Builder.' : `System: ${actor.name} started the Deal Builder.`,
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const fatal = builderFatalMessage(err);
    throw new ApiError(409, fatal.message);
  }

  const startedAt = Date.now();
  running.add(dealId);
  setImmediate(() => {
    withTimeout(
      runPipeline(dealId, actor),
      BUILDER_TIMEOUT_MS,
      'Deal Builder took too long to finish. The deal is back in review. Try running it again.',
    )
      .then((outcome) => {
        logBuilderRun({
          dealId,
          outcome: outcome?.outcome || 'priced',
          missingFields: outcome?.missingFields || [],
          durationMs: Date.now() - startedAt,
        });
      })
      .catch(async (err) => {
        const fatal = builderFatalMessage(err);
        console.error('[deal-desk] pipeline failed', fatal.code, err);
        logBuilderRun({
          dealId,
          outcome: fatal.code === 'BUILDER_TIMEOUT' ? 'timeout' : 'failed',
          missingFields: collectBuilderMissing(deal).map((item) => item.field),
          errorCode: fatal.code,
          durationMs: Date.now() - startedAt,
        });
        const fresh = await DealDeskDeal.findById(dealId);
        if (fresh?.stage === 'processing') {
          await transition(fresh, 'picked_up', null, {
            action: 'analysis_failed',
            meta: { error: fatal.message, errorCode: fatal.code },
            systemMessage: /back in review/i.test(fatal.message) ? fatal.message : `${fatal.message} The deal is back in review.`,
            quietConflict: true,
          });
          const { noteBuilderFailed } = await import('./autoAdvance');
          await noteBuilderFailed(dealId, new Error(fatal.message)).catch(() => {});
        }
      })
      .finally(() => running.delete(dealId));
  });

  return processing;
}

export { previewBuilderRun };

async function runPipeline(dealId: string, actor: Actor): Promise<{ outcome: 'priced' | 'priced_with_gaps' | 'held' | 'no_lender'; missingFields: string[] } | void> {
  const live = await DealDeskDeal.findById(dealId);
  if (!live) return;
  if (typeof (live as any).save === 'function') {
    await syncDealStockFromVin(live).catch((err) => console.error('[deal-desk] stock sync by VIN failed', err));
  }
  const deal = typeof (live as any).toObject === 'function' ? (live as any).toObject() : live;
  if (!deal) return;
  const orgId = String(deal.organizationId);
  let settings;
  try {
    settings = await getSettings(orgId);
  } catch (err) {
    throw new BuilderRunError('BUILDER_SETTINGS', 'Deal Builder could not load store settings. The deal is back in review. Try again in a moment.');
  }
  const working: any = JSON.parse(JSON.stringify(deal));
  let taxChanged = false;
  try {
    taxChanged = syncDealLocalityTax(working, { defaultTaxRate: settings.defaultTaxRate, dealerTaxCity: settings.dealerTaxCity });
  } catch (err) {
    console.error('[deal-desk] locality tax lookup failed — continuing with the entered tax rate', err);
  }
  const progress = (step: string) => {
    if (actor?.id && /^[a-f0-9]{24}$/i.test(actor.id)) emitToUser(actor.id, 'deal:progress', { dealId, step });
  };

  /* 2 — extraction */
  let extraction: any = null;
  let mergeSet: Record<string, unknown> = {};
  let conflicts: string[] = [];
  const heldKinds = settings.aiEnabled && aiProvider() !== 'none'
    ? heldDealAiDocumentKinds(deal.documents as any)
    : [];
  if (settings.aiEnabled && aiProvider() !== 'none' && (deal.documents || []).length) {
    progress('extract');
    try {
      const res = await extractFromDocuments(deal.documents as any);
      if (res?.documentsRead) {
        extraction = res.data;
        const merged = mergeExtraction(working, res.data);
        mergeSet = merged.set;
        conflicts = merged.conflicts;
        for (const [path, value] of Object.entries(merged.set)) setPath(working, path, value);
        await postSystemMessage(
          deal,
          `Read ${res.documentsRead} document${res.documentsRead === 1 ? '' : 's'}. Filled ${merged.filled.length} empty field${merged.filled.length === 1 ? '' : 's'}${conflicts.length ? `, found ${conflicts.length} mismatch${conflicts.length === 1 ? '' : 'es'}` : ''}.`,
          'ai',
        );
      }
    } catch (err) {
      console.error('[deal-desk] extraction failed — continuing with entered data', err);
      await postSystemMessageOnce(deal, 'Could not read the documents automatically. Continuing with the entered data.', 'ai');
    }
    if (heldKinds.length) {
      await postSystemMessageOnce(deal, dealAiHoldNote(heldKinds), 'ai');
    }
  }

  /* 3–5 — rules engine + lender matrix */
  progress('analyze');
  let storedLenders: any[] = [];
  try {
    storedLenders = await DealDeskLender.find({ organizationId: deal.organizationId, active: true }).lean();
  } catch (err) {
    throw new BuilderRunError('BUILDER_DB', 'Deal Builder could not load the lender list. The deal is back in review. Try again in a moment.');
  }
  let lenders = storedLenders;
  try {
    lenders = await attachStoredEligibilityRules(deal.organizationId, storedLenders);
  } catch (err) {
    console.error('[deal-desk] lender rules lookup failed — pricing without saved rules', err);
    lenders = storedLenders;
  }
  let result;
  try {
    await refreshLenderHitRates(deal.organizationId);
    result = analyzeDeal(working, lenders as any, {
      defaultTaxRate: settings.defaultTaxRate,
      defaultDocFee: settings.defaultDocFee,
      maxRateMarkup: settings.maxRateMarkup,
      dealershipState: settings.dealershipState || 'UT',
      staleDays: settings.lenderRuleStaleDays || 90,
    });
  } catch (err) {
    console.error('[deal-desk] analyzeDeal failed', err);
    throw new BuilderRunError('BUILDER_ANALYZE', 'Deal Builder could not price this deal from the numbers on the worksheet. Check the sale price and lender setup, then try again.');
  }
  for (const c of conflicts) result.flags.push({ level: 'warn', code: 'doc_conflict', message: c });
  if (heldKinds.length) {
    result.flags.push({ level: 'info', code: 'ai_documents_held', message: dealAiHoldNote(heldKinds) });
  }
  if (conflicts.length) result.readiness = Math.max(0, result.readiness - conflicts.length * 8);
  const decorated = await decorateAnalysisWithTrackRecord(orgId, result);
  decorated.lenderMatches = applyCuMembershipRanking(applyUnverifiedLenderRanking(decorated.lenderMatches || []));
  const tracked = applyFundingNotes(decorated, {
    ...working,
    documents: working.documents,
    selectedLender: deal.selectedLender,
  });

  /* 6 — summary */
  progress('summarize');
  const summary = await summarizeDeal({
    firstName: working.customer?.firstName,
    vehicle: vehicleLabel(working.vehicle),
    analysis: tracked,
    lenders: tracked.lenderMatches.filter((m) => m.fit !== 'fail' && !m.ratesUnverified).slice(0, 4).map((m) => ({
      name: m.name,
      fit: m.fit,
      rate: m.rate,
      term: m.term,
      payment: m.payment,
      reasons: m.eligibility?.status === 'unknown' ? [...m.reasons, ...m.eligibility.reasons] : m.reasons,
      ratesUnverified: m.ratesUnverified,
    })),
    employmentMonths: working.creditApp?.employmentMonths,
    residenceMonths: working.creditApp?.residenceMonths,
    housingStatus: working.creditApp?.housingStatus,
    tradeIn: multiTradeEnabled() ? tradeTotals(working).count > 0 : !!working.tradeIn?.present,
    downPayment: working.fourSquare?.downPayment,
    desiredPayment: working.fourSquare?.desiredPayment,
    cashDeal: working.fourSquare?.purchaseType === 'cash',
    ...(purchaseContractEnabled() && working.fourSquare?.purchaseType === 'purchase_contract' ? { purchaseContract: true } : {}),
    paymentMethod: working.fourSquare?.downPaymentMethod,
  });
  if (heldKinds.length) {
    summary.text = `${summary.text} ${dealAiHoldNote(heldKinds)}`.trim();
  }

  const fresh = await DealDeskDeal.findById(dealId);
  if (!fresh || fresh.stage !== 'processing') return;

  const { lenderMatches, doesntQualify, ...analysis } = tracked;
  const rulesOn = lenderEligibilityEnabled();
  const storeMatch = (m: (typeof lenderMatches)[number]) => sanitizeMatch(m);
  const best = lenderMatches.find((m) => m.fit !== 'fail');
  const blocked = doesntQualify?.length || 0;
  const heldStage = manualMoveBackActive(fresh) ? String(fresh.autoAdvance?.manualMoveBack?.to || '') : '';
  const returnStage = heldStage === 'picked_up' || heldStage === 'structured' ? heldStage : 'structured';
  if (taxChanged) {
    mergeSet['fourSquare.taxRate'] = working.fourSquare?.taxRate;
    mergeSet['fourSquare.taxRateSource'] = working.fourSquare?.taxRateSource;
    mergeSet['fourSquare.taxLocality'] = working.fourSquare?.taxLocality ?? null;
  }
  const pendingDeal = applyPendingSet(fresh, mergeSet);
  const cashLike = isCashDeal(pendingDeal) || isPurchaseContract(pendingDeal);
  // A missing packet item (gross monthly income, credit app, payment method, …)
  // is a still-needed label, not a builder crash. Save the numbers and stay in review.
  const problems = returnStage === 'structured' ? fiAdvanceProblems(pendingDeal) : [];
  if (problems.length) {
    const heldFor = packetBlockers(pendingDeal);
    const needed = cashLike ? cashBuilderNeededMessage(problems) : financeBuilderNeededMessage(problems);
    const held = await transition(fresh, 'picked_up', null, {
      set: {
        ...mergeSet,
        analysis: { ...analysis, aiSummary: summary.text, aiProvider: summary.provider, extraction: extraction || undefined },
        lenderMatches: cashLike ? [] : lenderMatches.map(storeMatch),
        ...(rulesOn ? { doesntQualify: cashLike ? [] : (doesntQualify || []).map(storeMatch) } : {}),
        'autoAdvance.builderResult': 'held',
        'autoAdvance.builderFingerprint': structureFingerprint(pendingDeal),
        'autoAdvance.status': 'waiting',
        'autoAdvance.waitingOn': heldFor.map((item) => item.label),
        'autoAdvance.blockers': heldFor,
        'autoAdvance.lastEvaluatedAt': new Date(),
      },
      unset: [...(rulesOn ? [] : ['doesntQualify']), 'autoAdvance.builderError'],
      action: 'analysis_completed',
      meta: { readiness: tracked.readiness, heldFor: problems.map((item) => item.code), cashDeal: isCashDeal(pendingDeal) },
      quietConflict: true,
    });
    if (held) {
      await postSystemMessageOnce(held, needed, 'ai');
      const { noteBuilderHeld } = await import('./autoAdvance');
      await noteBuilderHeld(String(held._id)).catch(() => {});
    }
    progress('done');
    return { outcome: 'held', missingFields: (tracked.missing || []).map((item) => item.field) };
  }
  const structured = await transition(fresh, returnStage, null, {
    set: {
      ...mergeSet,
      analysis: { ...analysis, aiSummary: summary.text, aiProvider: summary.provider, extraction: extraction || undefined },
      lenderMatches: lenderMatches.map(storeMatch),
      ...(rulesOn ? { doesntQualify: (doesntQualify || []).map(storeMatch) } : {}),
      ...(fresh.selectedLender
        ? { selectedLender: selectedLenderWithPoi(refreshSelectedLender(fresh.selectedLender, lenderMatches, doesntQualify), { ...working, selectedLender: fresh.selectedLender, analysis: tracked }, tracked) }
        : {}),
    },
    unset: rulesOn ? [] : ['doesntQualify'],
    action: 'analysis_completed',
    meta: { readiness: tracked.readiness, ltv: tracked.ltv, dti: tracked.dti, pti: tracked.pti, provider: summary.provider, heldStage: returnStage !== 'structured' ? returnStage : undefined },
    systemMessage: returnStage === 'structured'
      ? `Deal structured — readiness ${tracked.readiness}/100${best ? `, best fit ${best.name}` : ''}${blocked ? `. ${blocked} ${blocked === 1 ? "lender doesn't qualify" : "lenders don't qualify"}` : ''}.`
      : `System: Deal Builder finished — readiness ${tracked.readiness}/100. The deal stays in ${returnStage === 'picked_up' ? 'In review' : 'Structured'} because staff moved it back.`,
  });
  progress('done');
  if (structured && returnStage === 'structured') {
    const { onDealStructured } = await import('./autoAdvance');
    await onDealStructured(structured).catch((err) => console.error('[deal-desk] auto-advance after structure failed', (err as any)?.message || err));
    const { invalidateTurnCarsCache, maybeComputeTurnCarsAfterBuilder } = await import('./turnCars');
    invalidateTurnCarsCache(dealId);
    await maybeComputeTurnCarsAfterBuilder(structured).catch((err) => console.error('[deal-desk] turn cars after structure failed', (err as any)?.message || err));
  }
  const missingFields = (tracked.missing || []).map((item) => item.field);
  const finance = !isCashDeal(pendingDeal) && !isPurchaseContract(pendingDeal);
  const noLender = finance && !(lenderMatches || []).some((match) => match.fit !== 'fail');
  return {
    outcome: noLender ? 'no_lender' : missingFields.length ? 'priced_with_gaps' : 'priced',
    missingFields,
  };
}

/**
 * Keep the desk's chosen lender in step with new numbers: same lender, fresh
 * rate/payment. If that lender no longer appears, the old snapshot stays and
 * the desk sees it marked as not matching.
 */
export function refreshSelectedLender(selected: any, matches: any[], blocked: any[] = []) {
  if (!selected) return undefined;
  const sel = typeof selected.toObject === 'function' ? selected.toObject() : selected;
  const same = (x: any) => (sel.lenderId && x.lenderId && String(x.lenderId) === String(sel.lenderId)) || (sel.partnerKey && x.partnerKey === sel.partnerKey) || x.name === sel.name;
  const m = matches.find(same) || (blocked || []).find(same);
  if (!m) return sel;
  return { ...sanitizeMatch(m), selectedAt: sel.selectedAt, selectedBy: sel.selectedBy, note: sel.note };
}

/** Recompute numbers only (no AI) — used after edits on a structured deal. */
export async function recomputeNumbers(dealId: string) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal) return null;
  if (typeof (deal as any).save === 'function') {
    await syncDealStockFromVin(deal).catch((err) => console.error('[deal-desk] stock sync by VIN failed', err));
  }
  const settings = await getSettings(String(deal.organizationId));
  const lenders = await attachStoredEligibilityRules(
    deal.organizationId,
    await DealDeskLender.find({ organizationId: deal.organizationId, active: true }).lean(),
  );
  syncDealLocalityTax(deal, { defaultTaxRate: settings.defaultTaxRate, dealerTaxCity: settings.dealerTaxCity });
  const plain = deal.toObject();
  await refreshLenderHitRates(deal.organizationId);
  const ranked = await decorateAnalysisWithTrackRecord(
    String(deal.organizationId),
    analyzeDeal(plain, lenders as any, {
      defaultTaxRate: settings.defaultTaxRate,
      defaultDocFee: settings.defaultDocFee,
      maxRateMarkup: settings.maxRateMarkup,
      dealershipState: settings.dealershipState || 'UT',
      staleDays: settings.lenderRuleStaleDays || 90,
    }),
  );
  ranked.lenderMatches = applyCuMembershipRanking(applyUnverifiedLenderRanking(ranked.lenderMatches || []));
  const result = applyFundingNotes(ranked, plain);
  const { lenderMatches, doesntQualify, ...analysis } = result;
  const rulesOn = lenderEligibilityEnabled();
  deal.set('analysis', { ...analysis, aiSummary: deal.analysis?.aiSummary, aiProvider: deal.analysis?.aiProvider, extraction: deal.analysis?.extraction });
  deal.set('lenderMatches', lenderMatches);
  deal.set('doesntQualify', rulesOn ? doesntQualify || [] : undefined);
  if (deal.selectedLender) deal.set('selectedLender', selectedLenderWithPoi(refreshSelectedLender(deal.selectedLender, lenderMatches, doesntQualify), { ...plain, analysis }, analysis));
  await deal.save();
  try {
    const { invalidateTurnCarsCache, maybeComputeTurnCarsAfterBuilder } = await import('./turnCars');
    invalidateTurnCarsCache(dealId);
    await maybeComputeTurnCarsAfterBuilder(deal);
  } catch (err) {
    console.error('[deal-desk] turn cars after recompute failed', err);
  }
  return deal;
}

/** Refresh stored funding notes after a document or lender change, without a full rebuild. */
export async function refreshStoredFundingNotes(dealId: string) {
  const deal = await DealDeskDeal.findById(dealId);
  if (!deal?.analysis?.computedAt) return deal;
  const plain = deal.toObject();
  const noted = applyFundingNotes(
    {
      ...(plain.analysis || {}),
      flags: plain.analysis?.flags || [],
      lenderMatches: plain.lenderMatches || [],
      doesntQualify: plain.doesntQualify,
      amountFinanced: plain.analysis?.amountFinanced,
    },
    plain,
  );
  const { lenderMatches, doesntQualify, ...analysis } = noted as any;
  deal.set('analysis', { ...plain.analysis, flags: analysis.flags, lenderPoiNote: analysis.lenderPoiNote || undefined });
  deal.set('lenderMatches', lenderMatches);
  if (plain.doesntQualify) deal.set('doesntQualify', doesntQualify);
  if (deal.selectedLender) deal.set('selectedLender', selectedLenderWithPoi(plain.selectedLender, { ...plain, analysis }, analysis));
  else if (plain.analysis?.lenderPoiNote) deal.set('analysis.lenderPoiNote', undefined);
  await deal.save();
  return deal;
}
