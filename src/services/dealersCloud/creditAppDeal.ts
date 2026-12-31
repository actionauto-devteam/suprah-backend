/**
 * Draft Deal Desk deal for a DealersCloud credit application.
 *
 * Deal creation runs unless DEALERS_CLOUD_CREDIT_APP_DEALS is false, 0, off, or no.
 * A new draft that already meets the submit minimum is moved to submitted
 * unless DEALERS_CLOUD_CREDIT_APP_AUTO_SUBMIT is false, 0, off, or no.
 * The deal stores the DealersCloud prospect id when the ADF has one, and
 * never copies SSN, date of birth, income, or a driver's license from the email.
 */
import mongoose, { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Lead from '../../models/lead.model';
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import Vehicle from '../../models/Vehicle.model';
import Customer from '../../models/Customer.model';
import { nextDealNumber } from '../../models/DealDeskSupport.model';
import { LIFECYCLE_TERMINAL_STATUSES } from '../../constants/leadStatus';
import { orgIdVariants } from '../../utils/crmStaff';
import logger from '../../utils/logger';
import { getSettings } from '../dealDesk/access';
import { submitProblems } from '../dealDesk/completeness';
import { nudgeOwnerMissingInfo } from '../dealDesk/completenessNudge';
import { ownerFromLead } from '../dealDesk/ownerFallback';
import { dealSeedFromLead } from '../dealDesk/fromLead';
import { logEvent, transition } from '../dealDesk/queue';
import { emitDealChanged } from '../dealDesk/realtime';
import {
  CREDIT_APP_LABEL,
  CreditAppCoApplicant,
  DealersCloudRef,
  StaffName,
  coApplicantNote,
  dealersCloudCreditAppAutoSubmitEnabled,
  dealersCloudCreditAppDealsEnabled,
  matchStaffByName,
  mergeCoApplicants,
  safeCoApplicants,
} from './creditAppDetection';
import { applyImportedSmsConsent, lookupSmsConsentBadge } from '../smsConsent';
import { findUnlinkedOpenDealForLead } from '../dealDesk/crmLeadLink';

const AUTO_SUBMIT_MESSAGE = 'Submitted from DealersCloud credit app';

const CLOSED_DEAL_STAGES = ['funded', 'cancelled'];

export interface CreditAppDealResult {
  status: 'created' | 'skipped';
  reason: string;
  dealId?: string;
}

function duplicateKey(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: number }).code === 11000);
}

async function crmStaff(organizationId: string): Promise<StaffName[]> {
  const rows: any[] = await CrmUser.find({
    organizationId: { $in: orgIdVariants(organizationId) },
    isActive: { $ne: false },
    isOffboarded: { $ne: true },
    isSystem: { $ne: true },
  }).select('fullName email').limit(500).lean();
  return rows
    .map((row) => ({
      id: String(row._id),
      name: String(row.fullName || '').trim(),
      email: String(row.email || '').trim().toLowerCase(),
    }))
    .filter((row) => row.name);
}

export async function resolveCreditAppSalesperson(
  organizationId: string,
  rawName: string | undefined,
  assignedTo: unknown,
): Promise<{ id: string; name: string } | null> {
  const staff = await crmStaff(organizationId);
  const provided = String(rawName || '').trim();
  if (provided) {
    const match = matchStaffByName(provided, staff);
    if (match.status === 'matched') return { id: match.id, name: match.name };
    logger.info(
      { organizationId, salesperson: provided.slice(0, 80), reason: match.reason },
      '[DealersCloud] Credit app salesperson did not match a Suprah user; trying the lead sales rep, then the online rep',
    );
  }
  if (assignedTo) {
    const fromLead = await ownerFromLead(organizationId, { assignedTo }, staff);
    if (fromLead) return fromLead;
  }
  return null;
}

/** Credit-app name, then the lead sales rep (`assignedTo`), then the online rep. */
export async function resolveCreditAppOwner(
  organizationId: string,
  rawName: string | undefined,
  lead: { assignedTo?: unknown; onlineRep?: unknown; salesRep?: unknown } | null | undefined,
): Promise<{ id: string; name: string } | null> {
  const named = await resolveCreditAppSalesperson(organizationId, rawName, undefined);
  if (named) return named;
  return ownerFromLead(organizationId, lead || {});
}

