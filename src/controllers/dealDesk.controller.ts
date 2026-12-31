/**
 * Deal Desk API — /api/crm/deal-desk
 * AI Deal Builder · Supra New Deal channel · Deal Queue · F&I rotation
 */
import { Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { z } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiResponse } from '../utils/ApiResponse';
import { ApiError } from '../utils/ApiError';
import CrmUser from '../models/CrmUser.model';
import Organization from '../models/Organization.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import {
  DealDeskEvent,
  DealDeskLender,
  DealDeskLenderNote,
  DealDeskLenderRule,
  DealDeskMessage,
  DealDeskSettings,
  nextDealNumber,
} from '../models/DealDeskSupport.model';
import {
  CLOSED_STAGES,
  CONSENT_TEXT,
  DEAL_SOURCES,
  DEAL_STAGES,
  DOCUMENT_KINDS,
  OPEN_STAGES,
  ACTIVE_STAGES,
  REQUIRED_DOCUMENTS,
  REQUIRED_DOCUMENTS_CASH,
  BACK_STEP,
  STAGE_LABELS,
  isCashDeal,
  DealStage,
} from '../services/dealDesk/constants';
import { lookupSmsConsentBadge, SMS_CONSENT_TEXT, SMS_CONSENT_TEXT_VERSION } from '../services/smsConsent';
import { ensureDealLinkedToCrmLeadSafe } from '../services/dealDesk/crmLeadLink';
import { canMarkSignedFromStage, canMoveDealBack, manualMoveBackRecord, parseDcDealNumber, previousStageOf, resolveMoveBackTarget } from '../services/dealDesk/stageMoves';
import { FOLLOW_UP_STAGE, canLeaveFollowUpTo, effectiveDealStage, followUpExitTargets, isFollowUpStage } from '../services/dealDesk/followUp';
import {
  assertAdmin,
  assertCanView,
  assertManager,
  assertReviewer,
  contextFromRequest,
  invalidateSettings,
  leadIdsVisibleToSalesperson,
  salespersonDraftListOr,
  slaFor,
} from '../services/dealDesk/access';
import { transition, postSystemMessage, logEvent } from '../services/dealDesk/queue';
import { canBeFinanceManager, financeManagerIfEmpty } from '../services/dealDesk/signedFm';
import {
  SIGNED_CONFIRM_FM_MESSAGE,
  assertSignedConfirmed,
  buildSignedConfirmation,
  signedConfirmationMeta,
  signedConfirmationSentence,
  type SignedConfirmationRecord,
} from '../services/dealDesk/signedConfirmation';
import { attachCashDealWarnings, loadCashDealWarnings } from '../services/dealDesk/cashDealChecksLookup';
import { attachDcContractedAlert } from '../services/dealDesk/dcContractedAlert';
import { attachDcMismatchWarning, debugDcMatch, releaseHeldCar } from '../services/dealDesk/dcMismatchWarning';
import { userCanToggleGrok } from '../services/supraspaceAgentSettings.service';
import {
  assertFmMayTakeDeal,
  evaluateDealClock,
  fmClockScoreboard,
  noteFmAction,
  publicFmClock,
  restoreFmClockMoves,
  startFmClock,
} from '../services/dealDesk/fmResponseClock';
import { noteCustomerStatusChange } from '../services/dealDesk/customerStatusNotify';
import {
  acceptOffer,
  declineOffer,
  emitPresence,
  listPresence,
  offerNext,
  onLeaveFi,
  releaseDeal,
  setAvailability,
  assignDeal,
  claimDeal,
  announceReadyForFi,
  reattachFm,
} from '../services/dealDesk/assignment';
import { rolesFor } from '../services/dealDesk/access';
import {
  assertCanCloseDuplicate,
  bulkCloseDuplicates,
  canCloseDuplicate,
  closeDealAsDuplicate,
  findLikelyDuplicates,
  lookupDealsForKeep,
  reopenDuplicateDeal,
} from '../services/dealDesk/duplicateDeals';
import { buildSummaryPdf } from '../services/dealDesk/summaryPdf';
import { PARTNER_LENDERS } from '../services/dealDesk/partnerLenders';
import { startDealForLead } from '../services/dealDesk/fromLead';
import { ownerForLeadDeal, resolveDealSalesperson } from '../services/dealDesk/ownerFallback';
import Lead from '../models/lead.model';
import { orgIdVariants } from '../utils/crmStaff';
import { takeDealSalesperson } from '../services/dealDesk/takeSalesperson';
import { syncDealLocalityTax } from '../services/dealDesk/localityTax';
import { submitProblems } from '../services/dealDesk/submit';
import { submitMissing } from '../services/dealDesk/completeness';
import { nudgeOwnerMissingInfo } from '../services/dealDesk/completenessNudge';
import { rankLenders } from '../services/dealDesk/lenderEngine';
import { refreshLenderHitRates } from '../services/dealDesk/lenderHitRate';
import { applyUnverifiedLenderRanking } from '../services/dealDesk/unverifiedLenders';
import { applyCuMembership, applyCuMembershipRanking, applyStoredCuMembership, cuMembershipEnabled, membershipUseAnywayAllowed, readMembershipFacts } from '../services/dealDesk/cuMembership';
import { applyLenderEligibility, lenderEligibilityEnabled, mirrorFirstTimeBuyer, readDealFacts } from '../services/dealDesk/lenderEligibility';
import { attachStoredEligibilityRules } from '../services/dealDesk/lenderRuleLookup';
import { startAnalysis, recomputeNumbers, refreshStoredFundingNotes, previewBuilderRun } from '../services/dealDesk/pipeline';
import { getQueueMetrics, MetricsRange } from '../services/dealDesk/metrics';
import { toDealDetail, toDealSummary, toMessageDTO } from '../services/dealDesk/serialize';
import { duplicateStockWarningEnabled, normalizeStockNumber, updateChangesStock } from '../services/dealDesk/duplicateStock';
import type { DuplicateStockHit } from '../services/dealDesk/duplicateStock';
import { findOpenDuplicateStock, summarizeDeals } from '../services/dealDesk/duplicateStockQuery';
import { emitDealChanged, emitDealMessage, emitToStaff, emitToUser } from '../services/dealDesk/realtime';
import { decryptPii, encryptPii, ensurePiiKeysReady, normalizeSsn, piiEncryptionAvailable, piiNeedsReencrypt, reencryptPii } from '../services/dealDesk/pii';
import { deleteDealFile, getDealFileStream, putDealFile } from '../services/dealDesk/storage';
import { hasBlockingFlags } from '../services/dealDesk/analysis';
import { aiProvider } from '../services/dealDesk/ai';
import { DealDeskFmPresence } from '../models/DealDeskSupport.model';
import { dealBuilderRankingV2Enabled, multiTradeEnabled, purchaseContractEnabled } from '../services/dealDesk/flags';
import { applyDealBuilderRanking, markOverMaxLtv, resolvedMaxLtv, structuralDealWarnings } from '../services/dealDesk/rankingV2';
import { resolveLtvBasis } from '../services/dealDesk/calc';
import { syncDealStockFromVin } from '../services/dealDesk/stockSyncByVin';
import { loadDealApprovalView, orderMatchesByTrackRecord, trackDealDead, trackDealRestored } from '../services/dealDesk/approvalAccuracy.service';
import { applyMultiTradeWrite, MAX_TRADES } from '../services/dealDesk/trades';

/* ───────────────────────── validation ───────────────────────── */

const num = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : Number(String(v).replace(/[$,\s]/g, ''))),
  z.number().finite().min(-10_000_000).max(10_000_000).optional(),
);
const str = (max = 200) => z.preprocess((v) => (v === null || v === undefined ? undefined : String(v).trim()), z.string().max(max).optional());
const bool = z.preprocess((v) => (v === '' || v === null || v === undefined ? undefined : v === true || v === 'true'), z.boolean().optional());

function dealInputSchema() {
  const purchase = purchaseContractEnabled();
  const multi = multiTradeEnabled();
  return z.object({
  customer: z
    .object({
      firstName: str(80),
      lastName: str(80),
      email: str(160),
      phone: str(40),
      dob: str(30),
      leadId: str(40),
      address: z.object({ street: str(160), city: str(80), state: str(40), zip: str(20) }).partial().optional(),
    })
    .partial()
    .optional(),
  worksheet: z
    .object({
      dealDate: str(30),
      salesRepName: str(120),
      leadSource: str(80),
      sourceProvider: str(80),
      appointmentSet: bool,
      walkaroundVideoSent: bool,
      deliveryToday: bool,
      outOfState: bool,
    })
    .partial()
    .optional(),
  coBuyer: z
    .object({
      present: bool,
      firstName: str(80),
      lastName: str(80),
      phone: str(40),
      email: str(160),
      address: z.object({ street: str(160), city: str(80), state: str(40), zip: str(20) }).partial().optional(),
      grossMonthlyIncome: num,
      otherMonthlyIncome: num,
      employer: str(120),
      jobTitle: str(120),
      employmentMonths: num,
      relationship: str(60),
    })
    .partial()
    .optional(),
  vehicle: z
    .object({
      vin: str(20),
      stockNumber: str(40),
      year: num,
      make: str(60),
      model: str(60),
      trim: str(80),
      color: str(40),
      vtrNumber: str(40),
      mileage: num,
      condition: z.enum(['new', 'used', 'cpo']).optional(),
      price: num,
      bookValue: num,
      bookSource: str(60),
    })
    .partial()
    .optional(),
  tradeIn: z
    .object({
      present: bool,
      vin: str(20),
      year: num,
      make: str(60),
      model: str(60),
      trim: str(80),
      color: str(40),
      mileage: num,
      allowance: num,
      desiredValue: num,
      payoff: num,
      noPayoff: bool,
      payoffPerDiem: num,
      payoffGoodThrough: str(30),
      lienholder: str(120),
      ...(multi ? { acv: num } : {}),
    })
    .partial()
    .optional(),
  ...(multi
    ? {
        trades: z
          .array(
            z
              .object({
                vin: str(20),
                year: num,
                make: str(60),
                model: str(60),
                trim: str(80),
                color: str(40),
                mileage: num,
                miles: num,
                acv: num,
                allowance: num,
                desiredValue: num,
                payoff: num,
                noPayoff: bool,
                payoffPerDiem: num,
                payoffGoodThrough: str(30),
                lienholder: str(120),
              })
              .partial(),
          )
          .max(MAX_TRADES)
          .optional(),
      }
    : {}),
  fourSquare: z
    .object({
      salePrice: num,
      docFee: num,
      otherFees: num,
      taxRate: num,
      downPayment: num,
      backendProducts: num,
      desiredPayment: num,
      desiredTerm: num,
      purchaseType: (purchase ? z.enum(['cash', 'finance', 'purchase_contract']) : z.enum(['cash', 'finance'])).optional(),
      ...(purchase ? { rate: num, term: num, monthlyPayment: num } : {}),
      downPaymentWhen: str(80),
      downPaymentMethod: z.enum(['cash', 'personal_check', 'cashiers_check', 'card']).optional(),
      priceComments: str(500),
      firstTimeBuyer: bool,
      isFirstTimeBuyer: bool,
      isIndirect: bool,
      signingInPerson: bool,
      preApproval: z.object({ has: bool, where: str(120), amount: num, rate: num, term: num, ltv: num }).partial().optional(),
    })
    .partial()
    .optional(),
  creditApp: z
    .object({
      employer: str(120),
      jobTitle: str(120),
      employmentMonths: num,
      grossMonthlyIncome: num,
      otherMonthlyIncome: num,
      housingStatus: z.enum(['own', 'rent', 'family', 'other']).optional(),
      housingPayment: num,
      residenceMonths: num,
      monthlyDebt: num,
      creditScore: num,
      creditTier: str(40),
      creditScoreSource: z.enum(['self_reported', 'bureau', 'lender']).optional(),
      isFirstTimeBuyer: bool,
      creditHistoryMonths: num,
      creditUnionMember: bool,
      ssn: str(20),
      consentGranted: bool,
    })
    .partial()
    .optional(),
  membership: z
    .object({
      borrower: z
        .object({
          workCounty: str(40),
          unionOrSchool: str(120),
          currentCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
          familyCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
          willingToJoinAssociation: z.boolean().nullable().optional(),
        })
        .partial()
        .optional(),
      coBorrower: z
        .object({
          workCounty: str(40),
          unionOrSchool: str(120),
          currentCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
          familyCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
          willingToJoinAssociation: z.boolean().nullable().optional(),
        })
        .partial()
        .optional(),
    })
    .partial()
    .optional(),
  deposit: z
    .object({
      amount: num,
      method: z.enum(['cash', 'personal_check', 'cashiers_check', 'card', 'ach', 'other']).optional(),
      note: str(500),
      /** true = mark it received now (who and when are recorded); false = not received yet */
      received: bool,
    })
    .partial()
    .optional(),
  salespersonId: str(40),
  source: z.enum(['supra', 'crm']).optional(),
});
}

type DealInput = {
  customer?: any;
  worksheet?: any;
  coBuyer?: any;
  vehicle?: any;
  tradeIn?: any;
  trades?: any[];
  fourSquare?: any;
  creditApp?: any;
  membership?: any;
  deposit?: any;
  salespersonId?: string;
  source?: 'supra' | 'crm';
};

export function parseDealInput(body: unknown): DealInput {
  return dealInputSchema().parse(body || {}) as DealInput;
}

/** Flatten validated input into dotted $set paths, applying PII rules. */
function buildDealSet(input: DealInput, req: Request, existing?: any): { set: Record<string, unknown>; unset: string[] } {
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  const sections = ['worksheet', 'customer', 'coBuyer', 'vehicle', 'tradeIn', 'fourSquare', 'creditApp', 'membership'] as const;
  const DATE_FIELDS = new Set(['worksheet.dealDate', 'tradeIn.payoffGoodThrough']);
  for (const section of sections) {
    const obj: any = (input as any)[section];
    if (!obj) continue;
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (section === 'creditApp' && (k === 'ssn' || k === 'consentGranted')) continue;
      // nested groups (addresses, pre-approval) are patched field by field
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [ak, av] of Object.entries(v as object)) if (av !== undefined) set[`${section}.${k}.${ak}`] = av === '' ? undefined : av;
        continue;
      }
      if (DATE_FIELDS.has(`${section}.${k}`)) {
        const d = v ? new Date(String(v)) : null;
        if (d && !Number.isNaN(d.getTime())) set[`${section}.${k}`] = d;
        else if (v === '') set[`${section}.${k}`] = undefined;
        continue;
      }
      if (section === 'customer' && k === 'dob') {
        const d = v ? new Date(String(v)) : null;
        if (d && !Number.isNaN(d.getTime())) set['customer.dob'] = d;
        continue;
      }
      if (section === 'customer' && k === 'leadId') {
        if (v && mongoose.isValidObjectId(v)) set['customer.leadId'] = new Types.ObjectId(String(v));
        continue;
      }
      if (k === 'vin' && typeof v === 'string') {
        set[`${section}.vin`] = v.toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/g, '');
        continue;
      }
      if ((section === 'customer' || section === 'coBuyer') && k === 'email' && typeof v === 'string') {
        set[`${section}.email`] = v.toLowerCase();
        continue;
      }
      set[`${section}.${k}`] = v === '' ? undefined : v;
    }
  }
  mirrorFirstTimeBuyer(set);
  const dep = (input as any).deposit;
  if (dep) {
    if (dep.amount !== undefined) set['deposit.amount'] = dep.amount === '' ? undefined : dep.amount;
    if (dep.method !== undefined) set['deposit.method'] = dep.method || undefined;
    if (dep.note !== undefined) set['deposit.note'] = dep.note === '' ? undefined : dep.note;
    if (dep.received === true) {
      const a = (req as any).crmUser;
      set['deposit.receivedAt'] = new Date();
      set['deposit.receivedBy'] = { id: a?._id ? new Types.ObjectId(String(a._id)) : undefined, name: a?.fullName || a?.name };
    } else if (dep.received === false) {
      set['deposit.receivedAt'] = null;
      set['deposit.receivedBy'] = null;
    }
  }
  const ca = input.creditApp;
  if (ca?.ssn !== undefined) {
    const ssn = normalizeSsn(ca.ssn);
    if (ca.ssn && !ssn) throw new ApiError(400, 'SSN must be 9 digits.');
    if (ssn) {
      set['creditApp.ssnLast4'] = ssn.slice(-4);
      const enc = encryptPii(ssn);
      if (enc) set['creditApp.ssnEncrypted'] = enc;
      else unset.push('creditApp.ssnEncrypted');
    }
  }
  if (ca?.consentGranted === true) {
    set['creditApp.consent'] = { granted: true, at: new Date(), ip: String(req.ip || ''), text: CONSENT_TEXT };
  } else if (ca?.consentGranted === false) {
    set['creditApp.consent'] = { granted: false };
  }
  for (const [k, v] of Object.entries(set)) if (v === undefined) {
    delete set[k];
    unset.push(k);
  }
  applyMultiTradeWrite(input, set, existing, unset);
  return { set, unset };
}

