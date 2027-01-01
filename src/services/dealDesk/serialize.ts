/**
 * Shapes deals for the API and sockets. The encrypted SSN and storage keys
 * never leave the server.
 */
import { STAGE_LABELS } from './constants';
import { creditAppReceived, isDealIncomplete, missingItems, submitMissing } from './completeness';
import { dealersCloudDetailRef, toDcHandoffDTO } from '../dealDeskDcHandoff.service';
import { autoAdvanceStatus, currentHold, historyOf, signingOf } from './autoAdvanceDecision';
import { hasOpenPriceRequest, holdPayload, storedHold } from './autoAdvanceHolds';
import { alternativesEnabled, approvalTrackingEnabled, autoAdvanceEnabled, autoAdvanceMinReadiness, dcHandoffEnabled, isPurchaseContract, multiTradeEnabled, purchaseContractEnabled, turnCarsCustomerLinkEnabled, turnCarsEnabled, vehicleSoldGuardEnabled } from './flags';
import { soldVehicleDto, unresolvedVehicleSold } from './vehicleSoldFlag';
import { maskSsn } from './pii';
import { tradeCredit, tradeTotals, type DealTrade } from './trades';
import { duplicateStockWarningEnabled } from './duplicateStock';
import { signedConfirmationDTO } from './signedConfirmation';
import type { DuplicateStockHit } from './duplicateStock';
import { cashDealWarnings, cashTradeConfirmWarning } from './cashDealChecks';
import { dcContractedAlertEnabled, dcMismatchWarnEnabled } from './flags';
import { applyUnverifiedLenderRanking } from './unverifiedLenders';
import { applyCuMembershipRanking, applyStoredCuMembership } from './cuMembership';
import { publicFmClock } from './fmResponseClock';

const idOf = (v: any) => (v ? String(v) : undefined);

/** Stored F&I summaries keep the pre-rank best fit. Rewrite that sentence from the re-ranked list. */
export function summaryWithRankedBestFit(summary: unknown, matches: Array<{ fit?: string; name?: string; rate?: number; term?: number; payment?: number; ratesUnverified?: boolean }>): string | null {
  const text = typeof summary === 'string' ? summary : '';
  if (!text) return text || null;
  const best = (matches || []).filter((match) => match.fit !== 'fail' && match.ratesUnverified !== true).slice(0, 2);
  if (!best.length || !/Best fit:/i.test(text)) return text;
  const money = (value?: number) => (value != null ? `$${Math.round(value).toLocaleString()}` : '—');
  const sentence = `Best fit: ${best.map((lender) => `${lender.name} at ~${lender.rate}% for ${lender.term} mo (${money(lender.payment)}/mo)`).join('; ')}.`;
  return text.replace(/Best fit:\s*[\s\S]*?(?=(?:\sNeeds attention:)|$)/i, sentence);
}

export function personDTO(p: any) {
  if (!p || (!p.id && !p.name)) return null;
  return { id: idOf(p.id), name: p.name || '' };
}

export function vehicleLabel(v: any): string {
  if (!v) return '';
  const parts = [v.year, v.make, v.model, v.trim].filter(Boolean);
  return parts.length ? parts.join(' ') : v.vin || v.stockNumber || '';
}

export function customerName(c: any): string {
  return [c?.firstName, c?.lastName].filter(Boolean).join(' ').trim() || 'Unnamed customer';
}

/** Drop the internal stock key so deal payloads stay the same shape. */
function publicVehicle(vehicle: any) {
  if (!vehicle || typeof vehicle !== 'object' || !('stockKey' in vehicle)) return vehicle || {};
  const { stockKey: _hidden, ...rest } = vehicle;
  return rest;
}

/** Compact shape for queue lists, boards and socket broadcasts. */
/**
 * The label to show for a deal's stage. A closed deal that was marked Sold or
 * Closed as declined shows that instead of the raw stage name.
 *   stageLabelOf('cancelled', 'declined') → 'Declined'
 *   stageLabelOf('funded', 'sold')        → 'Sold'
 *   stageLabelOf('funded')                → 'Funded'
 *   stageLabelOf('cancelled', 'sold')     → 'Cancelled'
 *   stageLabelOf('in_fi', 'declined')     → 'In F&I'
 */