function refFromDraft(draft: Record<string, unknown> | null | undefined): DealersCloudRef {
  const external = (draft?.externalRefs || {}) as { dealersCloud?: DealersCloudRef };
  const ref = external.dealersCloud || { source: 'DealersCloud' };
  return {
    source: ref.source || 'DealersCloud',
    ...(ref.id ? { id: String(ref.id).trim() } : {}),
    ...(ref.provider ? { provider: ref.provider } : {}),
    ...(ref.leadType ? { leadType: ref.leadType } : {}),
    ...(ref.ruleId ? { ruleId: ref.ruleId } : {}),
  };
}

async function stampLead(
  organizationId: string,
  leadId: string,
  ref: DealersCloudRef,
  coApplicants: CreditAppCoApplicant[],
): Promise<void> {
  const leadFilter = { _id: leadId, organizationId: { $in: orgIdVariants(organizationId) } };
  await Lead.updateOne(leadFilter, { $addToSet: { labels: CREDIT_APP_LABEL } });
  if (coApplicants.length) {
    const current: any = await Lead.findOne(leadFilter).select('coApplicants notes').lean();
    const merged = mergeCoApplicants(current?.coApplicants, coApplicants);
    const note = coApplicantNote(coApplicants);
    const alreadyNoted = Array.isArray(current?.notes) && current.notes.some((entry: any) => entry?.text === note);
    await Lead.updateOne(leadFilter, {
      $set: { coApplicants: merged },
      ...(alreadyNoted ? {} : { $push: { notes: { text: note, createdAt: new Date(), authorName: 'DealersCloud' } } }),
    });
  }
  const set: Record<string, string> = { 'externalRefs.dealersCloud.source': ref.source || 'DealersCloud' };
  if (ref.provider) set['externalRefs.dealersCloud.provider'] = ref.provider;
  if (ref.leadType) set['externalRefs.dealersCloud.leadType'] = ref.leadType;
  if (!ref.id) {
    await Lead.updateOne(leadFilter, { $set: set });
    return;
  }
  try {
    await Lead.updateOne(
      {
        ...leadFilter,
        $or: [
          { 'externalRefs.dealersCloud.id': { $exists: false } },
          { 'externalRefs.dealersCloud.id': null },
          { 'externalRefs.dealersCloud.id': '' },
          { 'externalRefs.dealersCloud.id': ref.id },
        ],
      },
      { $set: { ...set, 'externalRefs.dealersCloud.id': ref.id } },
    );
  } catch (err) {
    if (!duplicateKey(err)) throw err;
    logger.info(
      { organizationId, dealersCloudId: ref.id },
      '[DealersCloud] Credit app id is already stored on another lead',
    );
  }
}