/** Owner can keep working their own deal through every open stage before In F&I. */
const EDITABLE_BY_SALES: DealStage[] = ['draft', 'needs_info', 'submitted', 'picked_up', 'processing', 'structured', 'ready_for_fi', 'offered', 'working'];
const EDITABLE_BY_REVIEWER: DealStage[] = ['draft', 'submitted', 'picked_up', 'needs_info', 'structured', 'ready_for_fi'];
/** The desk, Finance Managers and managers can edit ANY deal in these stages (every change is logged). */
const EDITABLE_BY_STAFF: DealStage[] = ['draft', 'submitted', 'picked_up', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'working', 'in_fi', 'signed'];

async function loadDeal(req: Request, id: string = String(req.params.id)) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Deal not found');
  const ctx = await contextFromRequest(req);
  const deal = await DealDeskDeal.findOne({ _id: id, organizationId: new Types.ObjectId(ctx.actor.orgId) });
  if (!deal) throw new ApiError(404, 'Deal not found');
  await assertCanView(ctx.actor, ctx.roles, deal);
  return { ...ctx, deal };
}


const ok = (res: Response, data: unknown, message = 'OK', status = 200) => res.status(status).json(new ApiResponse(status, data, message));

async function warnDuplicateStock(deal: { _id?: unknown; organizationId?: unknown; vehicle?: { stockNumber?: string | null } | null }): Promise<DuplicateStockHit[] | undefined> {
  if (!duplicateStockWarningEnabled()) return undefined;
  try {
    return await findOpenDuplicateStock({
      organizationId: deal.organizationId,
      stockNumber: deal.vehicle?.stockNumber,
      excludeDealId: deal._id,
    });
  } catch (err) {
    console.error('[deal-desk] duplicate stock lookup failed', err);
    return [];
  }
}

function detailOf(deal: any, duplicateStock?: DuplicateStockHit[], approval?: { currentPrediction?: unknown; outcome?: unknown } | null) {
  if (duplicateStock === undefined && approval == null) return toDealDetail(deal);
  return toDealDetail(deal, { ...(duplicateStock === undefined ? {} : { duplicateStock }), ...(approval != null ? { approval } : {}) });
}

async function withLiveSmsConsent(deal: any) {
  if (!deal) return deal;
  const badge = await lookupSmsConsentBadge(deal.organizationId, deal.customer?.phone).catch(() => null);
  if (badge) deal.smsConsent = badge;
  return deal;
}

function queueAutoAdvance(dealId: unknown) {
  import('../services/dealDesk/autoAdvance')
    .then(({ kickAutoAdvance }) => kickAutoAdvance(dealId))
    .catch((err) => console.error('[deal-desk] auto-advance queue failed', (err as any)?.message || err));
}

/* ───────────────────────── bootstrap ───────────────────────── */

export const getBootstrap = asyncHandler(async (req: Request, res: Response) => {
  try {
    await ensurePiiKeysReady();
  } catch {
    // Capability flag stays false when provisioning fails.
  }
  const { actor, roles, settings } = await contextFromRequest(req);
  const presence = roles.isFm
    ? await DealDeskFmPresence.findOne({ organizationId: actor.orgId, userId: actor.id }).lean()
    : null;
  ok(res, {
    actor: { id: actor.id, name: actor.name, role: actor.role },
    roles,
    settings: {
      sla: slaFor(settings),
      acceptWindowSeconds: settings.acceptWindowSeconds,
      requireDocsToSubmit: settings.requireDocsToSubmit,
      assignmentMode: settings.assignmentMode || 'manual',
      showLiveEstimate: settings.showLiveEstimate !== false,
      showDeskOwner: settings.showDeskOwner === true,
      defaultTaxRate: settings.defaultTaxRate,
      defaultDocFee: settings.defaultDocFee,
      aiEnabled: settings.aiEnabled,
    },
    capabilities: { aiProvider: aiProvider(), piiEncryption: piiEncryptionAvailable() },
    myPresence: presence ? { available: !!(presence as any).available, activeDealCount: (presence as any).activeDealCount || 0 } : null,
    consentText: CONSENT_TEXT,
    smsConsentText: SMS_CONSENT_TEXT,
    smsConsentTextVersion: SMS_CONSENT_TEXT_VERSION,
    requiredDocuments: REQUIRED_DOCUMENTS,
    requiredDocumentsCash: REQUIRED_DOCUMENTS_CASH,
    documentKinds: DOCUMENT_KINDS,
    ...(multiTradeEnabled() || purchaseContractEnabled() || cuMembershipEnabled()
      ? {
          features: {
            ...(multiTradeEnabled() ? { multiTrade: true } : {}),
            ...(purchaseContractEnabled()
              ? {
                  purchaseContract: true,
                  purchaseTypes: ['cash', 'finance', 'purchase_contract'],
                  purchaseContractDocuments: REQUIRED_DOCUMENTS_CASH,
                }
              : {}),
            ...(cuMembershipEnabled() ? { cuMembership: true } : {}),
          },
        }
      : {}),
  });
});

/* ───────────────────────── deals: list / read ───────────────────────── */

export const listDeals = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  const scope = String(req.query.scope || 'open');
  const filter: Record<string, any> = { organizationId: new Types.ObjectId(actor.orgId) };
  const me = new Types.ObjectId(actor.id);

  // Desk owner hidden (showDeskOwner off): filters key off the Finance Manager instead of the desk owner.
  const deskOwnerShown = settings.showDeskOwner === true;
  const deskKey = deskOwnerShown ? 'reviewer.id' : 'financeManager.id';
  const involvesMe = [{ 'salesperson.id': me }, { 'createdBy.id': me }, ...(deskOwnerShown ? [{ 'reviewer.id': me }] : []), { 'financeManager.id': me }];
  // Everyone can see every deal now (all open, closed and dead deals). "My deals" is still
  // just yours. Salespeople can also see unassigned drafts, and drafts on leads they own or that are free.
  if (scope === 'mine') filter.$or = involvesMe;
  else if (scope === 'drafts' && !roles.isStaff) {
    filter.$or = salespersonDraftListOr(actor.id, await leadIdsVisibleToSalesperson(actor));
  }

  // Dead deals live on their own tab and are left out of everything else.
  // Closed duplicates are left out of every default list, including Dead.
  if (scope === 'duplicates') {
    if (!roles.isAdmin) throw new ApiError(403, 'Only an admin can list closed duplicate deals.');
    filter['duplicateOf.at'] = { $ne: null };
  } else if (scope === 'dead') {
    filter['dead.at'] = { $ne: null };
    filter['duplicateOf.at'] = null;
  } else {
    filter['dead.at'] = null;
    filter['duplicateOf.at'] = null;
  }

  const { vehicleSoldGuardEnabled } = await import('../services/dealDesk/flags');
  const { vehicleSoldListFilter, sweepVehicleSold } = await import('../services/dealDesk/vehicleSoldGuard');
  const soldFilter = vehicleSoldListFilter(vehicleSoldGuardEnabled(), req.query.vehicleSold);
  if (soldFilter) (filter.$and ||= []).push(soldFilter);
  if (vehicleSoldGuardEnabled()) {
    sweepVehicleSold(actor.orgId).catch((err) => console.error('[deal-desk] vehicle sold sweep failed', err));
  }

  if (scope === 'dead' || scope === 'duplicates') {
    /* any stage */
  } else if (scope === 'open') filter.stage = { $in: OPEN_STAGES };
  else if (scope === 'closed') filter.stage = { $in: CLOSED_STAGES };
  else if (scope === 'drafts') filter.stage = 'draft';
  else if (scope === 'mine') filter.stage = { $nin: ['cancelled', FOLLOW_UP_STAGE] };
  else if (scope === 'follow_up') filter.stage = FOLLOW_UP_STAGE;
  let needsMeOrs: any[] | null = null;
  if (scope === 'needs_me') {
    // Keep in step with matchesScope() in frontend lib/deal-desk/hooks.ts
    const ors: any[] = [{ stage: 'needs_info', $or: [{ 'salesperson.id': me }, { 'createdBy.id': me }] }];
    // waiting for pickup: anyone who can pick it up (desk, FMs, managers)
    if (roles.isReviewer || roles.isFm) ors.push({ stage: 'submitted' });
    // assigned work shows up for whoever it was assigned to, whatever their role;
    // the desk owner keeps seeing the deal (including while the AI runs) until a Finance Manager has it
    ors.push({ stage: { $in: ['picked_up', 'processing', 'structured', 'ready_for_fi', 'offered'] }, [deskKey]: me });
    ors.push({ stage: 'offered', 'offer.fmId': me }, { stage: { $in: ['working', 'in_fi'] }, 'financeManager.id': me });
    // approved and waiting for a Finance Manager: every FM can claim it (either mode), managers watch it
    if (roles.isFm || roles.isManager) ors.push({ stage: 'ready_for_fi' });
    if (roles.isManager) ors.push({ escalatedAt: { $ne: null }, stage: 'offered' }, { stage: 'processing' });
    needsMeOrs = ors;
    filter.$and = [{ $or: ors }];
    delete filter.$or;
  }

  // Filter by team member: deals they sold, started, are working on the desk, or have in F&I.
  const member = String(req.query.member || '');
  if (member && mongoose.isValidObjectId(member)) {
    const m = new Types.ObjectId(member);
    (filter.$and ||= []).push({ $or: [{ 'salesperson.id': m }, { 'createdBy.id': m }, ...(deskOwnerShown ? [{ 'reviewer.id': m }] : []), { 'financeManager.id': m }] });
  }

  const stages = String(req.query.stage || '')
    .split(',')
    .filter((s) => (DEAL_STAGES as readonly string[]).includes(s));
  if ((DEAL_SOURCES as readonly string[]).includes(String(req.query.source))) filter.source = String(req.query.source);
  // Stock-number prefix: L / M lots (e.g. ?stock=L)
  const stock = String(req.query.stock || '').toUpperCase();
  if (/^[A-Z]{1,3}$/.test(stock)) filter['vehicle.stockNumber'] = { $regex: `^${stock}`, $options: 'i' };

  const q = String(req.query.q || '').trim();
  if (q) {
    const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const ors: any[] = [{ 'customer.firstName': rx }, { 'customer.lastName': rx }, { 'customer.phone': rx }, { 'customer.email': rx }, { 'vehicle.vin': rx }, { 'vehicle.stockNumber': rx }, { 'vehicle.make': rx }, { 'vehicle.model': rx }];
    const asNum = Number(q.replace(/^#/, ''));
    if (Number.isInteger(asNum)) ors.push({ dealNumber: asNum });
    filter.$and = [...(filter.$and || []), { $or: ors }];
  }

  const countFilter: Record<string, any> = { ...filter, $and: filter.$and ? [...filter.$and] : undefined };
  if (!countFilter.$and) delete countFilter.$and;
  // Counts stay splittable: All open / Needs me / My deals omit Follow Up from
  // the list, but counts.follow_up is still returned for the Follow Up tab.
  if (scope === 'open') countFilter.stage = { $in: ACTIVE_STAGES };
  else if (scope === 'mine') countFilter.stage = { $ne: 'cancelled' };
  else if (scope === 'needs_me' && needsMeOrs) {
    countFilter.$and = [...(countFilter.$and || []).filter((clause: unknown) => clause !== filter.$and?.[0]), { $or: [...needsMeOrs, { stage: FOLLOW_UP_STAGE }] }];
  }
  if (stages.length) filter.stage = { $in: stages };

  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const oldestFirst = scope === 'open' || scope === 'needs_me';
  // When there are more deals than fit, keep the NEWEST ones — sorting oldest-first and
  // cutting at the limit used to drop just-submitted deals off the board.
  const sort: Record<string, 1 | -1> = oldestFirst ? { stageEnteredAt: -1 } : scope === 'dead' ? { 'dead.at': -1 } : scope === 'duplicates' ? { 'duplicateOf.at': -1 } : { updatedAt: -1 };

  const [deals, total, grouped] = await Promise.all([
    DealDeskDeal.find(filter)
      .select('-stageHistory -creditApp.ssnEncrypted -analysis.extraction -analysis.aiSummary')
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    DealDeskDeal.countDocuments(filter),
    DealDeskDeal.aggregate([{ $match: countFilter }, { $group: { _id: '$stage', count: { $sum: 1 } } }]),
  ]);

  const counts: Record<string, number> = {};
  for (const stage of DEAL_STAGES) counts[stage] = 0;
  for (const row of grouped as Array<{ _id?: string; count?: number }>) {
    if (row?._id && row._id in counts) counts[row._id] = row.count || 0;
  }

  if (oldestFirst) deals.reverse(); // the board reads oldest-waiting first
  ok(res, { deals: await summarizeDeals(actor.orgId, deals), total, page, limit, counts });
});

/** While the form is typing a stock number. Same org as the signed-in user. Never blocks the save. */
export const stockCheck = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await contextFromRequest(req);
  const rawStock = Array.isArray(req.query.stockNumber) ? req.query.stockNumber[0] : req.query.stockNumber;
  const rawExclude = Array.isArray(req.query.excludeDealId) ? req.query.excludeDealId[0] : req.query.excludeDealId;
  const stockNumber = normalizeStockNumber(rawStock);
  const enabled = duplicateStockWarningEnabled();
  if (!enabled || !stockNumber) {
    return ok(res, { enabled, stockNumber: stockNumber || null, duplicateStock: [] });
  }
  let duplicateStock: DuplicateStockHit[] = [];
  try {
    duplicateStock = await findOpenDuplicateStock({
      organizationId: actor.orgId,
      stockNumber,
      excludeDealId: rawExclude,
    });
  } catch (err) {
    console.error('[deal-desk] duplicate stock lookup failed', err);
  }
  ok(res, { enabled: true, stockNumber, duplicateStock });
});