export function stageLabelOf(stage: string, closedAs?: string | null): string {
  // The marker only counts on the matching closed stage: a declined deal is cancelled,
  // a sold deal is signed/funded. Anywhere else the real stage wins.
  if (closedAs === 'declined' && stage === 'cancelled') return 'Declined';
  if (closedAs === 'sold' && (stage === 'funded' || stage === 'signed')) return 'Sold';
  return STAGE_LABELS[stage as keyof typeof STAGE_LABELS] || stage || '';
}

function smsConsentBadge(d: any) {
  const stored = d?.smsConsent || {};
  const status = stored.status || 'unknown';
  return {
    status,
    at: stored.at || null,
    source: stored.source || null,
  };
}

function finiteOrNull(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : null;
}

/** One trade, shaped for the queue, the workspace, and deal:upsert. */
export function tradeDTO(t: DealTrade, index: number) {
  return {
    id: t._id ? String(t._id) : null,
    index,
    label: vehicleLabel(t),
    vin: t.vin || null,
    year: t.year ?? null,
    make: t.make || null,
    model: t.model || null,
    trim: t.trim || null,
    color: t.color || null,
    mileage: t.mileage ?? null,
    acv: t.acv ?? null,
    allowance: t.allowance ?? null,
    /** Number added into the trade total: allowance when set, otherwise ACV. */
    value: tradeCredit(t),
    desiredValue: t.desiredValue ?? null,
    payoff: t.payoff ?? null,
    payoffPerDiem: t.payoffPerDiem ?? null,
    payoffGoodThrough: t.payoffGoodThrough || null,
    lienholder: t.lienholder || null,
  };
}

/**
 * Extra summary fields. Empty object while the flags are off, so the keys
 * are absent and existing clients see the same payload they do today.
 */
function flagFields(d: any): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  if (multiTradeEnabled()) {
    const totals = tradeTotals(d);
    extra.trades = totals.trades.map(tradeDTO);
    extra.tradeCount = totals.count;
    extra.tradeValue = totals.allowance;
    extra.tradePayoff = totals.payoff;
    extra.netTradeEquity = totals.net;
  }
  if (isPurchaseContract(d)) {
    const fs = d.fourSquare || {};
    extra.contract = {
      rate: finiteOrNull(fs.rate),
      term: finiteOrNull(fs.term),
      monthlyPayment: finiteOrNull(fs.monthlyPayment),
      downPayment: finiteOrNull(fs.downPayment),
      amountFinanced: finiteOrNull(d.analysis?.amountFinanced),
    };
  }
  if (approvalTrackingEnabled()) extra.outcomePending = d.outcomePending === true;
  if (vehicleSoldGuardEnabled()) extra.vehicleSold = unresolvedVehicleSold(d) ? soldVehicleDto(d.vehicleSold) : d.vehicleSold?.resolvedAt ? soldVehicleDto(d.vehicleSold) : null;
  if (turnCarsEnabled() && d.turnCar) {
    extra.turnCar = {
      originalVehicle: d.turnCar.originalVehicle || null,
      chosenVehicleId: d.turnCar.chosenVehicleId || null,
      optionsCount: d.turnCar.optionsCount ?? 0,
      chosenAt: d.turnCar.chosenAt || null,
      chosenBy: personDTO(d.turnCar.chosenBy),
      source: d.turnCar.source || null,
      sold: d.turnCar.sold ?? null,
    };
  }
  if (turnCarsEnabled() && d.customerPick?.vehicleId) extra.customerPick = { vehicleId: d.customerPick.vehicleId, at: d.customerPick.at || null };
  if (turnCarsCustomerLinkEnabled() && d.turnCarsLink?.createdAt) {
    extra.turnCarsLink = {
      active: !d.turnCarsLink.revokedAt && d.turnCarsLink.expiresAt && new Date(d.turnCarsLink.expiresAt).getTime() > Date.now(),
      expiresAt: d.turnCarsLink.expiresAt || null,
      revokedAt: d.turnCarsLink.revokedAt || null,
      showRates: !!d.turnCarsLink.showRates,
      showCreditDetails: !!d.turnCarsLink.showCreditDetails,
      views: d.turnCarsLink.views || 0,
      firstViewedAt: d.turnCarsLink.firstViewedAt || null,
      lastViewedAt: d.turnCarsLink.lastViewedAt || null,
      shareMethod: d.turnCarsLink.shareMethod || null,
      sharedAt: d.turnCarsLink.sharedAt || null,
      version: d.turnCarsLink.version || 1,
      updatedAt: d.turnCarsLink.updatedAt || d.turnCarsLink.createdAt || null,
    };
  }
  return extra;
}