export async function ensureDealersCloudCreditDeal(input: {
  organizationId: string;
  leadId: string;
  dealersCloud?: DealersCloudRef | null;
  salespersonName?: string;
  coApplicants?: CreditAppCoApplicant[];
}): Promise<CreditAppDealResult> {
  if (!dealersCloudCreditAppDealsEnabled()) return { status: 'skipped', reason: 'flag_off' };
  if (!mongoose.isValidObjectId(input.organizationId) || !mongoose.isValidObjectId(input.leadId)) {
    return { status: 'skipped', reason: 'invalid_id' };
  }
  const organizationId = new Types.ObjectId(input.organizationId);
  const leadId = new Types.ObjectId(input.leadId);
  const dcId = String(input.dealersCloud?.id || '').trim();
  if (dcId) {
    const existing: any = await DealDeskDeal.findOne({
      organizationId,
      'externalRefs.dealersCloud.id': dcId,
    }).select('_id stage').lean();
    if (existing) {
      // A later credit-app update may submit a leftover draft. A deal already
      // on the desk is not moved again, and a different open deal is never submitted.
      if (existing.stage === 'draft') await maybeAutoSubmitCreditAppDraft(existing._id);
      return { status: 'skipped', reason: 'duplicate_dealerscloud_id', dealId: String(existing._id) };
    }
  }
  const open: any = await DealDeskDeal.findOne({
    organizationId,
    'customer.leadId': leadId,
    stage: { $nin: CLOSED_DEAL_STAGES },
    'dead.at': null, 'duplicateOf.at': null,
  }).select('_id').lean();
  if (open) return { status: 'skipped', reason: 'open_deal_exists', dealId: String(open._id) };

  const lead: any = await Lead.findOne({ _id: leadId, organizationId: { $in: orgIdVariants(input.organizationId) } })
    .select('firstName lastName email identityEmailExcluded phone address source status vehicle vehicleId customerId customerLink.status assignedTo onlineRep')
    .lean();
  if (!lead) return { status: 'skipped', reason: 'lead_missing' };
  if (LIFECYCLE_TERMINAL_STATUSES.includes(lead.status)) return { status: 'skipped', reason: 'lead_closed' };

  const unlinkedOpen = await findUnlinkedOpenDealForLead(organizationId, lead);
  if (unlinkedOpen) return { status: 'skipped', reason: 'open_deal_exists', dealId: String(unlinkedOpen._id) };

  const salesperson = await resolveCreditAppOwner(input.organizationId, input.salespersonName, lead);
  const settings = await getSettings(input.organizationId);
  const linkedCustomerId = lead.customerLink?.status === 'linked' && lead.customerId && mongoose.isValidObjectId(lead.customerId)
    ? lead.customerId
    : null;
  const [inventory, customer] = await Promise.all([
    lead.vehicleId && mongoose.isValidObjectId(lead.vehicleId)
      ? Vehicle.findOne({ _id: lead.vehicleId, organizationId: { $in: orgIdVariants(input.organizationId) }, isDeleted: { $ne: true } })
        .select('vin year make modelName trim exteriorColor stockNumber price mileage certified isNewVehicle dealerCity')
        .lean()
      : null,
    linkedCustomerId
      ? Customer.findOne({ _id: linkedCustomerId, organizationId: { $in: orgIdVariants(input.organizationId) }, isActive: { $ne: false } })
        .select('address dateOfBirth')
        .lean()
      : null,
  ]);
  const seed = dealSeedFromLead(lead, inventory, customer, settings);
  const now = new Date();
  const person = salesperson ? { id: new Types.ObjectId(salesperson.id), name: salesperson.name } : undefined;
  const externalRefs = {
    dealersCloud: {
      source: input.dealersCloud?.source || 'DealersCloud',
      ...(dcId ? { id: dcId } : {}),
      ...(input.dealersCloud?.provider ? { provider: input.dealersCloud.provider } : {}),
      ...(input.dealersCloud?.leadType ? { leadType: input.dealersCloud.leadType } : {}),
    },
  };
  const deal = new DealDeskDeal({
    organizationId,
    dealNumber: await nextDealNumber(input.organizationId),
    source: 'dealerscloud',
    stage: 'draft',
    stageEnteredAt: now,
    stageHistory: [{ stage: 'draft', enteredAt: now, actorName: 'DealersCloud' }],
    ...(person ? { salesperson: person, createdBy: person } : {}),
    lastActivityAt: now,
    ...seed,
    worksheet: {
      ...(seed.worksheet || {}),
      leadSource: 'DealersCloud',
      sourceProvider: seed.worksheet?.sourceProvider || 'DealersCloud',
    },
    fourSquare: { ...(seed.fourSquare || {}), purchaseType: 'finance' as const },
    externalRefs,
    ...(input.coApplicants?.length
      ? {
          coBuyer: {
            present: true,
            firstName: input.coApplicants[0].firstName,
            lastName: input.coApplicants[0].lastName,
            email: input.coApplicants[0].email,
            phone: input.coApplicants[0].phone,
            relationship: 'co-applicant',
          },
        }
      : {}),
  });
  try {
    await deal.save();
  } catch (err) {
    if (duplicateKey(err) && dcId) {
      const existing: any = await DealDeskDeal.findOne({
        organizationId,
        'externalRefs.dealersCloud.id': dcId,
      }).select('_id').lean();
      return { status: 'skipped', reason: 'duplicate_dealerscloud_id', dealId: existing ? String(existing._id) : undefined };
    }
    throw err;
  }
  const consent = await lookupSmsConsentBadge(input.organizationId, lead.phone).catch(() => null);
  if (consent) {
    deal.smsConsent = consent;
    await deal.save().catch(() => undefined);
  }
  const { ensureDealLinkedToCrmLeadSafe } = await import('../dealDesk/crmLeadLink');
  await ensureDealLinkedToCrmLeadSafe(deal);
  await logEvent(deal, null, 'created', { source: 'dealerscloud', leadId: String(lead._id), dealersCloudId: dcId || undefined });
  emitDealChanged(deal, 'created');
  await maybeAutoSubmitCreditAppDraft(deal);
  return { status: 'created', reason: 'created', dealId: String(deal._id) };
}