export const getDeal = asyncHandler(async (req: Request, res: Response) => {
  const loaded = await loadDeal(req);
  const { roles, actor, settings } = loaded;
  let deal = loaded.deal;
  const syncedStock = await syncDealStockFromVin(deal).catch((err) => {
    console.error('[deal-desk] stock sync by VIN failed', err);
    return deal;
  });
  if (syncedStock) deal = syncedStock;
  // A stored "sold on deal #N" flag is re-checked on open, so a deal whose blocker was
  // moved back, cancelled, or marked Dead unblocks without waiting for the sweep.
  if (deal?.vehicleSold?.at && !deal.vehicleSold.resolvedAt && deal.vehicleSold.source === 'deal') {
    try {
      const { refreshStaleVehicleSold } = await import('../services/dealDesk/vehicleSoldGuard');
      deal = (await refreshStaleVehicleSold(deal)) || deal;
    } catch (err) {
      console.error('[deal-desk] stale sold flag refresh failed', err);
    }
  }
  if (syncDealLocalityTax(deal, { defaultTaxRate: settings.defaultTaxRate, dealerTaxCity: settings.dealerTaxCity })) {
    if (deal.analysis?.computedAt) {
      await deal.save();
      const recomputed = await recomputeNumbers(String(deal._id));
      if (recomputed) {
        const [messages, events] = await Promise.all([
          DealDeskMessage.find({ dealId: recomputed._id }).sort({ createdAt: -1 }).limit(300).lean(),
          DealDeskEvent.find({ dealId: recomputed._id }).sort({ createdAt: -1 }).limit(500).lean(),
        ]);
        await withLiveSmsConsent(recomputed);
        await ensureDealLinkedToCrmLeadSafe(recomputed);
        await attachCashDealWarnings(recomputed);
        await attachDcContractedAlert(recomputed);
        await attachDcMismatchWarning(recomputed);
        return ok(res, {
          deal: detailOf(recomputed, await warnDuplicateStock(recomputed), await loadDealApprovalView(recomputed)),
          messages: messages.reverse().map(toMessageDTO),
          events: (events as any[]).map((e) => ({ id: String(e._id), action: e.action, actorName: e.actorName, from: e.from, to: e.to, meta: e.meta, createdAt: e.createdAt })),
          permissions: permissionsFor(recomputed, actor, roles),
        });
      }
    } else {
      await deal.save();
    }
  }
  const [messages, events] = await Promise.all([
    DealDeskMessage.find({ dealId: deal._id }).sort({ createdAt: -1 }).limit(300).lean(),
    // everyone who can open the deal can read its full log of changes
    DealDeskEvent.find({ dealId: deal._id }).sort({ createdAt: -1 }).limit(500).lean(),
  ]);
  await withLiveSmsConsent(deal);
  await ensureDealLinkedToCrmLeadSafe(deal);
  await attachCashDealWarnings(deal);
  await attachDcContractedAlert(deal);
  await attachDcMismatchWarning(deal);
  deal = await evaluateDealClock(deal);
  ok(res, {
    deal: detailOf(deal, await warnDuplicateStock(deal), await loadDealApprovalView(deal)),
    messages: messages.reverse().map(toMessageDTO),
    events: (events as any[]).map((e) => ({ id: String(e._id), action: e.action, actorName: e.actorName, from: e.from, to: e.to, meta: e.meta, createdAt: e.createdAt })),
    permissions: permissionsFor(deal, actor, roles),
  });
});

/** Reviewer powers on this deal: the online sales team, or whoever the deal was assigned to. */
function isDeskFor(deal: any, actor: any, roles: any) {
  if (roles.isReviewer || (!!deal.reviewer?.id && String(deal.reviewer.id) === actor.id)) return true;
  // Desk owner hidden (showDeskOwner off): the deal's Finance Manager has the desk owner's powers on it.
  return roles.showDeskOwner !== true && !!deal.financeManager?.id && String(deal.financeManager.id) === actor.id;
}

function backAllowed(deal: any, actor: any, roles: any): DealStage | null {
  const stage = effectiveDealStage(deal) as DealStage;
  const to = BACK_STEP[stage];
  if (!to) return null;
  const isMyFi = String(deal.financeManager?.id) === actor.id;
  if (stage === 'working' || stage === 'in_fi' || stage === 'signed') return isMyFi || roles.isManager ? to : null;
  return isDeskFor(deal, actor, roles) ? to : null;
}

/** Steps a cash deal can be marked sold from: draft and every open step except AI processing. */
const SOLD_STAGES: DealStage[] = ['draft', ...OPEN_STAGES.filter((st) => st !== 'processing')];

/** Stages a deal can be marked Dead from (not while the AI runs or an offer is ticking). */
const DEAD_FROM: DealStage[] = ['draft', 'submitted', 'picked_up', 'needs_info', 'structured', 'working', 'ready_for_fi', 'in_fi', 'signed', 'follow_up'];

function permissionsFor(deal: any, actor: any, roles: any) {
  const base = basePermissions(deal, actor, roles);
  const stage = deal.stage as DealStage;
  if (deal.dead?.at) {
    // A dead deal is frozen: it can be read, talked about and restored — nothing else.
    const frozen: Record<string, any> = {};
    for (const k of Object.keys(base)) frozen[k] = typeof (base as any)[k] === 'boolean' ? false : null;
    return { ...(frozen as typeof base), message: base.message, downloadSummary: base.downloadSummary, markDead: false, restoreDead: true, closeAsDuplicate: canCloseDuplicate(roles), reopenDuplicate: false, followUp: false, leaveFollowUp: false, followUpBackTo: null, followUpExitTo: [] };
  }
  if (deal.duplicateOf?.at) {
    const frozen: Record<string, any> = {};
    for (const k of Object.keys(base)) frozen[k] = typeof (base as any)[k] === 'boolean' ? false : null;
    return { ...(frozen as typeof base), message: base.message, downloadSummary: base.downloadSummary, markDead: false, restoreDead: false, closeAsDuplicate: false, reopenDuplicate: canCloseDuplicate(roles), followUp: false, leaveFollowUp: false, followUpBackTo: null, followUpExitTo: [] };
  }
  const parked = isFollowUpStage(stage);
  const fromStatus = parked ? String(deal.followUpFromStatus || '') : stage;
  return {
    ...base,
    markDead: DEAD_FROM.includes(stage) || (parked && DEAD_FROM.includes(fromStatus as DealStage)),
    restoreDead: false,
    closeAsDuplicate: canCloseDuplicate(roles),
    reopenDuplicate: false,
    followUp: !parked,
    leaveFollowUp: parked,
    followUpBackTo: parked ? deal.followUpFromStatus || null : null,
    followUpExitTo: parked ? followUpExitTargets(deal.followUpFromStatus) : [],
  };
}

function basePermissions(deal: any, actor: any, roles: any) {
  const isOwner = String(deal.salesperson?.id) === actor.id || String(deal.createdBy?.id) === actor.id;
  const liveStage = deal.stage as DealStage;
  const parked = isFollowUpStage(liveStage);
  const stage = (parked ? effectiveDealStage(deal) : liveStage) as DealStage;
  const isOfferedToMe = !parked && liveStage === 'offered' && String(deal.offer?.fmId) === actor.id;
  const isMyFi = String(deal.financeManager?.id) === actor.id;
  const desk = isDeskFor(deal, actor, roles);
  const backTo = backAllowed(deal, actor, roles);
  return {
    edit:
      (isOwner && EDITABLE_BY_SALES.includes(stage)) ||
      (desk && EDITABLE_BY_REVIEWER.includes(stage)) ||
      (isMyFi && (stage === 'working' || stage === 'in_fi' || stage === 'ready_for_fi' || stage === 'offered')) ||
      // desk, FMs and managers can edit anyone's deal
      (roles.isStaff && EDITABLE_BY_STAFF.includes(stage)),
    submit: !parked && (isOwner || desk || roles.isStaff) && ['draft', 'needs_info'].includes(stage),
    submitOverride: !parked && roles.isStaff && ['draft', 'needs_info'].includes(stage),
    pickup: !parked && (roles.isReviewer || roles.isFm) && stage === 'submitted',
    // FMs can take a waiting deal themselves, or grab one that is being offered to someone else
    claim: !parked && (roles.isFm || roles.isManager) && (stage === 'ready_for_fi' || (stage === 'offered' && String(deal.offer?.fmId) !== actor.id)),
    returnToQueue: !parked && desk && stage === 'picked_up',
    analyze: !parked && desk && ['picked_up', 'structured'].includes(stage),
    requestInfo: !parked && desk && ['submitted', 'picked_up', 'structured'].includes(stage),
    approve: !parked && desk && stage === 'structured',
    // In F&I, once the deposit is in (the deal's FM, or a manager).
    // Assigning an FM no longer moves the deal into Working, so Ready for F&I
    // and Offered can start F&I once that FM is on the deal.
    startFi: !parked && (isMyFi || roles.isManager) && (stage === 'working' || ((stage === 'ready_for_fi' || stage === 'offered') && !!deal.financeManager?.id)),
    approveOverride: roles.isManager,
    acceptOffer: isOfferedToMe,
    declineOffer: isOfferedToMe,
    release: !parked && (isMyFi || roles.isManager) && (stage === 'working' || stage === 'in_fi'),
    markSigned: (isMyFi || roles.isManager || roles.isFm) && canMarkSignedFromStage(stage) && (!parked || canLeaveFollowUpTo(deal.followUpFromStatus, 'signed')),
    releaseHeldCar: (roles.isStaff || roles.isManager || roles.isFm) && (stage === 'signed' || stage === 'funded') && !deal.heldCarReleased?.at,
    moveBack: !parked && (roles.isReviewer || roles.isManager || roles.isAdmin) && !!previousStageOf(deal),
    markFunded: (isMyFi || roles.isManager) && stage === 'signed' && (!parked || canLeaveFollowUpTo(deal.followUpFromStatus, 'funded')),
    // admins only: put a deal marked funded by mistake back to Signed
    undoFunded: !parked && roles.isAdmin && liveStage === 'funded',
    cancel: (roles.isReviewer || isOwner || isMyFi) && !['funded', 'cancelled', 'signed'].includes(stage),
    // Close as declined: same people as cancel, but not while the AI is still processing
    decline: (roles.isReviewer || isOwner || isMyFi) && !['funded', 'cancelled', 'signed', 'processing'].includes(stage),
    // Mark sold: cash deals only (finance deals go through signed → funded); managers from any open step, or the deal's own FM
    markSold: isCashDeal(deal) && SOLD_STAGES.includes(stage) && (roles.isManager || isMyFi),
    backToStructured: !parked && desk && stage === 'ready_for_fi',
    back: !!backTo && !parked,
    backTo: parked ? null : backTo,
    assignFm: (roles.isReviewer && ['ready_for_fi', 'offered', 'working', 'in_fi', 'signed', 'funded'].includes(stage)) || (roles.isManager && stage === 'structured') || (isMyFi && stage === 'in_fi'),
    assignFmDirect: roles.isManager && stage === 'structured',
    assignReviewer: roles.isReviewer && ['submitted', 'picked_up', 'processing', 'needs_info', 'structured', 'working', 'ready_for_fi', 'offered', 'in_fi'].includes(stage),
    assignSalesperson: roles.isReviewer && !['funded', 'cancelled'].includes(stage),
    selectLender: (desk || isMyFi || roles.isManager) && ['structured', 'working', 'ready_for_fi', 'offered', 'in_fi', 'signed'].includes(stage) && (deal.lenderMatches || []).length > 0,
    downloadSummary: roles.isStaff || isOwner || isMyFi || desk,
    revealSsn: (isMyFi || roles.isManager) && !!deal.creditApp?.ssnLast4,
    uploadDocs:
      ((isOwner && EDITABLE_BY_SALES.includes(stage)) || (roles.isStaff && !['funded', 'cancelled'].includes(stage))),
    message: true,
    // Drafts never reached the desk, so the person who started one (or a manager) can throw it away
    deleteDraft: !parked && liveStage === 'draft' && (isOwner || roles.isManager),
  };
}

/* ───────────────────────── deals: write ───────────────────────── */

export const createDeal = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  const input = parseDealInput(req.body || {});
  if (input.creditApp?.ssn) {
    try { await ensurePiiKeysReady(); } catch { /* last 4 digits still stored */ }
  }
  const { set } = buildDealSet(input, req);

  let salesperson: { id: Types.ObjectId; name: string } | undefined = { id: new Types.ObjectId(actor.id), name: actor.name };
  const leadId = input.customer?.leadId;
  if (leadId && mongoose.isValidObjectId(leadId)) {
    const lead: any = await Lead.findOne({ _id: leadId, organizationId: { $in: orgIdVariants(actor.orgId) } })
      .select('assignedTo onlineRep')
      .lean();
    const owner = lead ? await ownerForLeadDeal(actor.orgId, lead, actor) : null;
    salesperson = owner ? { id: new Types.ObjectId(owner.id), name: owner.name } : undefined;
  }
  if (input.salespersonId && input.salespersonId !== actor.id) {
    if (!roles.isReviewer) throw new ApiError(403, 'Only the online sales team can create deals for someone else.');
    const sp: any = await CrmUser.findOne({ _id: input.salespersonId, organizationId: actor.orgId }).select('fullName').lean();
    if (!sp) throw new ApiError(400, 'Salesperson not found');
    salesperson = { id: sp._id, name: sp.fullName };
  }

  const now = new Date();
  const dealNumber = await nextDealNumber(actor.orgId);
  const deal = new DealDeskDeal({
    organizationId: new Types.ObjectId(actor.orgId),
    dealNumber,
    source: input.source || 'supra',
    stage: 'draft',
    stageEnteredAt: now,
    stageHistory: [{ stage: 'draft', enteredAt: now, actorId: new Types.ObjectId(actor.id), actorName: actor.name }],
    ...(salesperson ? { salesperson } : {}),
    createdBy: { id: new Types.ObjectId(actor.id), name: actor.name },
    lastActivityAt: now,
  });
  deal.set(set);
  if (leadId && salesperson?.name) deal.set('worksheet.salesRepName', salesperson.name);
  syncDealLocalityTax(deal, {
    defaultTaxRate: settings.defaultTaxRate,
    dealerTaxCity: settings.dealerTaxCity,
    incomingTaxRate: deal.fourSquare?.taxRate,
    taxRateProvided: deal.fourSquare?.taxRate != null,
  });
  const override = req.body?.override === true || req.body?.override === 'true';
  const { assertVehicleAssignable } = await import('../services/dealDesk/vehicleSoldGuard');
  await assertVehicleAssignable(
    { organizationId: deal.organizationId, vehicle: deal.vehicle, fourSquare: deal.fourSquare },
    { override, isManager: roles.isManager },
  );
  await deal.save();
  await ensureDealLinkedToCrmLeadSafe(deal);
  await logEvent(deal, actor, 'created', { source: deal.source });
  emitDealChanged(deal, 'created');
  ok(res, { deal: detailOf(deal, await warnDuplicateStock(deal)) }, 'Deal created', 201);
});

/**
 * Start Deal from a lead page.
 * Creates the deal (or reopens the one already open for that lead) and, when
 * the minimum is on the lead, submits it to the desk in the same click.
 */
export const startDealFromLead = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles, settings } = await contextFromRequest(req);
  const { deal, reused } = await startDealForLead(actor, roles, settings, String(req.params.leadId || ''));
  let current: any = deal;
  // Only a draft is auto-submitted. A deal already on the desk (or sent back
  // for info) is returned as-is so a second click does not move it again.
  if (current.stage === 'draft' && submitProblems(current, false).length === 0) {
    current = await transition(current, 'submitted', actor, {
      action: 'submitted',
      systemMessage: `${actor.name} submitted Deal #${current.dealNumber}.`,
    });
    queueAutoAdvance(current?._id);
  } else if (current.stage === 'draft' || current.stage === 'needs_info') {
    await nudgeOwnerMissingInfo(current).catch(() => undefined);
  }
  ok(
    res,
    { deal: detailOf(current, await warnDuplicateStock(current)), reused, permissions: permissionsFor(current, actor, roles) },
    reused ? 'Deal opened' : 'Deal created',
    reused ? 200 : 201,
  );
});

