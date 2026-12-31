/**
 * Link Deal Desk deals to the customer's CRM lead.
 *
 * Deals store the lead on `customer.leadId`. CRM Chat and CRM Conversation
 * stay disabled until that field is set. Deals started from a lead already
 * have it; manual, website, and older deals often do not, especially when
 * the CRM lead is created after the deal.
 *
 * Matching uses normalized phone and email and only writes when exactly one
 * live lead fits. Ambiguous matches are left unlinked.
 */
import mongoose, { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Lead from '../../models/lead.model';
import { NON_CUSTOMER_LEAD_STATUSES, isNonCustomerLeadStatus } from '../../constants/leadStatus';
import { matchableIdentityEmail, matchableIdentityPhone } from '../../utils/contactIdentity';
import { orgIdVariants } from '../../utils/crmStaff';
import logger from '../../utils/logger';

export const OPEN_DEAL_STAGES_EXCLUDED = ['funded', 'cancelled'] as const;

const LEAD_MATCH_FIELDS =
  'firstName lastName email phone alternatePhone normalizedEmail normalizedPhone normalizedAlternatePhone status combinedInto organizationId';

export type DealContact = {
  phone?: unknown;
  email?: unknown;
  leadId?: unknown;
};

export type LeadCandidate = {
  _id: unknown;
  email?: unknown;
  phone?: unknown;
  alternatePhone?: unknown;
  normalizedEmail?: unknown;
  normalizedPhone?: unknown;
  normalizedAlternatePhone?: unknown;
  status?: unknown;
  combinedInto?: { leadId?: unknown } | null;
};

export type LinkSkipReason =
  | 'already_linked'
  | 'no_contact'
  | 'no_match'
  | 'ambiguous'
  | 'conflict'
  | 'closed_deal'
  | 'missing';

export type DealLeadLinkResult = {
  linked: boolean;
  leadId?: string;
  reason: LinkSkipReason | 'linked' | 'resolved';
};

const idOf = (value: unknown): string => {
  if (!value) return '';
  if (typeof value === 'object' && value !== null && '_id' in (value as any) && (value as any)._id !== value) {
    return idOf((value as any)._id);
  }
  return String(value);
};

export function phonesOfLead(lead: LeadCandidate): string[] {
  return [
    matchableIdentityPhone(lead.normalizedPhone) || matchableIdentityPhone(lead.phone),
    matchableIdentityPhone(lead.normalizedAlternatePhone) || matchableIdentityPhone(lead.alternatePhone),
  ].filter((value): value is string => Boolean(value));
}

export function emailOfLead(lead: LeadCandidate): string | null {
  return matchableIdentityEmail(lead.normalizedEmail) || matchableIdentityEmail(lead.email);
}

export function isLinkableLead(lead: LeadCandidate | null | undefined): boolean {
  if (!lead?._id) return false;
  if (lead.combinedInto?.leadId) return false;
  return !isNonCustomerLeadStatus(lead.status);
}

/**
 * Pick the single CRM lead that matches this deal contact.
 * Phone is preferred. Email can confirm or, when the deal has no usable
 * phone, stand alone. Two different leads never collapse into one link.
 */
export function pickUniqueLeadMatch(contact: DealContact, leads: LeadCandidate[]): {
  lead: LeadCandidate | null;
  reason: 'matched' | 'no_contact' | 'no_match' | 'ambiguous' | 'conflict';
} {
  const phone = matchableIdentityPhone(contact.phone);
  const email = matchableIdentityEmail(contact.email);
  if (!phone && !email) return { lead: null, reason: 'no_contact' };

  const live = leads.filter(isLinkableLead);
  const phoneHits = phone ? live.filter((lead) => phonesOfLead(lead).includes(phone)) : [];
  const emailHits = email ? live.filter((lead) => emailOfLead(lead) === email) : [];

  if (phone && email) {
    if (phoneHits.length === 1 && emailHits.length === 1 && idOf(phoneHits[0]._id) !== idOf(emailHits[0]._id)) {
      return { lead: null, reason: 'conflict' };
    }
    if (phoneHits.length === 1) {
      const only = phoneHits[0];
      const leadEmail = emailOfLead(only);
      if (leadEmail && leadEmail !== email && emailHits.length > 0) return { lead: null, reason: 'conflict' };
      return { lead: only, reason: 'matched' };
    }
    if (phoneHits.length > 1) {
      const narrowed = phoneHits.filter((lead) => emailOfLead(lead) === email);
      if (narrowed.length === 1) return { lead: narrowed[0], reason: 'matched' };
      return { lead: null, reason: 'ambiguous' };
    }
    if (emailHits.length === 1) {
      const only = emailHits[0];
      const leadPhones = phonesOfLead(only);
      if (leadPhones.length && !leadPhones.includes(phone)) return { lead: null, reason: 'conflict' };
      return { lead: only, reason: 'matched' };
    }
    if (emailHits.length > 1) return { lead: null, reason: 'ambiguous' };
    return { lead: null, reason: 'no_match' };
  }

  if (phone) {
    if (phoneHits.length === 1) return { lead: phoneHits[0], reason: 'matched' };
    if (phoneHits.length > 1) return { lead: null, reason: 'ambiguous' };
    return { lead: null, reason: 'no_match' };
  }

  if (emailHits.length === 1) return { lead: emailHits[0], reason: 'matched' };
  if (emailHits.length > 1) return { lead: null, reason: 'ambiguous' };
  return { lead: null, reason: 'no_match' };
}

export function dealMatchesLead(contact: DealContact, lead: LeadCandidate): boolean {
  return pickUniqueLeadMatch(contact, [lead]).reason === 'matched';
}

function unlinkedLeadFilter() {
  return {
    $or: [{ 'customer.leadId': { $exists: false } }, { 'customer.leadId': null }],
  };
}

function openDealFilter(organizationId: unknown) {
  return {
    organizationId: { $in: orgIdVariants(String(organizationId)) },
    stage: { $nin: [...OPEN_DEAL_STAGES_EXCLUDED] },
    'dead.at': null, 'duplicateOf.at': null,
  };
}

function phoneSearchOr(phone: string): Record<string, unknown>[] {
  const digits = phone.replace(/\D/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  const ors: Record<string, unknown>[] = [
    { normalizedPhone: phone },
    { normalizedAlternatePhone: phone },
  ];
  if (national.length >= 10) {
    const loose = national.split('').join('\\D*');
    ors.push({ phone: { $regex: loose } }, { alternatePhone: { $regex: loose } });
  }
  return ors;
}

export async function findLeadCandidatesForContact(
  organizationId: unknown,
  contact: DealContact,
): Promise<LeadCandidate[]> {
  const phone = matchableIdentityPhone(contact.phone);
  const email = matchableIdentityEmail(contact.email);
  if (!phone && !email) return [];
  if (typeof (Lead as any).find !== 'function') return [];

  const ors: Record<string, unknown>[] = [];
  if (phone) ors.push(...phoneSearchOr(phone));
  if (email) {
    ors.push({ normalizedEmail: email }, { email });
  }

  return Lead.find({
    organizationId: { $in: orgIdVariants(String(organizationId)) },
    'combinedInto.leadId': { $exists: false },
    status: { $nin: NON_CUSTOMER_LEAD_STATUSES },
    $or: ors,
  })
    .select(LEAD_MATCH_FIELDS)
    .limit(25)
    .lean() as Promise<LeadCandidate[]>;
}

export async function survivingLeadId(organizationId: unknown, leadId: unknown): Promise<string | null> {
  const id = idOf(leadId);
  if (!mongoose.isValidObjectId(id)) return null;
  if (typeof (Lead as any).findOne !== 'function') return id;

  let current: any = await Lead.findOne({
    _id: id,
    organizationId: { $in: orgIdVariants(String(organizationId)) },
  })
    .select('_id combinedInto status')
    .lean();
  if (!current) return null;

  const seen = new Set<string>([id]);
  while (current?.combinedInto?.leadId) {
    const next = idOf(current.combinedInto.leadId);
    if (!mongoose.isValidObjectId(next) || seen.has(next)) break;
    seen.add(next);
    current = await Lead.findOne({
      _id: next,
      organizationId: { $in: orgIdVariants(String(organizationId)) },
    })
      .select('_id combinedInto status')
      .lean();
    if (!current) return null;
  }
  if (isNonCustomerLeadStatus(current.status)) return null;
  return idOf(current._id);
}

async function writeDealLeadId(dealId: unknown, leadId: string, { overwrite = false } = {}): Promise<boolean> {
  if (!mongoose.isValidObjectId(leadId) || typeof (DealDeskDeal as any).updateOne !== 'function') return false;
  const filter: Record<string, unknown> = { _id: dealId };
  if (!overwrite) Object.assign(filter, unlinkedLeadFilter());
  const result: any = await DealDeskDeal.updateOne(filter, { $set: { 'customer.leadId': new Types.ObjectId(leadId) } });
  return Boolean(result?.modifiedCount || result?.nModified || result?.matchedCount);
}

function applyLeadId(deal: any, leadId: string) {
  if (!deal) return;
  if (!deal.customer) deal.customer = {};
  deal.customer.leadId = new Types.ObjectId(leadId);
}

/**
 * Resolve or attach a CRM lead for one deal. Safe to call on read: it only
 * writes `customer.leadId` when the deal is still unlinked and the match is unique.
 */
export async function ensureDealLinkedToCrmLead(deal: any, options: { persist?: boolean } = {}): Promise<DealLeadLinkResult> {
  const persist = options.persist !== false;
  if (!deal?._id || !deal.organizationId) return { linked: false, reason: 'missing' };

  const existing = idOf(deal.customer?.leadId);
  if (existing) {
    const resolved = await survivingLeadId(deal.organizationId, existing);
    if (resolved && resolved !== existing && persist) {
      await writeDealLeadId(deal._id, resolved, { overwrite: true });
      applyLeadId(deal, resolved);
      return { linked: true, leadId: resolved, reason: 'resolved' };
    }
    if (resolved) {
      applyLeadId(deal, resolved);
      return { linked: true, leadId: resolved, reason: 'already_linked' };
    }
  }

  const contact = { phone: deal.customer?.phone, email: deal.customer?.email };
  const candidates = await findLeadCandidatesForContact(deal.organizationId, contact);
  const picked = pickUniqueLeadMatch(contact, candidates);
  if (!picked.lead) return { linked: false, reason: picked.reason === 'matched' ? 'no_match' : picked.reason };

  const leadId = idOf(picked.lead._id);
  if (persist) {
    try {
      await writeDealLeadId(deal._id, leadId);
    } catch (err) {
      logger.warn({ err: (err as any)?.message || err, dealId: String(deal._id) }, '[deal-crm-link] Could not save the CRM lead on the deal');
      return { linked: false, reason: 'no_match' };
    }
  }
  applyLeadId(deal, leadId);
  return { linked: true, leadId, reason: 'linked' };
}

export async function ensureDealLinkedToCrmLeadSafe(deal: any): Promise<DealLeadLinkResult> {
  try {
    return await ensureDealLinkedToCrmLead(deal);
  } catch (err) {
    logger.warn({ err: (err as any)?.message || err, dealId: deal?._id ? String(deal._id) : undefined }, '[deal-crm-link] Deal lead lookup failed');
    return { linked: false, reason: 'no_match' };
  }
}

/** When a CRM lead is created or updated, attach it to unlinked open deals for the same customer. */
export async function linkOpenDealsToLead(lead: any): Promise<{ linked: number; skipped: number }> {
  if (!isLinkableLead(lead) || !lead.organizationId) return { linked: 0, skipped: 0 };
  if (typeof (DealDeskDeal as any).find !== 'function') return { linked: 0, skipped: 0 };

  const deals: any[] = await DealDeskDeal.find({
    ...openDealFilter(lead.organizationId),
    ...unlinkedLeadFilter(),
  })
    .select('_id organizationId stage dead customer.phone customer.email customer.leadId')
    .limit(500)
    .lean();

  let linked = 0;
  let skipped = 0;
  for (const deal of deals) {
    if (!dealMatchesLead({ phone: deal.customer?.phone, email: deal.customer?.email }, lead)) {
      continue;
    }
    const others = await findLeadCandidatesForContact(deal.organizationId, {
      phone: deal.customer?.phone,
      email: deal.customer?.email,
    });
    const picked = pickUniqueLeadMatch(
      { phone: deal.customer?.phone, email: deal.customer?.email },
      others.length ? others : [lead],
    );
    if (!picked.lead || idOf(picked.lead._id) !== idOf(lead._id)) {
      skipped += 1;
      continue;
    }
    const wrote = await writeDealLeadId(deal._id, idOf(lead._id));
    if (wrote) linked += 1;
    else skipped += 1;
  }
  return { linked, skipped };
}

export async function linkOpenDealsToLeadSafe(lead: any): Promise<void> {
  try {
    await linkOpenDealsToLead(lead);
  } catch (err) {
    logger.warn({ err: (err as any)?.message || err, leadId: lead?._id ? String(lead._id) : undefined }, '[deal-crm-link] Could not attach open deals to the lead');
  }
}

/**
 * Open deal already on the desk for this lead, including an unlinked deal
 * whose phone/email uniquely match the lead. Links that deal when found.
 */
export async function findUnlinkedOpenDealForLead(organizationId: unknown, lead: LeadCandidate): Promise<any | null> {
  if (!lead?._id) return null;
  if (typeof (DealDeskDeal as any).find !== 'function') return null;

  let unlinkedQuery: any = DealDeskDeal.find({
    ...openDealFilter(organizationId),
    ...unlinkedLeadFilter(),
  });
  if (typeof unlinkedQuery?.select === 'function') unlinkedQuery = unlinkedQuery.select('_id organizationId stage dead customer dealNumber salesperson createdBy');
  if (typeof unlinkedQuery?.sort === 'function') unlinkedQuery = unlinkedQuery.sort({ createdAt: -1 });
  if (typeof unlinkedQuery?.limit === 'function') unlinkedQuery = unlinkedQuery.limit(500);
  const unlinked: any[] = await unlinkedQuery;

  const matches = unlinked.filter((deal) => dealMatchesLead({ phone: deal.customer?.phone, email: deal.customer?.email }, lead));
  if (matches.length !== 1) return null;

  const deal = matches[0];
  const candidates = await findLeadCandidatesForContact(organizationId, {
    phone: deal.customer?.phone,
    email: deal.customer?.email,
  });
  const picked = pickUniqueLeadMatch(
    { phone: deal.customer?.phone, email: deal.customer?.email },
    candidates.length ? candidates : [lead],
  );
  if (!picked.lead || idOf(picked.lead._id) !== idOf(lead._id)) return null;

  await writeDealLeadId(deal._id, idOf(lead._id));
  applyLeadId(deal, idOf(lead._id));
  return deal;
}

export async function findOpenDealForLead(organizationId: unknown, lead: LeadCandidate & { organizationId?: unknown }): Promise<any | null> {
  if (!lead?._id) return null;
  const orgFilter = { organizationId: { $in: orgIdVariants(String(organizationId)) } };
  const linkedQuery: any = DealDeskDeal.findOne({
    ...orgFilter,
    'customer.leadId': lead._id,
    stage: { $nin: [...OPEN_DEAL_STAGES_EXCLUDED] },
    'dead.at': null, 'duplicateOf.at': null,
  });
  const linked = typeof linkedQuery?.sort === 'function' ? await linkedQuery.sort({ createdAt: -1 }) : await linkedQuery;
  if (linked) return linked;
  return findUnlinkedOpenDealForLead(organizationId, lead);
}

export type BackfillMatch = {
  dealId: string;
  dealNumber?: number;
  stage?: string;
  leadId: string;
  matchedBy: 'phone' | 'email' | 'phone_email';
};

export function matchedByOf(contact: DealContact, lead: LeadCandidate): BackfillMatch['matchedBy'] {
  const phone = matchableIdentityPhone(contact.phone);
  const email = matchableIdentityEmail(contact.email);
  const phoneHit = Boolean(phone && phonesOfLead(lead).includes(phone));
  const emailHit = Boolean(email && emailOfLead(lead) === email);
  if (phoneHit && emailHit) return 'phone_email';
  if (phoneHit) return 'phone';
  return 'email';
}