function exposedTradeIn(tradeIn: any) {
  const src = tradeIn || {};
  if (multiTradeEnabled() || src.acv === undefined) return src;
  const { acv: _acv, ...rest } = src;
  return rest;
}

function exposedFourSquare(fourSquare: any) {
  const src = fourSquare || {};
  if (purchaseContractEnabled() || (src.rate === undefined && src.term === undefined && src.monthlyPayment === undefined)) return src;
  const { rate: _rate, term: _term, monthlyPayment: _monthlyPayment, ...rest } = src;
  return rest;
}

export function toDealSummary(d: any, options?: { hasDuplicateStock?: boolean }) {
  const membershipLists = applyStoredCuMembership(d);
  const rankedMatches = applyCuMembershipRanking(applyUnverifiedLenderRanking<any>(membershipLists.lenderMatches || []));
  const best = rankedMatches.find((m: any) => m.fit !== 'fail');
  const cash = d.fourSquare?.purchaseType === 'cash';
  const flags = d.analysis?.flags || [];
  return {
    id: String(d._id),
    dealNumber: d.dealNumber,
    source: d.source,
    /** True when a credit app is on file (uploaded credit_app doc, or income plus authorization). Drives the "Credit app received" badge. DealersCloud source alone is not enough. */
    creditAppReceived: creditAppReceived(d),
    /** Gaps still open on this deal. Each entry leaves the list once that item is saved. */
    missingItems: missingItems(d),
    /** True when the intake gate still has submit blockers. Computed, never stored. */
    incomplete: isDealIncomplete(d),
    /** Submit-gate gaps with machine codes and human labels. Same list as `missing`. */
    missing: submitMissing(d).map((item) => ({ code: item.code, label: item.label })),
    submitOverride: d.submitOverride?.reason
      ? {
          reason: d.submitOverride.reason,
          at: d.submitOverride.at || null,
          by: personDTO(d.submitOverride.by),
          missing: d.submitOverride.missing || [],
        }
      : null,
    stage: d.stage,
    stageLabel: stageLabelOf(d.stage, d.closedAs),
    fmClock: publicFmClock(d),
    ...(d.stage === 'follow_up'
      ? {
          followUpFromStatus: d.followUpFromStatus || null,
          followUpFromStatusLabel: d.followUpFromStatus ? stageLabelOf(d.followUpFromStatus) : null,
          followUpAt: d.followUpAt || null,
          followUpBy: personDTO(d.followUpBy),
        }
      : {}),
    closedAs: d.closedAs || null,
    dead: d.dead?.at ? { at: d.dead.at, reason: d.dead.reason, fromStage: d.dead.fromStage, by: personDTO(d.dead.by) } : null,
    duplicateOf: d.duplicateOf?.at
      ? {
          at: d.duplicateOf.at,
          reason: d.duplicateOf.reason || null,
          keepDealId: idOf(d.duplicateOf.keepDealId),
          keepDealNumber: d.duplicateOf.keepDealNumber,
          fromStage: d.duplicateOf.fromStage,
          by: personDTO(d.duplicateOf.by),
          mergedThread: !!d.duplicateOf.mergedThread,
        }
      : null,
    closedDuplicates: Array.isArray(d.closedDuplicates)
      ? d.closedDuplicates.map((row: any) => ({
          dealId: idOf(row.dealId),
          dealNumber: row.dealNumber,
          at: row.at,
          by: personDTO(row.by),
          reason: row.reason || null,
        }))
      : [],
    stageEnteredAt: d.stageEnteredAt,
    customerName: customerName(d.customer),
    vehicleLabel: vehicleLabel(d.vehicle),
    stockNumber: d.vehicle?.stockNumber || null,
    vin: d.vehicle?.vin || null,
    purchaseType: d.fourSquare?.purchaseType || 'finance',
    outOfState: !!d.worksheet?.outOfState,
    salesperson: personDTO(d.salesperson),
    createdBy: personDTO(d.createdBy),
    reviewer: personDTO(d.reviewer),
    financeManager: personDTO(d.financeManager),
    offer: d.offer?.fmId
      ? { fmId: idOf(d.offer.fmId), fmName: d.offer.fmName, offeredAt: d.offer.offeredAt, expiresAt: d.offer.expiresAt, round: d.offer.round }
      : null,
    rotations: (d.offerAttempts || []).filter((a: any) => a.outcome !== 'accepted').length,
    escalated: !!d.escalatedAt,
    // cash deals have no loan: amountFinanced is the balance due, and no ratios, payment or lender
    amountFinanced: d.analysis?.amountFinanced,
    ltv: cash ? undefined : d.analysis?.ltv,
    dti: cash ? undefined : d.analysis?.dti,
    pti: cash ? undefined : d.analysis?.pti,
    readiness: d.analysis?.readiness,
    estPayment: cash ? undefined : d.analysis?.estPayment,
    bestLender: best && !cash ? { name: best.name, fit: best.fit, rate: best.rate, ...(best.eligibility ? { eligibility: best.eligibility } : {}) } : null,
    selectedLender: d.selectedLender ? { name: d.selectedLender.name, rate: d.selectedLender.rate, term: d.selectedLender.term, payment: d.selectedLender.payment } : null,
    blockingFlags: flags.filter((f: any) => f.level === 'block').length,
    warningFlags: flags.filter((f: any) => f.level === 'warn').length,
    docCount: (d.documents || []).length,
    submittedAt: d.timestamps?.submittedAt,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    lastActivityAt: d.lastActivityAt,
    smsConsent: smsConsentBadge(d),
    ...autoAdvanceFields(d),
    ...autoAdvanceHoldFields(d),
    ...alternativesFields(d),
    ...flagFields(d),
    ...(duplicateStockWarningEnabled() && options && 'hasDuplicateStock' in options
      ? { hasDuplicateStock: !!options.hasDuplicateStock }
      : {}),
    ...cashDealWarningFields(d),
    ...dcContractedAlertFields(d),
    ...dcMismatchWarningFields(d),
  };
}