export const updateDeal = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles, settings } = await loadDeal(req);
  const perms = permissionsFor(deal, actor, roles);
  if (!perms.edit) throw new ApiError(403, 'You can’t edit this deal at its current stage.');
  const input = parseDealInput(req.body || {});
  if (input.creditApp?.ssn) {
    try { await ensurePiiKeysReady(); } catch { /* last 4 digits still stored */ }
  }
  const beforeStock = deal.vehicle?.stockNumber;
  const previousTaxRate = deal.fourSquare?.taxRate;
  const previousTaxSource = deal.fourSquare?.taxRateSource;
  const { set, unset } = buildDealSet(input, req, deal);
  const stockChanged = updateChangesStock(beforeStock, set, unset);
  const vinTouched = Object.prototype.hasOwnProperty.call(set, 'vehicle.vin') || unset.includes('vehicle.vin');
  if (stockChanged || vinTouched) {
    const { assertVehicleAssignable } = await import('../services/dealDesk/vehicleSoldGuard');
    const override = req.body?.override === true || req.body?.override === 'true';
    await assertVehicleAssignable(
      {
        organizationId: deal.organizationId,
        vehicle: {
          stockNumber: Object.prototype.hasOwnProperty.call(set, 'vehicle.stockNumber') ? set['vehicle.stockNumber'] : deal.vehicle?.stockNumber,
          vin: Object.prototype.hasOwnProperty.call(set, 'vehicle.vin') ? set['vehicle.vin'] : deal.vehicle?.vin,
          price: deal.vehicle?.price,
        },
        fourSquare: deal.fourSquare,
      },
      { override, isManager: roles.isManager, excludeDealId: deal._id },
    );
  }

  // The FM working the deal can correct anything on it (trade-in, co-signer, vehicle…).
  // This used to keep only Four Square fields, which silently dropped trade-in edits.
  const allowed = Object.keys(set);
  if (!allowed.length && !unset.length) return ok(res, { deal: toDealDetail(deal) }, 'No changes');

  // capture before → after for the deal's change log (everyone can read it)
  const changes = describeChanges(deal, set, unset);
  const changedKeys = allowed;
  for (const k of allowed) deal.set(k, set[k]);
  for (const k of unset) deal.set(k, undefined);
  syncDealLocalityTax(deal, {
    defaultTaxRate: settings.defaultTaxRate,
    dealerTaxCity: settings.dealerTaxCity,
    previousTaxRate,
    previousSource: previousTaxSource,
    incomingTaxRate: Object.prototype.hasOwnProperty.call(set, 'fourSquare.taxRate') ? Number(set['fourSquare.taxRate']) : undefined,
    taxRateProvided: Object.prototype.hasOwnProperty.call(set, 'fourSquare.taxRate'),
  });
  deal.lastActivityAt = new Date();
  await deal.save();
  await ensureDealLinkedToCrmLeadSafe(deal);
  if (changes.length) await logEvent(deal, actor, 'edited', { fields: changedKeys.filter((k) => !k.includes('ssn')), changes });

  let fresh: any = deal;
  if (deal.analysis?.computedAt && ['structured', 'ready_for_fi', 'working', 'in_fi'].includes(effectiveDealStage(deal))) {
    fresh = (await recomputeNumbers(String(deal._id))) || deal;
  }
  try {
    const { invalidateTurnCarsCache, maybeComputeTurnCarsAfterBuilder } = await import('../services/dealDesk/turnCars');
    invalidateTurnCarsCache(deal._id);
    await maybeComputeTurnCarsAfterBuilder(fresh);
  } catch (err) {
    console.error('[deal-desk] turn cars after edit failed', err);
  }
  if (fresh && String(deal.financeManager?.id || '') === actor.id) await noteFmAction(fresh, 'deal_builder_save');
  emitDealChanged(fresh, 'edited');
  const duplicateStock = stockChanged ? await warnDuplicateStock(fresh) : undefined;
  queueAutoAdvance(fresh?._id);
  ok(res, { deal: detailOf(fresh, duplicateStock) }, 'Deal updated');
});

/* ───────────────────────── change log ───────────────────────── */

const SECTION_LABEL: Record<string, string> = {
  customer: 'Customer', coBuyer: 'Co-signer', worksheet: 'Deal sheet', vehicle: 'Vehicle', tradeIn: 'Trade-in',
  trades: 'Trade-ins', fourSquare: 'Four Square', creditApp: 'Credit app', deposit: 'Deposit',
};
const FIELD_LABEL: Record<string, string> = {
  salePrice: 'Selling price', docFee: 'Doc fee', taxRate: 'Tax rate', downPayment: 'Down payment', backendProducts: 'Products',
  desiredPayment: 'Desired payment', desiredTerm: 'Desired term', purchaseType: 'Deal type', downPaymentWhen: 'Down payment when',
  downPaymentMethod: 'Paid by', priceComments: 'Price comments', firstTimeBuyer: 'First-time buyer', isFirstTimeBuyer: 'First-time buyer',
  isIndirect: 'Indirect deal', signingInPerson: 'Signing in person', grossMonthlyIncome: 'Monthly income',
  otherMonthlyIncome: 'Other income', employmentMonths: 'Time at job', residenceMonths: 'Time at address', housingPayment: 'Housing payment',
  creditHistoryMonths: 'Credit history', creditUnionMember: 'Credit union member',
  monthlyDebt: 'Monthly debt', creditScore: 'Credit score', stockNumber: 'Stock #', vin: 'VIN', vtrNumber: 'VTR #', mileage: 'Mileage',
  allowance: 'Trade allowance', acv: 'ACV', desiredValue: 'Desired trade value', payoff: 'Payoff', payoffPerDiem: 'Payoff per diem',
  rate: 'Rate', term: 'Term', monthlyPayment: 'Monthly payment',
  payoffGoodThrough: 'Payoff good through', leadSource: 'Lead source', salesRepName: 'Sales rep', dealDate: 'Deal date',
  deliveryToday: 'Delivery today', outOfState: 'Out of state', appointmentSet: 'Appointment set', walkaroundVideoSent: 'Walkaround video sent',
  receivedAt: 'Received', receivedBy: 'Received by', ssnLast4: 'SSN', consent: 'Credit authorization',
};
/** Never written to the log: identity numbers and birth date are shown as "changed" only. */
const REDACTED = /(ssn|dob)/i;

const human = (k: string) => FIELD_LABEL[k] || k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

export function labelForPath(path: string): string {
  const [section, ...rest] = path.split('.');
  const parts = rest.map(human);
  return [SECTION_LABEL[section] || human(section), ...parts].join(' · ');
}

function showValue(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'object') {
    const o = v as any;
    if ('name' in o) return o.name ? String(o.name) : null;
    if ('granted' in o) return o.granted ? 'Granted' : 'Not granted';
    try {
      return JSON.stringify(o).slice(0, 120);
    } catch {
      return '[changed]';
    }
  }
  return String(v).slice(0, 200);
}

/** Before → after for each field an edit actually changed. */
export function describeChanges(deal: any, set: Record<string, unknown>, unset: string[]) {
  const out: { field: string; label: string; from: string | null; to: string | null }[] = [];
  const paths = [...Object.keys(set), ...unset];
  for (const path of paths) {
    if (path === 'creditApp.ssnEncrypted') continue; // ssnLast4 carries the change
    const before = typeof deal.get === 'function' ? deal.get(path) : path.split('.').reduce((o: any, k) => (o == null ? o : o[k]), deal);
    const after = path in set ? set[path] : undefined;
    const a = showValue(before);
    const b = showValue(after);
    if (a === b) continue;
    const secret = REDACTED.test(path);
    out.push({ field: path, label: labelForPath(path), from: secret ? (a ? '••••' : null) : a, to: secret ? (b ? '••••' : null) : b });
  }
  return out;
}

/* ───────────────────────── Working / Deposit ───────────────────────── */

/** Working / Deposit → In F&I: the Finance Manager has the deposit and starts F&I. */
export const startFi = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).startFi) throw new ApiError(403, 'Only the deal’s Finance Manager or a manager can start F&I.');
  const dep = (deal as any).deposit;
  const updated = await transition(deal, 'in_fi', actor, {
    action: 'fi_started',
    meta: { depositReceived: !!dep?.receivedAt, depositAmount: dep?.amount },
    systemMessage: `${actor.name} started F&I${dep?.receivedAt ? '' : ' (no deposit recorded as received)'}.`,
  });
  const { signedVehicleSoftWarning } = await import('../services/dealDesk/vehicleSoldGuard');
  const warning = updated ? await signedVehicleSoftWarning(updated) : null;
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles), ...(warning ? { warning } : {}) }, 'In F&I');
});

/* ───────────────────────── Dead deals ───────────────────────── */

export const markDead = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  const { reason } = z.object({ reason: z.string().trim().min(3, 'Say why this deal is dead.').max(1000) }).parse(req.body || {});
  if (deal.dead?.at) throw new ApiError(409, 'This deal is already marked Dead.');
  if (!permissionsFor(deal, actor, roles).markDead) throw new ApiError(409, `A deal can’t be marked Dead while it’s ${STAGE_LABELS[deal.stage as DealStage]}.`);
  const now = new Date();
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, organizationId: deal.organizationId, 'dead.at': null, 'duplicateOf.at': null, stage: deal.stage },
    { $set: { dead: { at: now, by: { id: new Types.ObjectId(actor.id), name: actor.name }, reason, fromStage: deal.stage }, lastActivityAt: now } },
    { new: true },
  );
  if (!updated) throw new ApiError(409, 'The deal just changed — refresh and try again.');
  try { await trackDealDead(updated); } catch (err) { console.error('[deal-desk] approval tracking failed', err); }
  try {
    const { recordTurnCarOutcome } = await import('../services/dealDesk/turnCars');
    await recordTurnCarOutcome(updated, false);
  } catch (err) {
    console.error('[deal-desk] turn car dead outcome failed', err);
  }
  await logEvent(updated, actor, 'marked_dead', { reason, stage: deal.stage });
  await postSystemMessage(updated, `${actor.name} marked the deal Dead. Reason: ${reason}`);
  emitDealChanged(updated, 'dead');
  noteCustomerStatusChange(updated, { stage: deal.stage, dead: null });
  // A Dead deal no longer sells its unit: clear "sold on deal #N" flags it left on other deals.
  import('../services/dealDesk/vehicleSoldGuard')
    .then(({ releaseSoldFlagsFromDeal }) => releaseSoldFlagsFromDeal(updated))
    .catch((err) => console.error('[deal-desk] releasing sold flags failed', err));
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles) }, 'Marked Dead');
});

export const restoreDead = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  const { note } = z.object({ note: z.string().trim().max(500).optional() }).parse(req.body || {});
  if (!deal.dead?.at) throw new ApiError(409, 'This deal isn’t marked Dead.');
  const was = deal.dead;
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, organizationId: deal.organizationId, 'dead.at': { $ne: null } },
    { $set: { dead: null, lastActivityAt: new Date() } },
    { new: true },
  );
  if (!updated) throw new ApiError(409, 'The deal just changed — refresh and try again.');
  try { await trackDealRestored(updated); } catch (err) { console.error('[deal-desk] approval tracking failed', err); }
  await logEvent(updated, actor, 'restored', { note, deadSince: was.at, deadReason: was.reason, stage: updated.stage });
  await postSystemMessage(updated, `${actor.name} restored the deal to ${STAGE_LABELS[updated.stage as DealStage]}${note ? `. ${note}` : '.'}`);
  emitDealChanged(updated, 'restored');
  if (updated.stage === 'signed' || updated.stage === 'funded') {
    import('../services/dealDesk/vehicleSoldGuard')
      .then(({ propagateSoldFromDeal }) => propagateSoldFromDeal(updated))
      .catch((err) => console.error('[deal-desk] vehicle sold propagate failed', err));
  }
  noteCustomerStatusChange(updated, { stage: deal.stage, dead: was });
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles) }, 'Restored');
});

/* ───────────────────────── Duplicate deals ───────────────────────── */

export const closeAsDuplicate = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  assertCanCloseDuplicate(roles);
  const body = z.object({
    keepDealNumber: z.coerce.number().int().positive(),
    reason: z.string().trim().max(500).optional(),
    mergeThread: z.boolean().optional(),
  }).parse(req.body || {});
  const result = await closeDealAsDuplicate(deal, actor, body);
  ok(res, { deal: toDealDetail(result.deal), permissions: permissionsFor(result.deal, actor, roles), keepDealNumber: result.keep.dealNumber }, `Closed as duplicate of #${result.keep.dealNumber}`);
});

export const reopenDuplicate = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  assertCanCloseDuplicate(roles);
  const { note } = z.object({ note: z.string().trim().max(500).optional() }).parse(req.body || {});
  const updated = await reopenDuplicateDeal(deal, actor, note);
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles) }, 'Reopened');
});

export const lookupDealsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertCanCloseDuplicate(roles);
  const q = String(req.query.q || '');
  const exclude = String(req.query.excludeDealId || '');
  ok(res, { deals: await lookupDealsForKeep(actor.orgId, q, exclude || undefined) });
});

export const likelyDuplicatesHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isAdmin) throw new ApiError(403, 'Only an admin can list likely duplicate deals.');
  ok(res, await findLikelyDuplicates(actor.orgId));
});

export const bulkCloseDuplicatesHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isAdmin) throw new ApiError(403, 'Only an admin can bulk-close duplicate deals.');
  const body = z.object({
    pairs: z.array(z.object({
      dup: z.coerce.number().int().positive(),
      keep: z.coerce.number().int().positive(),
      reason: z.string().trim().max(500).optional(),
      mergeThread: z.boolean().optional(),
    })).max(100),
    dryRun: z.boolean().optional(),
  }).parse(req.body || {});
  const dryRun = body.dryRun !== false;
  ok(res, await bulkCloseDuplicates(actor.orgId, actor, body.pairs, dryRun));
});

export const submitDeal = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles, settings } = await loadDeal(req);
  const perms = permissionsFor(deal, actor, roles);
  if (!perms.submit) throw new ApiError(403, 'You can’t submit this deal.');
  const problems = submitProblems(deal, settings.requireDocsToSubmit);
  const missing = submitMissing(deal);
  const override = req.body?.override === true || req.body?.override === 'true';
  const overrideReason = String(req.body?.overrideReason || req.body?.reason || '').trim();
  if (problems.length) {
    if (!override) {
      await nudgeOwnerMissingInfo(deal).catch(() => undefined);
      throw new ApiError(400, `Complete these before submitting: ${problems.join(', ')}.`);
    }
    if (!perms.submitOverride) throw new ApiError(403, 'Only Deal Desk staff or a manager can override the submit gate.');
    if (overrideReason.length < 3) throw new ApiError(400, 'Say why this incomplete deal is going to the desk.');
  }
  const resubmit = deal.stage === 'needs_info';
  const overrideSet = problems.length
    ? {
        submitOverride: {
          reason: overrideReason,
          at: new Date(),
          by: { id: new Types.ObjectId(actor.id), name: actor.name },
          missing: missing.map((item) => ({ code: item.code, label: item.label })),
        },
      }
    : undefined;
  const updated = await transition(deal, 'submitted', actor, {
    action: problems.length ? 'submit_override' : resubmit ? 'resubmitted' : 'submitted',
    submitOverride: problems.length > 0,
    set: overrideSet,
    unset: resubmit ? ['needsInfoNote'] : [],
    meta: problems.length ? { overrideReason, missing: missing.map((item) => item.code) } : undefined,
    systemMessage: problems.length
      ? `${actor.name} submitted Deal #${deal.dealNumber} with an override: ${overrideReason}. Missing: ${problems.join(', ')}.`
      : resubmit
        ? `${actor.name} updated the deal and sent it back to the queue.`
        : `${actor.name} submitted Deal #${deal.dealNumber}.`,
  });
  if (!updated) throw new ApiError(409, 'Someone else just updated this deal. Refresh and try again.');
  await ensureDealLinkedToCrmLeadSafe(updated);
  const duplicateStock = await warnDuplicateStock(updated);
  if (resubmit && deal.reviewer?.id) {
    emitToUser(
      String(deal.reviewer.id),
      'deal:resubmitted',
      toDealSummary(updated, duplicateStock === undefined ? undefined : { hasDuplicateStock: duplicateStock.length > 0 }),
    );
  }
  queueAutoAdvance(updated?._id);
  ok(res, { deal: detailOf(updated, duplicateStock) }, 'Deal submitted');
});