/**
 * Move a DealersCloud credit-app draft onto the desk when it already meets
 * the same submit minimum as the manual submit. Drafts that are still short
 * stay drafts. Anything past draft is left alone.
 */
export async function maybeAutoSubmitCreditAppDraft(dealOrId: any): Promise<any> {
  if (!dealersCloudCreditAppAutoSubmitEnabled()) return dealOrId;
  const deal =
    dealOrId && typeof dealOrId === 'object' && dealOrId.stage
      ? dealOrId
      : await DealDeskDeal.findById(dealOrId);
  if (!deal || deal.stage !== 'draft' || deal.dead?.at) return deal || dealOrId;
  if (submitProblems(deal, false).length) {
    await nudgeOwnerMissingInfo(deal).catch(() => undefined);
    return deal;
  }
  try {
    const updated = await transition(deal, 'submitted', null, {
      action: 'submitted',
      systemMessage: AUTO_SUBMIT_MESSAGE,
      quietConflict: true,
    });
    if (!updated) return deal;
    import('../dealDesk/autoAdvance')
      .then(({ kickAutoAdvance }) => kickAutoAdvance(updated._id))
      .catch((err) => logger.error({ err: (err as any)?.message || err }, '[DealersCloud] auto-advance queue failed'));
    return updated;
  } catch (err) {
    logger.error(
      { dealId: String(deal._id), err: (err as any)?.message || err },
      '[DealersCloud] Credit app draft could not be auto-submitted',
    );
    return deal;
  }
}

export async function finishDealersCloudCreditApp(input: {
  organizationId: string;
  leadId: string | null;
  leadDraft?: Record<string, unknown> | null;
  salespersonName?: string;
  rawPayload?: unknown;
}): Promise<CreditAppDealResult> {
  if (!dealersCloudCreditAppDealsEnabled()) return { status: 'skipped', reason: 'flag_off' };
  if (!input.leadDraft?.dealersCloudCreditApp || !input.leadId) return { status: 'skipped', reason: 'not_credit_app' };
  const ref = refFromDraft(input.leadDraft);
  const coApplicants = safeCoApplicants(input.leadDraft.coApplicants);
  await stampLead(input.organizationId, input.leadId, ref, coApplicants);
  const leadPhone: any = await Lead.findOne({ _id: input.leadId }).select('phone').lean();
  await applyImportedSmsConsent({
    organizationId: input.organizationId,
    phone: leadPhone?.phone,
    rawPayload: input.rawPayload,
    source: 'dealerscloud_credit_app',
    leadId: input.leadId,
  }).catch((err) => logger.warn({ err, organizationId: input.organizationId }, '[DealersCloud] SMS consent was not recorded'));
  const salespersonName = input.salespersonName
    || (typeof input.leadDraft.dealersCloudSalespersonName === 'string' ? input.leadDraft.dealersCloudSalespersonName : undefined);
  return ensureDealersCloudCreditDeal({
    organizationId: input.organizationId,
    leadId: input.leadId,
    dealersCloud: ref,
    salespersonName,
    coApplicants,
  });
}