/** Amber DealersCloud contracted alert, attached by attachDcContractedAlerts. Null when nothing matches or the flag is off. */
function dcContractedAlertFields(d: any): Record<string, unknown> {
  if (!dcContractedAlertEnabled()) return {};
  if (!d || !('dcContractedAlert' in d)) return {};
  return { dcContractedAlert: d.dcContractedAlert ?? null };
}

/** Amber DealersCloud mismatch warning, attached by attachDcMismatchWarnings. */
function dcMismatchWarningFields(d: any): Record<string, unknown> {
  if (!dcMismatchWarnEnabled()) return {};
  if (!d || !('dcMismatchWarning' in d)) return {};
  return { dcMismatchWarning: d.dcMismatchWarning ?? null };
}

function cashDealWarningFields(d: any): Record<string, unknown> {
  const attached = Array.isArray(d?.cashDealWarnings) ? d.cashDealWarnings : null;
  const warnings = attached || cashDealWarnings(d, d?.dcClosedDeal || null);
  const trade = cashTradeConfirmWarning(d);
  if (!warnings.length && !trade) return {};
  return { warnings };
}

function autoAdvanceFields(d: any): Record<string, unknown> {
  if (!autoAdvanceEnabled()) return {};
  const view = autoAdvanceStatus(d, { minReadiness: autoAdvanceMinReadiness() });
  return {
    autoAdvance: {
      enabled: view.enabled,
      paused: view.paused,
      status: view.status,
      label: view.label,
      waitingOn: view.waitingOn,
    },
  };
}

function visibleStoredHold(d: any) {
  const stored = storedHold(d);
  if (!stored) return null;
  const reasons = stored.reasons.filter((row) => {
    if (String(d?.stage || '') === 'picked_up' && row.code === 'missing_documents') return false;
    // Drop a stale stored price-request hold when no real open request remains.
    if (row.code === 'price_request_open' && !hasOpenPriceRequest(d)) return false;
    return true;
  });
  return holdPayload(reasons);
}