export const pickupDeal = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  // The online sales team and Finance Managers can both pick up new deals.
  if (!roles.isReviewer && !roles.isFm) throw new ApiError(403, 'Only the online sales team or a Finance Manager can pick up deals.');
  const pickupSet: Record<string, unknown> = { reviewer: { id: new Types.ObjectId(actor.id), name: actor.name } };
  const autoFm = financeManagerIfEmpty(deal, actor);
  if (autoFm) pickupSet.financeManager = autoFm;
  const updated = await transition(deal, 'picked_up', actor, {
    set: pickupSet,
    action: 'picked_up',
    systemMessage: `${actor.name} picked up the deal.`,
  });
  if (autoFm && updated) {
    await logEvent(updated, actor, 'finance_manager_auto_assigned', { fmId: actor.id, fmName: actor.name, reason: 'picked_up' });
    await postSystemMessage(updated, `${actor.name} was assigned as Finance Manager when the deal was picked up.`);
    await startFmClock(updated);
  }
  ok(res, { deal: toDealDetail(updated) }, 'Deal picked up');
});

export const returnToQueue = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!isDeskFor(deal, actor, roles)) throw new ApiError(403, 'Only the online sales team or the person working this deal can do this.');
  const updated = await transition(deal, 'submitted', actor, {
    unset: ['reviewer'],
    action: 'returned_to_queue',
    systemMessage: `${actor.name} put the deal back in the queue.`,
  });
  ok(res, { deal: toDealDetail(updated) }, 'Returned to queue');
});

export const analyzeDealHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!isDeskFor(deal, actor, roles)) throw new ApiError(403, 'Only the online sales team or the person working this deal can do this.');
  try {
    const preview = previewBuilderRun(deal);
    const updated = await startAnalysis(String(deal._id), actor);
    if (updated) await noteFmAction(updated, 'deal_builder');
    ok(res, { deal: toDealDetail(updated), missing: preview.missing, assumptions: preview.assumptions }, 'Deal Builder started', 202);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const { builderFatalMessage } = await import('../services/dealDesk/builderRun');
    throw new ApiError(503, builderFatalMessage(err).message);
  }
});

export const requestInfo = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!isDeskFor(deal, actor, roles)) throw new ApiError(403, 'Only the online sales team or the person working this deal can do this.');
  const note = z.object({ note: z.string().trim().min(3).max(1000) }).parse(req.body || {}).note;
  const updated = await transition(deal, 'needs_info', actor, {
    set: { needsInfoNote: note },
    action: 'needs_info',
    meta: { note },
    systemMessage: `${actor.name} needs more info: ${note}`,
  });
  if (deal.salesperson?.id) emitToUser(String(deal.salesperson.id), 'deal:needs_info', { deal: toDealSummary(updated), note });
  if (updated) await noteFmAction(updated, 'documents_request');
  ok(res, { deal: toDealDetail(updated) }, 'Sent back to salesperson');
});

export const approveDeal = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles, settings } = await loadDeal(req);
  if (!isDeskFor(deal, actor, roles)) throw new ApiError(403, 'Only the online sales team or the person working this deal can do this.');
  const { override, note } = z.object({ override: z.boolean().optional(), note: z.string().max(500).optional() }).parse(req.body || {});
  if (hasBlockingFlags(deal.analysis?.flags as any)) {
    if (!override) throw new ApiError(400, 'This deal has blocking issues. Fix them, or a manager can approve with override.');
    assertManager(roles);
  }
  const manual = (settings.assignmentMode || 'manual') === 'manual';
  const updated = await transition(deal, 'ready_for_fi', actor, {
    set: { offer: { round: 1 }, escalatedAt: null },
    action: 'approved',
    meta: { override: !!override, note },
    systemMessage: `${actor.name} approved the deal for F&I${override ? ' (manager override)' : ''}. ${manual ? 'Ready for a Finance Manager to claim.' : 'Finding a Finance Manager…'}`,
  });
  if (updated && manual) {
    // The person who built the deal keeps it if they are a Finance Manager themselves.
    if (roles.isFm) {
      try {
        await claimDeal(String(deal._id), actor, { isManager: roles.isManager });
      } catch {
        await announceReadyForFi(updated); // over their limit — leave it for someone else to claim
      }
    } else await announceReadyForFi(updated);
  } else if (updated) await offerNext(updated._id as Types.ObjectId);
  const fresh = await DealDeskDeal.findById(deal._id);
  ok(res, { deal: toDealDetail(fresh) }, 'Approved for F&I');
});

export const claimHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).claim) throw new ApiError(403, 'Only Finance Managers can claim deals.');
  await claimDeal(String(deal._id), actor, { isManager: roles.isManager });
  const fresh = await DealDeskDeal.findById(deal._id);
  ok(res, { deal: toDealDetail(fresh), permissions: permissionsFor(fresh, actor, roles) }, 'Deal claimed — it’s yours');
});

export const takeSalespersonHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Deal not found');
  const existing = await DealDeskDeal.findOne({ _id: id, organizationId: new Types.ObjectId(actor.orgId) });
  if (!existing) throw new ApiError(404, 'Deal not found');
  await assertCanView(actor, roles, existing);
  const deal = await takeDealSalesperson(actor, id);
  ok(res, { deal: toDealDetail(deal), permissions: permissionsFor(deal, actor, roles) }, 'Deal claimed — it’s yours');
});

export const acceptOfferHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadDeal(req);
  const updated = await acceptOffer(String(deal._id), actor);
  if (updated) await startFmClock(updated);
  ok(res, { deal: toDealDetail(updated) }, 'Deal accepted');
});

export const declineOfferHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadDeal(req);
  await declineOffer(String(deal._id), actor);
  const fresh = await DealDeskDeal.findById(deal._id);
  ok(res, { deal: toDealDetail(fresh) }, 'Passed to the next Finance Manager');
});

export const releaseHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).release) throw new ApiError(403, 'You can’t release this deal.');
  const reason = z.object({ reason: z.string().max(500).optional() }).parse(req.body || {}).reason;
  await releaseDeal(String(deal._id), actor, reason);
  const fresh = await DealDeskDeal.findById(deal._id);
  ok(res, { deal: toDealDetail(fresh) }, 'Released to the F&I queue');
});

export const changeStage = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  const body = z
    .object({
      to: z.string().trim().min(1),
      reason: z.string().max(500).optional(),
      dcDealNumber: z.union([z.string(), z.number()]).optional(),
      dcDealId: z.union([z.string(), z.number()]).optional(),
      fmConfirmed: z.union([z.boolean(), z.string()]).optional(),
      confirmedFmId: z.string().trim().max(40).optional(),
    })
    .parse(req.body || {});
  const to = body.to as DealStage;
  const reason = body.reason;
  const perms = permissionsFor(deal, actor, roles);
  const parked = isFollowUpStage(deal.stage);
  const leavingFollowUp = parked && to !== FOLLOW_UP_STAGE;

  if (to === FOLLOW_UP_STAGE) {
    if (!perms.followUp) throw new ApiError(403, 'You can’t make that change.');
  } else if (leavingFollowUp) {
    if (!canLeaveFollowUpTo(deal.followUpFromStatus, to)) {
      throw new ApiError(409, `This deal can't move from Follow Up to "${STAGE_LABELS[to] || to}".`);
    }
    if (to === 'signed' && !perms.markSigned) throw new ApiError(403, 'You can’t make that change.');
    if (to === 'funded' && !perms.markFunded) throw new ApiError(403, 'You can’t make that change.');
    if (to === 'cancelled' && !perms.cancel) throw new ApiError(403, 'You can’t make that change.');
  } else {
    const allowed =
      (to === 'signed' && perms.markSigned) ||
      (to === 'funded' && perms.markFunded) ||
      (to === 'cancelled' && perms.cancel) ||
      (to === 'structured' && perms.backToStructured);
    if (!allowed) throw new ApiError(403, 'You can’t make that change.');
  }
  if (to === 'cancelled' && !reason) throw new ApiError(400, 'Add a reason for cancelling.');

  const signedSet: Record<string, unknown> = {};
  let dcDealNumber: number | undefined;
  const fmConfirmed = to === 'signed' ? assertSignedConfirmed(body.fmConfirmed) : false;
  let confirmedFm: { id: unknown; name: string } | null = null;
  let confirmation: SignedConfirmationRecord | null = null;
  if (to === 'signed') {
    // Back to Signed can reuse the DealersCloud number already stored on the deal.
    dcDealNumber = parseDcDealNumber(body.dcDealNumber ?? body.dcDealId ?? deal.dcDealNumber ?? deal.externalRefs?.dealersCloud?.dealId);
    signedSet.dcDealNumber = dcDealNumber;
    signedSet['externalRefs.dealersCloud.dealId'] = String(dcDealNumber);
    if (deal.dcHandoff) signedSet['dcHandoff.dcDealId'] = String(dcDealNumber);
    // FM confirmation from the Mark signed dialog. Optional on the wire so an
    // older page can still sign; an explicit "not confirmed" is refused.
    if (fmConfirmed) {
      confirmedFm = deal.financeManager?.id ? { id: deal.financeManager.id, name: deal.financeManager.name || '' } : null;
      const pickedId = body.confirmedFmId && /^[a-f0-9]{24}$/i.test(body.confirmedFmId) ? body.confirmedFmId : '';
      if (body.confirmedFmId && !pickedId) throw new ApiError(400, SIGNED_CONFIRM_FM_MESSAGE);
      if (pickedId && pickedId !== String(deal.financeManager?.id || '')) {
        const picked: any = await CrmUser.findOne({ _id: pickedId, organizationId: { $in: orgIdVariants(actor.orgId) }, isActive: { $ne: false } })
          .select('fullName email')
          .lean();
        if (!picked) throw new ApiError(400, SIGNED_CONFIRM_FM_MESSAGE);
        confirmedFm = { id: picked._id, name: picked.fullName || picked.email || 'User' };
        // Only fills an empty FM. An assigned FM is never changed from this dialog.
        if (!deal.financeManager?.id) signedSet.financeManager = { id: picked._id, name: confirmedFm.name };
      }
      // No FM yet and none picked: Signed assigns the acting user when their role can be an FM.
      if (!confirmedFm && canBeFinanceManager(roles)) confirmedFm = { id: actor.id, name: actor.name };
      confirmation = buildSignedConfirmation({ actor, financeManager: confirmedFm });
      signedSet.signedConfirmation = confirmation;
    } else if (deal.signedConfirmation) {
      // Signed again from an older page: don't keep a confirmation from an earlier signing.
      signedSet.signedConfirmation = null;
    }
  }

  const liveFrom = parked ? String(deal.followUpFromStatus || '') : deal.stage;
  const wasInFi = liveFrom === 'in_fi' || liveFrom === 'working';
  const wasOffered = liveFrom === 'offered' ? String(deal.offer?.fmId || '') : '';
  const messages: Record<string, string> = {
    follow_up: `${actor.name} moved the deal to Follow Up.`,
    signed: `${actor.name} marked the deal signed${dcDealNumber != null ? ` (DealersCloud #${dcDealNumber})` : ''}.${signedConfirmationSentence(confirmation)}`,
    funded: `${actor.name} marked the deal funded.`,
    cancelled: `${actor.name} cancelled the deal: ${reason}`,
    structured: `${actor.name} pulled the deal back from the F&I queue.`,
  };
  const updated = await transition(deal, to, actor, {
    force: to === 'signed' || leavingFollowUp,
    set: to === 'cancelled' ? { cancelReason: reason, offer: { round: 1 } } : to === 'structured' ? { offer: { round: 1 }, escalatedAt: null } : signedSet,
    action: to === FOLLOW_UP_STAGE ? 'follow_up' : leavingFollowUp && to === deal.followUpFromStatus ? 'follow_up_returned' : to,
    meta: { reason, from: deal.stage, ...(deal.followUpFromStatus ? { followUpFromStatus: deal.followUpFromStatus } : {}), ...(dcDealNumber != null ? { dcDealNumber } : {}), ...signedConfirmationMeta(confirmation) },
    systemMessage: messages[to] || `${actor.name} moved the deal to “${STAGE_LABELS[to] || to}”.`,
  });
  if (wasInFi && (to === 'signed' || to === 'cancelled')) await onLeaveFi(deal);
  if (wasOffered && to !== FOLLOW_UP_STAGE) emitToUser(wasOffered, 'offer:cleared', { dealId: String(deal._id), reason: 'withdrawn' });
  let warning: string | null = null;
  let warnings: { code: string; message: string }[] = [];
  if (to === 'signed' && updated) {
    const { signedVehicleSoftWarning } = await import('../services/dealDesk/vehicleSoldGuard');
    warning = await signedVehicleSoftWarning(updated);
    const cashWarnings = await loadCashDealWarnings(updated);
    warnings = cashWarnings.map((row) => ({ code: row.code, message: row.message }));
    if (!warning && cashWarnings[0]) warning = cashWarnings[0].message;
    else if (warning && cashWarnings.length) warning = [warning, ...cashWarnings.map((row) => row.message)].join(' ');
    (updated as any).cashDealWarnings = cashWarnings;
    await attachDcMismatchWarning(updated);
    const mismatch = (updated as any).dcMismatchWarning;
    if (mismatch?.message) {
      warnings = [...warnings, { code: 'dc_mismatch', message: mismatch.message }];
      warning = warning ? `${warning} ${mismatch.message}` : mismatch.message;
    }
  }
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles), ...(warning ? { warning } : {}), ...(warnings.length ? { warnings } : {}) }, 'Deal updated');
});

export const dcMatchDebugHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, roles } = await loadDeal(req);
  const grok = await userCanToggleGrok((req as any).crmUser);
  if (!roles.isAdmin && !grok) throw new ApiError(403, 'Only an admin can read the DealersCloud match diagnostic.');
  ok(res, await debugDcMatch(deal));
});

async function requireFmClockAdmin(req: Request) {
  const loaded = await loadDeal(req);
  const grok = await userCanToggleGrok((req as any).crmUser);
  if (!loaded.roles.isAdmin && !grok) throw new ApiError(403, 'Only an admin can use the FM clock test tools.');
  return loaded;
}

export const getFmClockHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal } = await requireFmClockAdmin(req);
  const fresh = await evaluateDealClock(deal);
  ok(res, { clock: publicFmClock(fresh), stored: fresh?.fmClock || null });
});

export const testExpireFmClockHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal } = await requireFmClockAdmin(req);
  const body = (req.body || {}) as { reset?: boolean; revert?: boolean };
  if (body.revert && deal.fmClock?.previousFmId) {
    await DealDeskDeal.updateOne(
      { _id: deal._id },
      { $set: { financeManager: { id: deal.fmClock.previousFmId, name: deal.fmClock.previousFmName || '' }, 'fmClock.forceExpiredAt': null } },
    );
  } else if (body.reset) {
    await DealDeskDeal.updateOne({ _id: deal._id }, { $unset: { fmClock: 1 } });
    const cleared = await DealDeskDeal.findById(deal._id);
    if (cleared) await startFmClock(cleared);
  } else {
    if (!deal.fmClock?.deadlineAt) await startFmClock(deal);
    await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { 'fmClock.deadlineAt': new Date(), 'fmClock.forceExpiredAt': new Date() } });
  }
  const fresh = await DealDeskDeal.findById(deal._id);
  ok(res, { clock: publicFmClock(fresh), stored: fresh?.fmClock || null }, body.revert ? 'Assignment reverted' : body.reset ? 'Clock reset' : 'Clock expired for this deal');
});

export const fmClockScoreboardHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await contextFromRequest(req);
  ok(res, await fmClockScoreboard(actor.orgId));
});

export const createFmClockTestDealHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const grok = await userCanToggleGrok((req as any).crmUser);
  if (!roles.isAdmin && !grok) throw new ApiError(403, 'Only an admin can create the FM clock test deal.');
  const fmId = z.object({ fmId: z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid FM') }).parse(req.body || {}).fmId;
  const fm: any = await CrmUser.findOne({ _id: fmId, organizationId: { $in: orgIdVariants(actor.orgId) } }).select('fullName').lean();
  if (!fm) throw new ApiError(400, 'That Finance Manager is not in this organization.');
  const now = new Date();
  const deal = await DealDeskDeal.create({
    organizationId: new Types.ObjectId(actor.orgId),
    dealNumber: await nextDealNumber(actor.orgId),
    source: 'supra',
    stage: 'working',
    stageEnteredAt: now,
    stageHistory: [{ stage: 'working', enteredAt: now, actorId: new Types.ObjectId(actor.id), actorName: actor.name }],
    customer: { firstName: 'TEST', lastName: 'FM CLOCK' },
    financeManager: { id: fm._id, name: fm.fullName || 'Finance Manager' },
    createdBy: { id: new Types.ObjectId(actor.id), name: actor.name },
    lastActivityAt: now,
    fmClockTest: true,
  });
  await startFmClock(deal, now);
  await logEvent(deal, actor, 'assigned_fm', { fmId, fmName: fm.fullName, reason: 'fm_clock_test' });
  const fresh = await DealDeskDeal.findById(deal._id);
  ok(res, { deal: toDealDetail(fresh) }, 'TEST FM CLOCK deal created', 201);
});

export const restoreFmClockHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const grok = await userCanToggleGrok((req as any).crmUser);
  if (!roles.isAdmin && !grok) throw new ApiError(403, 'Only an admin can restore FM clock reassignments.');
  const body = z.object({
    since: z.string().datetime(),
    dryRun: z.boolean(),
    keep: z.array(z.union([z.number(), z.string()])).default([]),
  }).parse(req.body || {});
  const deals = await restoreFmClockMoves({
    orgId: actor.orgId,
    since: new Date(body.since),
    dryRun: body.dryRun,
    keep: body.keep,
    actor,
  });
  ok(res, { dryRun: body.dryRun, deals }, body.dryRun ? 'FM clock restore dry run' : 'FM clock reassignments restored');
});

export const deleteFmClockTestDealHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const grok = await userCanToggleGrok((req as any).crmUser);
  if (!roles.isAdmin && !grok) throw new ApiError(403, 'Only an admin can delete the FM clock test deal.');
  const deal: any = await DealDeskDeal.findOne({ _id: req.params.id, organizationId: new Types.ObjectId(actor.orgId) });
  if (!deal) throw new ApiError(404, 'Deal not found');
  const testName = String(deal.customer?.firstName || '') === 'TEST' && String(deal.customer?.lastName || '') === 'FM CLOCK';
  if (!deal.fmClockTest && !testName) throw new ApiError(400, 'Only a TEST FM CLOCK deal can be deleted here.');
  await DealDeskDeal.deleteOne({ _id: deal._id });
  ok(res, { deleted: true, id: String(deal._id) }, 'TEST FM CLOCK deal deleted');
});

export const releaseHeldCarHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).releaseHeldCar) throw new ApiError(403, 'You can’t release this car.');
  const fresh = await releaseHeldCar(deal, actor);
  ok(res, { deal: toDealDetail(fresh), permissions: permissionsFor(fresh, actor, roles) }, 'Held car released');
});

/** Desk reviewers, managers, and admins can move a deal to an earlier stage. */
export const moveStageBack = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!canMoveDealBack(roles)) throw new ApiError(403, 'Only a desk reviewer, manager, or admin can move a deal back.');
  const { reason, to } = z
    .object({
      reason: z.string().trim().min(3, 'Say why this deal is moving back.').max(500),
      to: z.string().trim().optional(),
    })
    .parse(req.body || {});
  const from = deal.stage as DealStage;
  const target = resolveMoveBackTarget(deal, to);
  const now = new Date();
  const set: Record<string, unknown> = {
    'autoAdvance.manualMoveBack': manualMoveBackRecord({ from, to: target, reason, actor, deal, at: now }),
  };
  const unset: string[] = [];
  let push: Record<string, unknown> | undefined;
  const offerHolder = from === 'offered' ? String(deal.offer?.fmId || '') : '';
  if (from === 'picked_up' && target === 'submitted') unset.push('reviewer');
  if (['ready_for_fi', 'offered', 'working', 'in_fi'].includes(from)) Object.assign(set, { offer: { round: 1 }, escalatedAt: null });
  if (from === 'offered' && offerHolder) {
    push = { offerAttempts: { fmId: new Types.ObjectId(offerHolder), fmName: deal.offer?.fmName, offeredAt: deal.offer?.offeredAt, outcome: 'withdrawn', at: now, round: deal.offer?.round || 1 } };
  }
  const updated = await transition(deal, target, actor, {
    force: true,
    set,
    unset,
    push,
    action: 'stepped_back',
    meta: { reason, from, to: target },
    systemMessage: `${actor.name} moved the deal back to “${STAGE_LABELS[target]}”: ${reason}`,
  });
  if (from === 'signed') await reattachFm(deal);
  if (offerHolder) emitToUser(offerHolder, 'offer:cleared', { dealId: String(deal._id), reason: 'withdrawn' });
  queueAutoAdvance(updated?._id);
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles) }, `Moved back to ${STAGE_LABELS[target]}`);
});

/**
 * Admin undo: a deal marked Funded by mistake goes back to Signed.
 * Funded is otherwise final, so this is admin-only, needs a reason, and is
 * written to the deal's history and thread.
 */
export const undoFunded = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  const { reason } = z.object({ reason: z.string().trim().min(3, 'Say why it’s being undone.').max(500) }).parse(req.body || {});
  if (deal.stage !== 'funded') throw new ApiError(409, 'Only a funded deal can be undone.');
  if (!permissionsFor(deal, actor, roles).undoFunded) throw new ApiError(403, 'Only an admin can undo Funded.');
  const updated = await transition(deal, 'signed', actor, {
    force: true,
    // also clears a "closed as sold/declined" marker, if your build has one
    unset: ['timestamps.fundedAt', 'closedAs'],
    action: 'funded_undone',
    meta: { reason },
    systemMessage: `${actor.name} (admin) undid Funded — the deal is back to Signed. Reason: ${reason}`,
  });
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles) }, 'Back to Signed');
});

export const revealSsn = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).revealSsn) throw new ApiError(403, 'Not allowed');
  try {
    await ensurePiiKeysReady();
  } catch {
    throw new ApiError(404, 'Only the last 4 digits are on file.');
  }
  const withSecret: any = await DealDeskDeal.findById(deal._id).select('+creditApp.ssnEncrypted').lean();
  const stored = withSecret?.creditApp?.ssnEncrypted;
  const ssn = decryptPii(stored);
  if (ssn && piiNeedsReencrypt(stored)) {
    const next = reencryptPii(stored);
    if (next) {
      try {
        await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { 'creditApp.ssnEncrypted': next } });
      } catch {
        // Reveal still succeeds if the lazy rewrite fails.
      }
    }
  }
  await logEvent(deal, actor, 'ssn_revealed');
  if (!ssn) throw new ApiError(404, 'Only the last 4 digits are on file.');
  res.setHeader('Cache-Control', 'no-store');
  ok(res, { ssn: `${ssn.slice(0, 3)}-${ssn.slice(3, 5)}-${ssn.slice(5)}` }, 'Revealed — this view was logged');
});

/* ───────────────────────── documents ───────────────────────── */

export const uploadDocument = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).uploadDocs) throw new ApiError(403, 'You can’t add documents to this deal.');
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) throw new ApiError(400, 'Choose a file to upload.');
  const kind = String(req.body?.kind || 'other');
  if (!(DOCUMENT_KINDS as readonly string[]).includes(kind)) throw new ApiError(400, 'Unknown document type.');

  let key: string;
  try {
    key = await putDealFile(actor.orgId, String(deal._id), file);
  } catch (err: any) {
    console.error('[deal-desk] document upload failed', err?.message);
    throw new ApiError(503, 'Couldn’t save the document to storage. Please try again in a moment.');
  }
  deal.documents.push({
    kind: kind as any,
    name: file.originalname.slice(0, 200),
    key,
    mime: file.mimetype,
    size: file.size,
    uploadedBy: { id: new Types.ObjectId(actor.id), name: actor.name },
    uploadedAt: new Date(),
  } as any);
  deal.lastActivityAt = new Date();
  await deal.save();
  await logEvent(deal, actor, 'document_uploaded', { kind, name: file.originalname });
  const noted = (await refreshStoredFundingNotes(String(deal._id)).catch(() => null)) || deal;
  emitDealChanged(noted, 'document_uploaded');
  queueAutoAdvance(noted._id);
  ok(res, { deal: toDealDetail(noted) }, 'Document uploaded', 201);
});

export const getDocument = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadDeal(req);
  const doc: any = deal.documents.id(String(req.params.docId));
  if (!doc) throw new ApiError(404, 'Document not found');
  const file = await getDealFileStream(doc.key);
  if (!file) throw new ApiError(404, 'This document is missing from storage.');
  const { stream } = file;
  await logEvent(deal, actor, 'document_viewed', { docId: String(doc._id), kind: doc.kind });
  // storage.service guesses image/jpeg for private files — the type saved at upload is exact
  res.setHeader('Content-Type', doc.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(doc.name)}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  stream.on('error', () => res.destroy());
  stream.pipe(res);
});

export const deleteDocument = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  const doc: any = deal.documents.id(String(req.params.docId));
  if (!doc) throw new ApiError(404, 'Document not found');
  const isUploader = String(doc.uploadedBy?.id) === actor.id;
  if (!(roles.isReviewer || (isUploader && EDITABLE_BY_SALES.includes(effectiveDealStage(deal) as DealStage)))) throw new ApiError(403, 'You can’t remove this document.');
  const key = doc.key;
  doc.deleteOne();
  await deal.save();
  deleteDealFile(key).catch(() => {});
  await logEvent(deal, actor, 'document_deleted', { kind: doc.kind, name: doc.name });
  const noted = (await refreshStoredFundingNotes(String(deal._id)).catch(() => null)) || deal;
  emitDealChanged(noted, 'document_deleted');
  queueAutoAdvance(noted._id);
  ok(res, { deal: toDealDetail(noted) }, 'Document removed');
});

/* ───────────────────────── delete draft ───────────────────────── */

export const deleteDraftDeal = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (deal.stage !== 'draft') throw new ApiError(409, 'Only drafts can be deleted. Cancel the deal instead.');
  if (!permissionsFor(deal, actor, roles).deleteDraft) throw new ApiError(403, 'Only the person who started this draft or a manager can delete it.');
  // Guard against a submit racing the delete: only remove it if it is still a draft.
  const removed = await DealDeskDeal.findOneAndDelete({ _id: deal._id, stage: 'draft' });
  if (!removed) throw new ApiError(409, 'This deal was just submitted — refresh and cancel it instead.');
  const keys = (deal.documents || []).map((d: any) => d.key).filter(Boolean);
  for (const key of keys) deleteDealFile(key).catch(() => {});
  await DealDeskMessage.deleteMany({ dealId: deal._id }).catch(() => {});
  await logEvent(deal, actor, 'draft_deleted', { dealNumber: deal.dealNumber, documents: keys.length });
  const payload = { dealId: String(deal._id), dealNumber: deal.dealNumber };
  emitToStaff(String(deal.organizationId), 'deal:removed', payload);
  for (const uid of new Set([deal.salesperson?.id, deal.createdBy?.id].filter(Boolean).map(String))) emitToUser(uid, 'deal:removed', payload);
  ok(res, payload, 'Draft deleted');
});

/* ───────────────────────── thread ───────────────────────── */

export const listMessages = asyncHandler(async (req: Request, res: Response) => {
  const { deal } = await loadDeal(req);
  const before = req.query.before ? new Date(String(req.query.before)) : null;
  const msgs = await DealDeskMessage.find({ dealId: deal._id, ...(before ? { createdAt: { $lt: before } } : {}) })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  ok(res, { messages: msgs.reverse().map(toMessageDTO) });
});

export const postMessage = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor } = await loadDeal(req);
  // Mentions are optional. A bad or missing list must not reject the message;
  // the body is the only required field, same as before.
  const raw = (req.body || {}) as { mentions?: unknown };
  const { body } = z.object({ body: z.string().trim().min(1).max(2000) }).parse(req.body || {});
  const msg = await DealDeskMessage.create({
    organizationId: deal.organizationId,
    dealId: deal._id,
    kind: 'user',
    authorId: new Types.ObjectId(actor.id),
    authorName: actor.name,
    body,
  });
  await DealDeskDeal.updateOne({ _id: deal._id }, { $set: { lastActivityAt: new Date() } });
  if (String(deal.financeManager?.id || '') === actor.id) {
    const call = /\b(called|call|voicemail|left a message)\b/i.test(body);
    await noteFmAction(deal, call ? 'logged_call' : 'next_step');
  }
  emitDealMessage(msg);
  queueAutoAdvance(deal._id);
  // ping the other people on the deal who may not have it open
  const notify = new Set([deal.salesperson?.id, deal.reviewer?.id, deal.financeManager?.id].filter(Boolean).map(String));
  notify.delete(actor.id);
  for (const uid of notify) emitToUser(uid, 'deal:mention', { dealId: String(deal._id), dealNumber: deal.dealNumber, from: actor.name, preview: body.slice(0, 120) });
  // Loaded after the message is saved. Import and delivery failures stay off
  // this request so the thread post still returns.
  void import('../services/dealDesk/mentionPush')
    .then(({ notifyDealDeskMentions }) => notifyDealDeskMentions({
      deal,
      actor,
      body,
      mentions: raw.mentions,
    }))
    .catch((err) => console.error('[deal-desk] mention push failed', err?.message || err));
  ok(res, { message: toMessageDTO(msg) }, 'Sent', 201);
});

/* ───────────────────────── queue metrics ───────────────────────── */

export const getMetrics = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  const range = (['today', '7d', '30d', '90d'].includes(String(req.query.range)) ? req.query.range : '7d') as MetricsRange;
  const tz = Number(req.query.tzOffset);
  const metrics = await getQueueMetrics(actor.orgId, range, roles.isStaff ? {} : { onlySalespersonId: actor.id }, Number.isFinite(tz) ? tz : 0);
  ok(res, metrics);
});

/* ───────────────────────── finance managers ───────────────────────── */

export const getPresence = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await contextFromRequest(req);
  ok(res, { presence: await listPresence(actor.orgId) });
});

export const updateAvailability = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isFm) throw new ApiError(403, 'Only Finance Managers set availability.');
  const { available } = z.object({ available: z.boolean() }).parse(req.body || {});
  const p = await setAvailability(actor, available);
  ok(res, { available: p.available, activeDealCount: p.activeDealCount }, available ? 'You’re available for deals' : 'You’re off the rotation');
});