function visibleHold(d: any) {
  const live = autoAdvanceEnabled() ? currentHold(d) : visibleStoredHold(d);
  return live || visibleStoredHold(d);
}

function autoAdvanceHoldFields(d: any): Record<string, unknown> {
  const hold = visibleHold(d);
  const extra: Record<string, unknown> = { autoAdvanceHold: hold };
  if (d?.dcDealNumber != null) extra.dcDealNumber = d.dcDealNumber;
  else if (d?.externalRefs?.dealersCloud?.dealId && /^\d+$/.test(String(d.externalRefs.dealersCloud.dealId))) {
    extra.dcDealNumber = Number(d.externalRefs.dealersCloud.dealId);
  } else extra.dcDealNumber = d?.dcDealNumber ?? null;
  return extra;
}

function alternativesFields(d: any): Record<string, unknown> {
  if (!alternativesEnabled()) return {};
  const stored = d?.alternatives || {};
  return {
    alternatives: {
      generatedAt: stored.generatedAt || null,
      reasons: stored.reasons || [],
      inputs: stored.inputs || null,
      options: (stored.options || []).map((option: any) => ({
        rank: option.rank,
        kind: option.kind,
        generatedAt: option.generatedAt || stored.generatedAt || null,
        inputs: option.inputs || stored.inputs || null,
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
        vehicle: option.vehicle && (option.vehicle.stockNumber || option.vehicle.year || option.vehicle.make || option.vehicle.model)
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
    },
  };
}

/** Full deal for the workspace page. */
export function toDealDetail(d: any, options?: { duplicateStock?: DuplicateStockHit[]; approval?: { currentPrediction?: unknown; outcome?: unknown } | null }) {
  const attachedWarnings = d?.cashDealWarnings;
  const attachedClosedDeal = d?.dcClosedDeal;
  const hasDcAlert = !!d && 'dcContractedAlert' in d;
  const attachedDcAlert = d?.dcContractedAlert ?? null;
  const hasDcMismatch = !!d && 'dcMismatchWarning' in d;
  const attachedDcMismatch = d?.dcMismatchWarning ?? null;
  const plain = typeof d.toObject === 'function' ? d.toObject() : d;
  if (attachedWarnings) plain.cashDealWarnings = attachedWarnings;
  if (attachedClosedDeal) plain.dcClosedDeal = attachedClosedDeal;
  if (hasDcAlert) plain.dcContractedAlert = attachedDcAlert;
  if (hasDcMismatch) plain.dcMismatchWarning = attachedDcMismatch;
  const { ssnEncrypted: _drop, ...creditApp } = plain.creditApp || {};
  const showDuplicates = duplicateStockWarningEnabled() && !!options && Array.isArray(options.duplicateStock);
  return {
    ...toDealSummary(plain, showDuplicates ? { hasDuplicateStock: options!.duplicateStock!.length > 0 } : undefined),
    ...(autoAdvanceEnabled()
      ? {
          autoAdvance: {
            ...autoAdvanceFields(plain).autoAdvance as object,
            blockers: autoAdvanceStatus(plain, { minReadiness: autoAdvanceMinReadiness() }).blockers,
            history: historyOf(plain),
            signingText: signingOf(plain),
            hold: visibleHold(plain),
            manualMoveBack: plain.autoAdvance?.manualMoveBack || null,
          },
        }
      : {}),
    worksheet: plain.worksheet || {},
    customer: {
      ...(plain.customer || {}),
      ...(plain.customer?.leadId ? { leadId: String(plain.customer.leadId) } : {}),
    },
    coBuyer: plain.coBuyer || {},
    vehicle: publicVehicle(plain.vehicle),
    tradeIn: exposedTradeIn(plain.tradeIn),
    fourSquare: exposedFourSquare(plain.fourSquare),
    creditApp: { ...creditApp, ssnMasked: maskSsn(creditApp.ssnLast4), hasFullSsn: !!_drop },
    membership: plain.membership || undefined,
    documents: (plain.documents || []).map((doc: any) => ({
      id: String(doc._id),
      kind: doc.kind,
      name: doc.name,
      mime: doc.mime,
      size: doc.size,
      uploadedAt: doc.uploadedAt,
      uploadedBy: personDTO(doc.uploadedBy),
      hasExtraction: !!doc.extracted,
    })),
    analysis: plain.analysis
      ? {
          ...plain.analysis,
          extraction: undefined,
          hasExtraction: !!plain.analysis.extraction,
          aiSummary: summaryWithRankedBestFit(plain.analysis.aiSummary, applyCuMembershipRanking(applyUnverifiedLenderRanking(applyStoredCuMembership(plain).lenderMatches || []))),
        }
      : null,
    lenderMatches: applyCuMembershipRanking(applyUnverifiedLenderRanking(applyStoredCuMembership(plain).lenderMatches || [])).map((m: any) => ({ ...m, lenderId: idOf(m.lenderId) })),
    doesntQualify: (() => {
      const blocked = applyStoredCuMembership(plain).doesntQualify;
      return Array.isArray(blocked) ? blocked.map((m: any) => ({ ...m, lenderId: idOf(m.lenderId) })) : undefined;
    })(),
    selectedLender: plain.selectedLender
      ? {
          ...plain.selectedLender,
          lenderId: idOf(plain.selectedLender.lenderId),
          selectedBy: personDTO(plain.selectedLender.selectedBy),
          // still on the current match list with the same rate?
          current: (plain.lenderMatches || []).some(
            (m: any) => (idOf(m.lenderId) === idOf(plain.selectedLender.lenderId) || m.name === plain.selectedLender.name) && m.fit !== 'fail' && m.rate === plain.selectedLender.rate,
          ),
        }
      : null,
    stageHistory: (plain.stageHistory || []).map((h: any) => ({
      stage: h.stage,
      label: STAGE_LABELS[h.stage as keyof typeof STAGE_LABELS] || h.stage,
      enteredAt: h.enteredAt,
      exitedAt: h.exitedAt,
      durationMs: h.durationMs,
      actorName: h.actorName,
    })),
    offerAttempts: (plain.offerAttempts || []).map((a: any) => ({ ...a, fmId: idOf(a.fmId) })),
    timestamps: plain.timestamps || {},
    needsInfoNote: plain.needsInfoNote,
    needsInfoItems: plain.needsInfoItems || [],
    priceRequest: plain.priceRequest || null,
    dcDealNumber: plain.dcDealNumber ?? (plain.externalRefs?.dealersCloud?.dealId && /^\d+$/.test(String(plain.externalRefs.dealersCloud.dealId)) ? Number(plain.externalRefs.dealersCloud.dealId) : null),
    signedConfirmation: signedConfirmationDTO(plain.signedConfirmation),
    autoAdvanceHold: visibleHold(plain),
    cancelReason: plain.cancelReason,
    declineReason: plain.declineReason || undefined,
    depositRequested: !!plain.depositRequested,
    ...(showDuplicates ? { duplicateStock: options!.duplicateStock } : {}),
    ...(approvalTrackingEnabled()
      ? { currentPrediction: options?.approval?.currentPrediction ?? null, outcome: options?.approval?.outcome ?? null }
      : {}),
    deposit: plain.deposit
      ? {
          amount: plain.deposit.amount ?? undefined,
          method: plain.deposit.method || undefined,
          note: plain.deposit.note || undefined,
          receivedAt: plain.deposit.receivedAt || null,
          receivedBy: personDTO(plain.deposit.receivedBy),
        }
      : null,
    ...dcHandoffDetail(plain),
  };
}

/** Present only while DEAL_DESK_DC_HANDOFF is on. The snapshot was frozen without SSN, DOB, or income. */
function dcHandoffDetail(d: any): Record<string, unknown> {
  if (!dcHandoffEnabled()) return {};
  return {
    dcHandoff: toDcHandoffDTO(d.dcHandoff),
    externalRefs: { dealersCloud: dealersCloudDetailRef(d.externalRefs) },
  };
}

export function toMessageDTO(m: any) {
  return {
    id: String(m._id),
    dealId: String(m.dealId),
    kind: m.kind,
    authorId: idOf(m.authorId),
    authorName: m.authorName,
    body: m.body,
    createdAt: m.createdAt,
    mergedFromDealNumber: m.mergedFromDealNumber || null,
  };
}