/* ───────────────────────── settings ───────────────────────── */

const idList = z.array(z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid id')).max(200);

const settingsSchema = z
  .object({
    reviewerIds: idList,
    financeManagerIds: idList,
    managerIds: idList,
    acceptWindowSeconds: z.number().int().min(60).max(1800),
    maxRoundsBeforeEscalation: z.number().int().min(1).max(5),
    maxActiveDealsPerFm: z.number().int().min(1).max(20),
    slaMinutes: z.record(z.string(), z.number().min(1).max(10080)),
    defaultTaxRate: z.number().min(0).max(20),
    defaultDocFee: z.number().min(0).max(5000),
    dealerTaxCity: z.string().trim().min(2).max(80).optional(),
    maxRateMarkup: z.number().min(0).max(5),
    aiEnabled: z.boolean(),
    requireDocsToSubmit: z.boolean(),
    assignmentMode: z.enum(['manual', 'auto']),
    showLiveEstimate: z.boolean(),
    showDeskOwner: z.boolean(),
    dealershipState: z.string().trim().min(2).max(32),
    fmClockHours: z.object({
      timezone: z.string().trim().min(3).max(64),
      days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
      start: z.string().regex(/^\d{2}:\d{2}$/),
      end: z.string().regex(/^\d{2}:\d{2}$/),
    }),
    fmClockGoLiveAt: z.string().datetime(),
    fmClockExistingGraceMinutes: z.number().int().min(1).max(240),
    fmClockIgnoredUserIds: idList,
    fmClockAutoReassign: z.boolean(),
    lenderRuleApproverRoles: z.array(z.enum(['employee', 'manager', 'admin'])).max(3),
    lenderRuleApproverIds: idList,
    lenderRuleStaleDays: z.number().int().min(1).max(3650),
    widget: z
      .object({
        enabled: z.boolean(),
        allowedOrigins: z.array(z.string().url().max(200)).max(20),
        depositAmount: z.number().min(0).max(10000),
        headline: z.string().max(120),
        accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      })
      .partial(),
  })
  .partial();

export const getSettingsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { settings, roles } = await contextFromRequest(req);
  if (!roles.isStaff) throw new ApiError(403, 'Not allowed');
  const s: any = settings.toObject ? settings.toObject() : settings;
  const org: any = await Organization.findById(settings.organizationId).select('slug name').lean();
  ok(res, {
    ...s,
    orgKey: org?.slug || '',
    dealerName: org?.name || '',
    fmClockHours: s.fmClockHours || { timezone: 'America/Denver', days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '19:30' },
    fmClockGoLiveAt: s.fmClockGoLiveAt || null,
    fmClockExistingGraceMinutes: s.fmClockExistingGraceMinutes || 15,
    fmClockIgnoredUserIds: (s.fmClockIgnoredUserIds || []).map(String),
    fmClockAutoReassign: s.fmClockAutoReassign !== false,
    reviewerIds: (s.reviewerIds || []).map(String),
    financeManagerIds: (s.financeManagerIds || []).map(String),
    managerIds: (s.managerIds || []).map(String),
    slaMinutes: slaFor(settings),
  });
});

export const updateSettingsHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertAdmin(roles);
  const body = settingsSchema.parse(req.body || {});
  const org = new Types.ObjectId(actor.orgId);

  const allIds = [...(body.reviewerIds || []), ...(body.financeManagerIds || []), ...(body.managerIds || [])];
  const people: any[] = allIds.length
    ? await CrmUser.find({ _id: { $in: allIds }, organizationId: org }).select('fullName').lean()
    : [];
  const known = new Set(people.map((p) => String(p._id)));
  const unknown = allIds.filter((id) => !known.has(id));
  if (unknown.length) throw new ApiError(400, 'One of the selected people is not in this organization. Refresh and try again.');

  const $set: Record<string, unknown> = { updatedBy: new Types.ObjectId(actor.id) };
  for (const [k, v] of Object.entries(body)) {
    if (k === 'widget' && v) for (const [wk, wv] of Object.entries(v)) $set[`widget.${wk}`] = wv;
    else if (k.endsWith('Ids')) $set[k] = (v as string[]).map((id) => new Types.ObjectId(id));
    else $set[k] = v;
  }
  const saved = await DealDeskSettings.findOneAndUpdate({ organizationId: org }, { $set }, { upsert: true, new: true, setDefaultsOnInsert: true });
  invalidateSettings(actor.orgId);

  if (body.financeManagerIds) {
    const names = new Map(people.map((p) => [String(p._id), p.fullName]));
    await Promise.all(
      body.financeManagerIds.map((id) =>
        DealDeskFmPresence.updateOne({ organizationId: org, userId: new Types.ObjectId(id) }, { $set: { name: names.get(id) || '' } }, { upsert: true }),
      ),
    );
    await emitPresence(actor.orgId);
  }
  emitToStaff(actor.orgId, 'settings:changed', {});
  for (const id of allIds) emitToUser(id, 'settings:changed', {});
  ok(res, saved, 'Deal Desk settings saved');
});

export const listPeople = asyncHandler(async (req: Request, res: Response) => {
  // everyone can list teammates — the dashboard's member filter needs it
  const { actor } = await contextFromRequest(req);
  const people = await CrmUser.find({ organizationId: actor.orgId, isActive: true, isSystem: { $ne: true } })
    .select('fullName email role avatar department')
    .sort({ fullName: 1 })
    .limit(1000)
    .lean();
  ok(res, { people: (people as any[]).map((p) => ({ id: String(p._id), name: p.fullName, email: p.email, role: p.role, avatar: p.avatar, department: p.department })) });
});

/* ───────────────────────── lender matrix ───────────────────────── */

const lenderSchema = z.object({
  name: z.string().trim().min(2).max(120),
  type: z.enum(['bank', 'credit_union', 'captive', 'subprime', 'other']).default('bank'),
  active: z.boolean().default(true),
  minScore: num,
  maxLtv: num,
  maxDti: num,
  maxPti: num,
  maxTerm: num,
  minAmount: num,
  maxAmount: num,
  maxMileage: num,
  maxVehicleAge: num,
  rateTiers: z.array(z.object({ minScore: z.number().min(0).max(900), rate: z.number().min(0).max(40) })).max(15).default([]),
  notes: z.union([z.string().max(1000), z.array(z.string().max(400)).max(30)]).optional(),
  /* rate-sheet program fields (see services/dealDesk/lenderTypes.ts) */
  effectiveDate: str(30),
  scoreModel: str(120),
  estimateOnly: bool,
  minYear: num,
  minTerm: num,
  minIncome: num,
  maxOtdLtv: num,
  maxRate: num,
  processingFee: num,
  flatMax: num,
  flatMinAmount: num,
  tiers: z.array(z.record(z.string(), z.any())).max(40).optional(),
  rateAdds: z.array(z.record(z.string(), z.any())).max(40).optional(),
  ltvOverageAdds: z.array(z.record(z.string(), z.any())).max(20).optional(),
  termMileageCaps: z.array(z.record(z.string(), z.any())).max(20).optional(),
  flats: z.array(z.record(z.string(), z.any())).max(20).optional(),
  states: z.array(z.string().max(4)).max(60).optional(),
  valuation: str(300),
  contact: z.object({ phone: str(120), email: str(160), rep: str(160) }).partial().optional(),
  lienholder: str(300),
});

export const listLenders = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  if (!roles.isStaff) throw new ApiError(403, 'Not allowed');
  const lenders = await DealDeskLender.find({ organizationId: actor.orgId }).sort({ active: -1, name: 1 }).lean();
  ok(res, { lenders: lenders.map((l: any) => ({ ...l, id: String(l._id) })) });
});

export const createLender = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertAdmin(roles);
  const body = lenderSchema.parse(req.body || {});
  const lender = await DealDeskLender.create({ ...body, organizationId: new Types.ObjectId(actor.orgId) });
  guideCache.delete(actor.orgId);
  ok(res, { lender: { ...lender.toObject(), id: String(lender._id) } }, 'Lender added', 201);
});

export const updateLender = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertAdmin(roles);
  if (!mongoose.isValidObjectId(String(req.params.lenderId))) throw new ApiError(404, 'Lender not found');
  const body = lenderSchema.partial().parse(req.body || {});
  const lender = await DealDeskLender.findOneAndUpdate({ _id: String(req.params.lenderId), organizationId: actor.orgId }, { $set: { ...body, manualEditedAt: new Date() } }, { new: true });
  if (!lender) throw new ApiError(404, 'Lender not found');
  guideCache.delete(actor.orgId);
  ok(res, { lender: { ...lender.toObject(), id: String(lender._id) } }, 'Lender updated');
});

export const deleteLender = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertAdmin(roles);
  const r = await DealDeskLender.deleteOne({ _id: String(req.params.lenderId), organizationId: actor.orgId });
  if (!r.deletedCount) throw new ApiError(404, 'Lender not found');
  await DealDeskLenderRule.deleteMany({ organizationId: actor.orgId, lenderId: String(req.params.lenderId) });
  await DealDeskLenderNote.deleteMany({ organizationId: actor.orgId, lenderId: String(req.params.lenderId) });
  guideCache.delete(actor.orgId);
  ok(res, null, 'Lender removed');
});

/** Load (or refresh) the Action Auto partner lenders from their rate sheets. */
export const importPartnerLenders = asyncHandler(async (req: Request, res: Response) => {
  const { actor, roles } = await contextFromRequest(req);
  assertAdmin(roles);
  const orgId = new Types.ObjectId(actor.orgId);
  const { syncPartnerLendersForOrg } = await import('../services/dealDesk/partnerLenderSync');
  const synced = await syncPartnerLendersForOrg(String(orgId));
  guideCache.delete(actor.orgId);
  const lenders = await DealDeskLender.find({ organizationId: orgId }).sort({ active: -1, name: 1 }).lean();
  ok(
    res,
    { added: synced.inserted.length, updated: synced.updated.length, kept: synced.kept.length, total: PARTNER_LENDERS.length, lenders: lenders.map((l: any) => ({ ...l, id: String(l._id) })) },
    `Partner lenders loaded — ${synced.inserted.length} added, ${synced.updated.length} updated`,
  );
});

/* ───────────────────────── live lender quote & payment guide ───────────────────────── */

const quoteSchema = z.object({
  score: num,
  vehicleYear: num,
  mileage: num,
  condition: z.enum(['new', 'used', 'cpo']).optional(),
  amountFinanced: num,
  bookValue: num,
  salePrice: num,
  term: num,
  income: num,
  monthlyDebt: num,
  housingPayment: num,
  isFirstTimeBuyer: bool,
  isIndirect: bool,
  signingInPerson: bool,
  state: str(40),
  employer: str(120),
  employmentMonths: num,
  residenceMonths: num,
  creditHistoryMonths: num,
  creditUnionMember: bool,
  city: str(80),
  zip: str(12),
  workCounty: str(40),
  unionOrSchool: str(120),
  currentCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
  familyCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
  willingToJoinAssociation: z.boolean().nullable().optional(),
  coCity: str(80),
  coZip: str(12),
  coState: str(40),
  coEmployer: str(120),
  coWorkCounty: str(40),
  coUnionOrSchool: str(120),
  coCurrentCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
  coFamilyCreditUnions: z.array(z.string().trim().max(80)).max(12).optional(),
  coWillingToJoinAssociation: z.boolean().nullable().optional(),
});

async function activeLenders(orgId: string) {
  return (await DealDeskLender.find({ organizationId: new Types.ObjectId(orgId), active: true }).lean()) as any[];
}

const presentQuote = (m: { lenderId?: unknown; notes?: unknown; rankingVersion?: unknown; rankingRoomMode?: unknown }) => {
  const { rankingVersion: _version, rankingRoomMode: _mode, ...rest } = m;
  return { ...rest, lenderId: m.lenderId ? String(m.lenderId) : undefined, notes: undefined };
};

/** Which lenders would take this deal right now — shown live while the deal is being entered. */
export const quoteHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor, settings } = await contextFromRequest(req);
  const q = quoteSchema.parse(req.body || {});
  const amount = Math.max(0, q.amountFinanced || 0);
  const lenders = await attachStoredEligibilityRules(
    actor.orgId,
    (await activeLenders(actor.orgId)).filter((l) => Array.isArray(l.tiers) && l.tiers.length),
  );
  const bookValue = q.bookValue && q.bookValue > 0 ? q.bookValue : undefined;
  const ltvBasis = resolveLtvBasis(bookValue, q.salePrice && q.salePrice > 0 ? q.salePrice : undefined);
  const ltvEstimatedFromSellingPrice = ltvBasis.source === 'selling_price';
  const ltv = ltvBasis.value ? Math.round((amount / ltvBasis.value) * 1000) / 10 : undefined;
  if (!amount || !lenders.length) {
    const warnings = dealBuilderRankingV2Enabled()
      ? structuralDealWarnings({
          bookKnown: !!bookValue,
          dtiInputsKnown: (q.income || 0) > 0 && (q.monthlyDebt != null || q.housingPayment != null),
          ltvEstimatedFromSellingPrice,
        })
      : [];
    return ok(res, { matches: [], fitCount: 0, total: lenders.length, ...(warnings.length ? { warnings } : {}) });
  }
  const ranked = rankLenders(
    lenders,
    {
      score: q.score,
      vehicleYear: q.vehicleYear,
      mileage: q.mileage,
      condition: q.condition,
      amountFinanced: amount,
      ltv,
      term: q.term || 72,
      income: q.income,
      monthlyDebt: q.monthlyDebt,
      housingPayment: q.housingPayment,
    },
    settings.maxRateMarkup ?? 2,
  );
  type QuotedMatch = (typeof ranked)[number] & { eligibility?: { reasons?: string[] }; rankingVersion?: 2 };
  let kept: QuotedMatch[] = ranked;
  let blocked: QuotedMatch[] = [];
  const rulesOn = lenderEligibilityEnabled();
  if (rulesOn) {
    const facts = readDealFacts(
      {
        customer: { address: { state: q.state } },
        fourSquare: { isFirstTimeBuyer: q.isFirstTimeBuyer, isIndirect: q.isIndirect, signingInPerson: q.signingInPerson, desiredTerm: q.term },
        creditApp: {
          employer: q.employer,
          employmentMonths: q.employmentMonths,
          residenceMonths: q.residenceMonths,
          creditHistoryMonths: q.creditHistoryMonths,
          creditUnionMember: q.creditUnionMember,
          creditScore: q.score,
        },
        vehicle: { mileage: q.mileage, year: q.vehicleYear },
      },
      { ltv, term: q.term },
    );
    const split = applyLenderEligibility(ranked, lenders, facts, {
      dealershipState: settings.dealershipState || 'UT',
      staleDays: settings.lenderRuleStaleDays || 90,
    });
    kept = split.kept;
    blocked = split.doesntQualify;
  }
  if (ltv != null) {
    const gate = (match: QuotedMatch): QuotedMatch => {
      const lender = lenders.find((row) => (match.lenderId != null && row._id != null && String(row._id) === String(match.lenderId)) || (match.partnerKey && row.partnerKey === match.partnerKey) || row.name === match.name);
      const maxLtv = resolvedMaxLtv(match, lender as any, q.score);
      if (maxLtv == null || !(maxLtv > 0) || ltv <= maxLtv) return match;
      return markOverMaxLtv(match, ltv, maxLtv);
    };
    kept = kept.map(gate);
    blocked = blocked.map(gate);
  }
  if (cuMembershipEnabled()) {
    const membership = applyCuMembership(
      kept,
      blocked,
      readMembershipFacts({
        customer: { address: { state: q.state, city: q.city, zip: q.zip } },
        creditApp: { employer: q.employer, creditUnionMember: q.creditUnionMember },
        membership: {
          borrower: {
            workCounty: q.workCounty,
            unionOrSchool: q.unionOrSchool,
            currentCreditUnions: q.currentCreditUnions,
            familyCreditUnions: q.familyCreditUnions,
            willingToJoinAssociation: q.willingToJoinAssociation ?? undefined,
          },
          coBorrower: {
            workCounty: q.coWorkCounty,
            unionOrSchool: q.coUnionOrSchool,
            currentCreditUnions: q.coCurrentCreditUnions,
            familyCreditUnions: q.coFamilyCreditUnions,
            willingToJoinAssociation: q.coWillingToJoinAssociation ?? undefined,
          },
        },
        coBuyer: q.coCity || q.coZip || q.coEmployer || q.coState
          ? { present: true, address: { city: q.coCity, zip: q.coZip, state: q.coState }, employer: q.coEmployer }
          : { present: false },
      }),
    );
    kept = membership.kept;
    blocked = membership.doesntQualify;
  }
  let warnings: { code: string; message: string }[] = [];
  if (dealBuilderRankingV2Enabled()) {
    const applied = applyDealBuilderRanking({
      matches: kept,
      doesntQualify: blocked,
      lenders,
      bookValue,
      ltvBasis: ltvBasis.value,
      dealLtv: ltv ?? null,
      amountBeforeBackend: amount,
      dtiInputsKnown: (q.income || 0) > 0 && (q.monthlyDebt != null || q.housingPayment != null),
      useLenderRules: rulesOn,
      creditScore: q.score ?? null,
      ltvEstimatedFromSellingPrice,
    });
    kept = applied.matches;
    blocked = applied.doesntQualify;
    warnings = applied.warnings;
  }
  await refreshLenderHitRates(actor.orgId);
  const ordered = applyCuMembershipRanking(applyUnverifiedLenderRanking(await orderMatchesByTrackRecord(actor.orgId, kept, ltv)));
  const orderedBlocked = await orderMatchesByTrackRecord(actor.orgId, blocked, ltv, false);
  const fits = ordered.filter((m) => m.fit !== 'fail');
  const topReasons = fits.length
    ? []
    : [...new Set([...ordered.flatMap((m) => (m.reasons || []).slice(0, 1)), ...orderedBlocked.flatMap((m) => (m.eligibility?.reasons || m.reasons || []).slice(0, 1))])].slice(0, 4);
  ok(res, {
    matches: fits.slice(0, 6).map(presentQuote),
    fitCount: fits.length,
    total: lenders.length,
    topReasons,
    ...(warnings.length ? { warnings } : {}),
    ...(rulesOn || orderedBlocked.length ? { doesntQualify: orderedBlocked.map(presentQuote) } : {}),
  });
});

const guideCache = new Map<string, { at: number; value: unknown }>();

/** Payment guide (Excellent / Fair / Poor × amount × term) from the dealership's own lender rates. */
export const rateGuideHandler = asyncHandler(async (req: Request, res: Response) => {
  const { actor } = await contextFromRequest(req);
  const hit = guideCache.get(actor.orgId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return ok(res, hit.value);
  const lenders = (await activeLenders(actor.orgId)).filter((l) => Array.isArray(l.tiers) && l.tiers.length && !l.estimateOnly);
  const year = new Date().getFullYear() - 2;
  const bands = [
    { key: 'excellent', label: 'Excellent', score: 760, range: '740+' },
    { key: 'fair', label: 'Fair', score: 660, range: '640–699' },
    { key: 'poor', label: 'Poor', score: 600, range: 'under 640' },
  ];
  const amounts = [15000, 20000, 25000, 30000];
  const terms = [60, 72, 84];
  const rows = bands.map((b) => ({
    ...b,
    cells: amounts.map((amount) =>
      terms.map((term) => {
        const best = rankLenders(lenders, { score: b.score, vehicleYear: year, mileage: 30000, condition: 'used', amountFinanced: amount, ltv: 100, term }).find(
          (m) => m.fit !== 'fail' && m.term === term,
        );
        return best ? { rate: best.rate, payment: best.payment, lender: best.name } : null;
      }),
    ),
  }));
  const value = { amounts, terms, bands: rows, assumptions: `${year} used vehicle, ~30k miles, 100% LTV · lowest rate across ${lenders.length} active lenders` };
  guideCache.set(actor.orgId, { at: Date.now(), value });
  ok(res, value);
});

export function clearRateGuideCache(orgId: string) {
  guideCache.delete(orgId);
}

/* ───────────────────────── assignment / lender choice / back a step ───────────────────────── */

const assignSchema = z.object({
  role: z.enum(['fm', 'reviewer', 'salesperson']),
  userId: z.string().refine((v) => mongoose.isValidObjectId(v), 'Pick a person'),
  note: z.string().trim().max(300).optional(),
});

export const assignDealHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles, settings } = await loadDeal(req);
  const { role, userId, note } = assignSchema.parse(req.body || {});
  const perms = permissionsFor(deal, actor, roles);
  const allowed = role === 'fm' ? perms.assignFm : role === 'reviewer' ? perms.assignReviewer : perms.assignSalesperson;
  if (!allowed) throw new ApiError(403, 'You can’t make that assignment at this stage.');

  const user: any = await CrmUser.findOne({ _id: userId, organizationId: { $in: orgIdVariants(actor.orgId) }, isActive: { $ne: false } }).select('fullName email role').lean();
  const mapped = user
    ? { id: String(user._id), name: user.fullName || user.email || 'User', role: user.role }
    : await resolveDealSalesperson(actor.orgId, userId);
  if (!mapped) throw new ApiError(400, 'That person isn’t an active CRM user in this dealership.');
  const target = { id: mapped.id, name: mapped.name };

  // An FM moving their own in-F&I deal to a colleague is fine; anything else needs the desk.
  if (role === 'fm' && (deal.stage === 'in_fi' || deal.stage === 'working') && !roles.isReviewer && String(deal.financeManager?.id) !== actor.id)
    throw new ApiError(403, 'Only the deal’s Finance Manager or a manager can hand it to someone else.');
  if (role === 'reviewer') {
    const targetRoles = rolesFor({ id: target.id, name: target.name, role: user?.role === 'admin' || user?.role === 'manager' ? user.role : 'employee', orgId: actor.orgId }, settings);
    if (!targetRoles.isStaff && !note) {
      // Allowed (they'll get access to this deal only) — but make it deliberate.
      throw new ApiError(400, `${target.name} isn’t on the Deal Desk team. Add a short note on why they’re working this deal, or add them in Settings.`);
    }
  }

  if (role === 'fm') await assertFmMayTakeDeal(deal, target.id);
  const updated = await assignDeal(String(deal._id), role, target, actor, { note, force: role === 'fm' && deal.stage === 'structured' });
  const fresh = (await DealDeskDeal.findById(deal._id)) || updated;
  if (role === 'fm' && fresh) await startFmClock(fresh);
  ok(res, { deal: toDealDetail(fresh), permissions: permissionsFor(fresh, actor, roles) }, `Assigned to ${target.name}`);
});

export const selectLenderHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).selectLender) throw new ApiError(403, 'You can’t choose the lender at this stage.');
  const body = z
    .object({ lenderId: z.string().max(40).optional(), name: z.string().max(160).optional(), note: z.string().trim().max(300).optional(), clear: z.boolean().optional(), useAnyway: z.boolean().optional() })
    .parse(req.body || {});

  if (body.clear) {
    const updated = await DealDeskDeal.findOneAndUpdate({ _id: deal._id }, { $unset: { selectedLender: '' }, $set: { lastActivityAt: new Date() } }, { new: true });
    await logEvent(deal, actor, 'lender_cleared');
    const noted = updated ? (await refreshStoredFundingNotes(String(updated._id)).catch(() => null)) || updated : updated;
    emitDealChanged(noted, 'lender_selected');
    queueAutoAdvance(noted?._id);
    return ok(res, { deal: toDealDetail(noted) }, 'Lender choice cleared');
  }

  const plain: any = deal.toObject();
  const membershipLists = applyStoredCuMembership<any>(plain);
  const sameLender = (m: any) => (body.lenderId && m.lenderId && String(m.lenderId) === body.lenderId) || (!body.lenderId && body.name && m.name === body.name);
  const blocked = (membershipLists.doesntQualify || []).find(sameLender);
  const membershipOverride = !!(blocked && body.useAnyway && cuMembershipEnabled() && membershipUseAnywayAllowed(blocked));
  if (blocked && !membershipOverride) throw new ApiError(409, `${blocked.name} doesn't qualify for this deal. ${blocked.eligibility?.reasons?.[0] || blocked.membership?.path || ''}`.trim());
  const match = membershipOverride ? blocked : (membershipLists.lenderMatches || []).find(sameLender);
  if (!match) throw new ApiError(404, 'That lender isn’t in this deal’s matches. Re-run the numbers and try again.');
  if (match.fit === 'fail' && !roles.isManager) throw new ApiError(400, `${match.name} doesn’t fit this deal as structured (${(match.reasons || [])[0] || 'see reasons'}). A manager can still choose it.`);

  const selected = { ...match, selectedAt: new Date(), selectedBy: { id: new Types.ObjectId(actor.id), name: actor.name }, note: body.note };
  const updated = await DealDeskDeal.findOneAndUpdate({ _id: deal._id }, { $set: { selectedLender: selected, lastActivityAt: new Date() } }, { new: true });
  await logEvent(deal, actor, membershipOverride ? 'lender_membership_override' : 'lender_selected', { lender: match.name, rate: match.rate, term: match.term, payment: match.payment, fit: match.fit, membership: match.membership?.path });
  await postSystemMessage(
    deal,
    `${actor.name} chose ${match.name}${match.tierLabel ? ` (${match.tierLabel})` : ''} — ${match.rate}% for ${match.term} mo, about $${Math.round(match.payment || 0).toLocaleString()}/mo${body.note ? ` — ${body.note}` : ''}.`,
  );
  const noted = updated ? (await refreshStoredFundingNotes(String(updated._id)).catch(() => null)) || updated : updated;
  emitDealChanged(noted, 'lender_selected');
  queueAutoAdvance(noted?._id);
  if (noted) await noteFmAction(noted, 'lender_pick');
  ok(res, { deal: toDealDetail(noted) }, `${match.name} selected`);
});

/** Move a deal back one stage so an earlier step can be corrected. */
export const backStepHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  const to = backAllowed(deal, actor, roles);
  if (!to) throw new ApiError(403, 'This deal can’t go back a step from here.');
  const { reason } = z.object({ reason: z.string().trim().min(3, 'Say what needs fixing').max(500) }).parse(req.body || {});
  const from = deal.stage as DealStage;
  const now = new Date();
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  let push: Record<string, unknown> | undefined;
  const offerHolder = from === 'offered' ? String(deal.offer?.fmId || '') : '';

  if (from === 'picked_up') unset.push('reviewer');
  if (from === 'ready_for_fi' || from === 'offered' || from === 'working' || from === 'in_fi') Object.assign(set, { offer: { round: 1 }, escalatedAt: null });
  if (from === 'offered' && offerHolder)
    push = { offerAttempts: { fmId: new Types.ObjectId(offerHolder), fmName: deal.offer?.fmName, offeredAt: deal.offer?.offeredAt, outcome: 'withdrawn', at: now, round: deal.offer?.round || 1 } };
  const updated = await transition(deal, to, actor, {
    set: {
      ...set,
      'autoAdvance.manualMoveBack': manualMoveBackRecord({ from, to, reason, actor, deal }),
    },
    unset,
    push,
    action: 'stepped_back',
    meta: { reason, from, to },
    systemMessage: `${actor.name} moved the deal back to “${STAGE_LABELS[to]}”: ${reason}`,
  });
  if (from === 'signed') await reattachFm(deal);
  if (offerHolder) emitToUser(offerHolder, 'offer:cleared', { dealId: String(deal._id), reason: 'withdrawn' });
  if (from === 'picked_up' && deal.reviewer?.id && String(deal.reviewer.id) !== actor.id) emitToUser(String(deal.reviewer.id), 'deal:unassigned', { deal: toDealSummary(updated), role: 'reviewer' });
  queueAutoAdvance(updated?._id);
  ok(res, { deal: toDealDetail(updated), permissions: permissionsFor(updated, actor, roles) }, `Moved back to ${STAGE_LABELS[to]}`);
});

/** Printable summary: four square, line-by-line computation, lender, ratios. */
export const summaryPdfHandler = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles, settings } = await loadDeal(req);
  if (!permissionsFor(deal, actor, roles).downloadSummary) throw new ApiError(403, 'Not allowed');
  const org: any = await Organization.findById(deal.organizationId).select('name').lean();
  const pdf = await buildSummaryPdf({
    deal: deal.toObject(),
    dealerName: org?.name || 'Dealership',
    generatedBy: actor.name,
    defaults: { taxRate: settings.defaultTaxRate, docFee: settings.defaultDocFee },
  });
  await logEvent(deal, actor, 'summary_downloaded');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(pdf.length));
  res.setHeader('Content-Disposition', `${req.query.inline ? 'inline' : 'attachment'}; filename="deal-${deal.dealNumber}-summary.pdf"`);
  res.setHeader('Cache-Control', 'no-store');
  res.end(pdf);
});

function canHoldAuto(deal: any, actor: any, roles: any) {
  if (roles.isManager || roles.isReviewer || roles.isFm) return true;
  return String(deal.salesperson?.id || '') === actor.id || String(deal.createdBy?.id || '') === actor.id;
}

export const getAutoAdvance = asyncHandler(async (req: Request, res: Response) => {
  const { deal } = await loadDeal(req);
  const { autoAdvancePayload } = await import('../services/dealDesk/autoAdvance');
  ok(res, autoAdvancePayload(deal));
});

export const pauseAutoAdvance = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!canHoldAuto(deal, actor, roles)) throw new ApiError(403, 'You can’t pause auto-advance on this deal.');
  deal.set('autoAdvance.paused', true);
  deal.set('autoAdvance.pausedAt', new Date());
  deal.set('autoAdvance.pausedBy', { id: new Types.ObjectId(actor.id), name: actor.name });
  deal.set('autoAdvance.status', 'paused');
  deal.lastActivityAt = new Date();
  await deal.save();
  await logEvent(deal, actor, 'auto_advance_paused');
  await postSystemMessage(deal, `${actor.name} paused auto-advance.`);
  emitDealChanged(deal, 'auto_advance_paused');
  const { autoAdvancePayload } = await import('../services/dealDesk/autoAdvance');
  ok(res, autoAdvancePayload(deal), 'Auto-advance paused');
});

export const resumeAutoAdvance = asyncHandler(async (req: Request, res: Response) => {
  const { deal, actor, roles } = await loadDeal(req);
  if (!canHoldAuto(deal, actor, roles)) throw new ApiError(403, 'You can’t resume auto-advance on this deal.');
  deal.set('autoAdvance.paused', false);
  deal.set('autoAdvance.resumedAt', new Date());
  deal.set('autoAdvance.status', 'waiting');
  deal.lastActivityAt = new Date();
  await deal.save();
  await logEvent(deal, actor, 'auto_advance_resumed');
  await postSystemMessage(deal, `${actor.name} resumed auto-advance.`);
  emitDealChanged(deal, 'auto_advance_resumed');
  queueAutoAdvance(deal._id);
  const { autoAdvancePayload } = await import('../services/dealDesk/autoAdvance');
  ok(res, autoAdvancePayload(deal), 'Auto-advance resumed');
});

export const _internal = { buildDealSet, submitProblems, permissionsFor, postSystemMessage };
