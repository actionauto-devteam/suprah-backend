/**
 * Customer-facing Deal Desk status.
 *
 * A finance manager texts a link. The raw token is returned once and stored
 * only as a SHA-256 hash. The public page shows a short timeline and the
 * items the customer still has to bring. It never includes lender, credit,
 * or other internal fields.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import Organization from '../../models/Organization.model';
import DealershipPhoneNumber from '../../models/DealershipPhoneNumber.model';
import { ApiError } from '../../utils/ApiError';
import { CLOSED_STAGES, DealStage, isCashDeal } from './constants';
import { missingItems } from './completeness';
import { logEvent, postSystemMessage } from './queue';
import type { Actor } from './access';

const DAY_MS = 24 * 60 * 60 * 1000;
export const STATUS_LINK_OPEN_MS = 30 * DAY_MS;
export const STATUS_LINK_CLOSED_GRACE_MS = 7 * DAY_MS;
export const STATUS_TOKEN_BYTES = 32;

export const CUSTOMER_STATUS_TIMELINE = [
  'received',
  'reviewing',
  'needs_info',
  'approved',
  'ready_to_sign',
  'complete',
] as const;

export const CUSTOMER_STATUS_STAGES = [...CUSTOMER_STATUS_TIMELINE, 'on_hold'] as const;
export type CustomerTimelineStage = (typeof CUSTOMER_STATUS_TIMELINE)[number];
export type CustomerStatusStage = (typeof CUSTOMER_STATUS_STAGES)[number];

export const CUSTOMER_NEED_LABELS = [
  'Your name',
  'A phone number or email',
  'Driver license photo',
  'Proof of income',
  'Proof of residence',
  'Credit application',
  'Credit authorization',
  'References',
  'Down payment',
] as const;

const NEED_BY_CODE: Record<string, (typeof CUSTOMER_NEED_LABELS)[number]> = {
  customer_name: 'Your name',
  customer_contact: 'A phone number or email',
  drivers_license: 'Driver license photo',
  gross_monthly_income: 'Proof of income',
  credit_app: 'Credit application',
  credit_authorization: 'Credit authorization',
};

export const CUSTOMER_NEXT_STEP: Record<CustomerStatusStage, string> = {
  received: 'We have your deal and will start reviewing it shortly.',
  reviewing: "We're reviewing your deal and will update you here.",
  needs_info: 'We need a few things from you before we can keep going.',
  approved: "Your deal is approved. We'll be in touch about the next step.",
  ready_to_sign: "You're ready to sign. Your finance manager will walk you through it.",
  complete: "You're all set. Thank you for doing business with us.",
  on_hold: "This deal is on hold for now. Call the dealership if you'd like to talk about it.",
};

const TIMELINE_LABELS: Record<CustomerTimelineStage, string> = {
  received: 'Received',
  reviewing: 'Reviewing',
  needs_info: 'Needs info',
  approved: 'Approved',
  ready_to_sign: 'Ready to sign',
  complete: 'Complete',
};

/** Internal stages that map onto the customer timeline, ignoring on-hold. */
const BASE_STAGE: Record<string, CustomerTimelineStage> = {
  draft: 'received',
  submitted: 'received',
  picked_up: 'reviewing',
  processing: 'reviewing',
  structured: 'reviewing',
  needs_info: 'needs_info',
  ready_for_fi: 'approved',
  offered: 'approved',
  working: 'approved',
  in_fi: 'ready_to_sign',
  signed: 'complete',
  funded: 'complete',
  follow_up: 'reviewing',
};

const PUBLIC_DEAL_SELECT = [
  '+customerStatusLink.tokenHash',
  'organizationId',
  'stage',
  'stageEnteredAt',
  'stageHistory.stage',
  'stageHistory.enteredAt',
  'dead.at',
  'timestamps.submittedAt',
  'timestamps.firstPickedUpAt',
  'timestamps.analyzedAt',
  'timestamps.approvedAt',
  'timestamps.signedAt',
  'timestamps.fundedAt',
  'timestamps.cancelledAt',
  'customer.firstName',
  'customer.lastName',
  'customer.phone',
  'customer.email',
  'salesperson.id',
  'salesperson.name',
  'financeManager.name',
  'vehicle.year',
  'vehicle.make',
  'vehicle.model',
  'vehicle.price',
  'fourSquare.purchaseType',
  'fourSquare.salePrice',
  'fourSquare.downPayment',
  'fourSquare.downPaymentMethod',
  'fourSquare.rate',
  'fourSquare.term',
  'fourSquare.monthlyPayment',
  'creditApp.grossMonthlyIncome',
  'creditApp.consent.granted',
  'creditApp.references',
  'documents.kind',
  'depositRequested',
  'deposit.receivedAt',
  'deposit.amount',
  'customerStatusLink.expiresAt',
  'customerStatusLink.revokedAt',
  'customerStatusLink.createdAt',
  'customerStatusLink.pendingAutoText',
].join(' ');

export const NO_CUSTOMER_PHONE = 'Add a customer phone number before texting a status link.';
export const CUSTOMER_OPTED_OUT =
  'This customer replied STOP, so texting is turned off. Texting turns back on only after they reply START.';

export interface StatusActor {
  id?: string;
  name?: string;
  orgId?: string;
}

export interface DealershipContact {
  name: string;
  phone: string | null;
}

export interface PublicDealStatus {
  dealership: DealershipContact;
  customerFirstName: string | null;
  vehicle: { year: number | null; make: string | null; model: string | null };
  stage: CustomerStatusStage;
  timeline: Array<{ stage: CustomerTimelineStage; label: string; at: string | null; current: boolean }>;
  needs: string[];
  nextStep: string;
  financeManagerFirstName: string | null;
}

export function scopedDealFilter(orgId: string, id: string) {
  return { _id: id, organizationId: new Types.ObjectId(orgId) };
}

export function createStatusToken(): { token: string; tokenHash: string } {
  const token = randomBytes(STATUS_TOKEN_BYTES).toString('base64url');
  return { token, tokenHash: hashStatusToken(token) };
}

export function hashStatusToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function isStatusToken(token: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  try {
    return Buffer.from(token, 'base64url').length === STATUS_TOKEN_BYTES;
  } catch {
    return false;
  }
}

export function tokenMatches(token: string, hash: unknown): boolean {
  if (!isStatusToken(token) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return false;
  const got = Buffer.from(hashStatusToken(token), 'hex');
  const expected = Buffer.from(hash, 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function closedOrDeadAt(deal: any): Date | null {
  const deadAt = deal?.dead?.at ? new Date(deal.dead.at) : null;
  if (deadAt && !Number.isNaN(deadAt.getTime())) return deadAt;
  const stage = String(deal?.stage || '');
  if (!CLOSED_STAGES.includes(stage as DealStage)) return null;
  const stamp =
    stage === 'funded' ? deal?.timestamps?.fundedAt
    : stage === 'signed' ? deal?.timestamps?.signedAt
    : deal?.timestamps?.cancelledAt;
  const at = stamp ? new Date(stamp) : deal?.stageEnteredAt ? new Date(deal.stageEnteredAt) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  return at;
}

/** 30 days from issue, or 7 days after the deal was closed or marked dead, whichever is sooner. */
export function statusLinkExpiresAt(deal: any, issuedAt: Date): Date {
  const openUntil = new Date(issuedAt.getTime() + STATUS_LINK_OPEN_MS);
  const closed = closedOrDeadAt(deal);
  if (!closed) return openUntil;
  const graceUntil = new Date(closed.getTime() + STATUS_LINK_CLOSED_GRACE_MS);
  return graceUntil.getTime() < openUntil.getTime() ? graceUntil : openUntil;
}

export function effectiveStatusExpiry(deal: any, link: any): Date | null {
  if (!link?.expiresAt) return null;
  const stored = new Date(link.expiresAt);
  if (Number.isNaN(stored.getTime())) return null;
  const closed = closedOrDeadAt(deal);
  if (!closed) return stored;
  const graceUntil = new Date(closed.getTime() + STATUS_LINK_CLOSED_GRACE_MS);
  return graceUntil.getTime() < stored.getTime() ? graceUntil : stored;
}

export function linkIsUsable(deal: any, link: any, now = new Date()): boolean {
  if (!link?.tokenHash || link.revokedAt) return false;
  const expires = effectiveStatusExpiry(deal, link);
  if (!expires) return false;
  return expires.getTime() > now.getTime();
}

function hasDoc(deal: any, kind: string): boolean {
  return (deal?.documents || []).some((doc: any) => doc?.kind === kind);
}

function referencesOutstanding(deal: any): boolean {
  const refs = deal?.creditApp?.references;
  if (!Array.isArray(refs)) return false;
  const filled = refs.filter((row: any) => {
    if (typeof row === 'string') return row.trim().length > 0;
    if (row && typeof row === 'object') return String(row.name || row.phone || '').trim().length > 0;
    return false;
  });
  return filled.length < 2;
}

function downPaymentOutstanding(deal: any): boolean {
  if (deal?.deposit?.receivedAt) return false;
  if (deal?.depositRequested === true) return true;
  return String(deal?.stage || '') === 'working' && Number(deal?.fourSquare?.downPayment) > 0;
}

/**
 * Customer-actionable gaps only. Internal gaps (salesperson, stock, price,
 * rate, term, payment) are left off. Wording stays plain and has no figures.
 */
export function customerNeeds(deal: any): string[] {
  const stage = String(deal?.stage || '') === 'follow_up' ? String(deal?.followUpFromStatus || '') : String(deal?.stage || '');
  if (deal?.dead?.at || deal?.duplicateOf?.at || stage === 'cancelled' || stage === 'signed' || stage === 'funded') return [];
  const labels = new Set<string>();
  for (const item of missingItems(deal || {})) {
    const label = NEED_BY_CODE[item.code];
    if (label) labels.add(label);
  }
  const asking = stage === 'needs_info' || labels.size > 0;
  if (!isCashDeal(deal) && asking) {
    if (!hasDoc(deal, 'proof_income')) labels.add('Proof of income');
    if (!hasDoc(deal, 'proof_residence')) labels.add('Proof of residence');
  }
  if (referencesOutstanding(deal)) labels.add('References');
  if (downPaymentOutstanding(deal)) labels.add('Down payment');
  return CUSTOMER_NEED_LABELS.filter((label) => labels.has(label));
}

export function customerStage(deal: any): CustomerStatusStage {
  if (deal?.dead?.at || deal?.duplicateOf?.at || String(deal?.stage || '') === 'cancelled') return 'on_hold';
  // Follow Up keeps the customer-facing step the deal already had.
  const stage = String(deal?.stage || '') === 'follow_up' ? String(deal?.followUpFromStatus || 'picked_up') : String(deal?.stage || '');
  const base = BASE_STAGE[stage] || 'reviewing';
  if (stage === 'needs_info') return customerNeeds(deal).length ? 'needs_info' : 'reviewing';
  if (base === 'complete' || base === 'ready_to_sign') return base;
  if (customerNeeds(deal).length && (base === 'received' || base === 'reviewing' || base === 'approved')) return 'needs_info';
  return base;
}

export function customerFirstName(deal: any): string | null {
  const raw = String(deal?.customer?.firstName || '').trim();
  if (!raw) return null;
  return raw.split(/\s+/)[0] || null;
}

export function financeManagerFirstName(deal: any): string | null {
  const raw = String(deal?.financeManager?.name || '').trim();
  if (!raw || raw.includes('@')) return null;
  const first = raw.split(/\s+/)[0];
  if (!/^[A-Za-z][A-Za-z'.-]{0,39}$/.test(first)) return null;
  return first;
}

export function dealershipDisplayName(name: unknown): string {
  const trimmed = String(name || '').trim().replace(/\s+/g, ' ');
  return (trimmed || 'the dealership').slice(0, 80);
}

export function customerPhoneDisplay(value: unknown): string | null {
  const digits = String(value || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits.length === 10 ? digits : '';
  if (!ten) return null;
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}

export function customerStatusUrl(token: string): string {
  const base = String(process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw new ApiError(500, 'FRONTEND_URL is not configured');
  return `${base}/status/${encodeURIComponent(token)}`;
}

export function customerStatusTextBody(firstName: string | null, dealership: string, url: string): string {
  const who = (firstName || '').trim() || 'there';
  const dealer = dealershipDisplayName(dealership);
  return `Hi ${who}, here's where your deal with ${dealer} stands: ${url} Reply STOP to opt out.`;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as string);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function historyTimes(deal: any): Partial<Record<CustomerTimelineStage, string>> {
  const times: Partial<Record<CustomerTimelineStage, string>> = {};
  const rows = Array.isArray(deal?.stageHistory) ? deal.stageHistory : [];
  for (const row of rows) {
    const mapped = BASE_STAGE[String(row?.stage || '')];
    const at = iso(row?.enteredAt);
    if (!mapped || !at || times[mapped]) continue;
    times[mapped] = at;
  }
  return times;
}

export function toPublicDealStatus(deal: any, contact: DealershipContact): PublicDealStatus {
  const stage = customerStage(deal);
  const times = historyTimes(deal);
  if (stage === 'needs_info' && !times.needs_info) {
    const at = iso(deal?.stageEnteredAt);
    if (at) times.needs_info = at;
  }
  const year = Number(deal?.vehicle?.year);
  return {
    dealership: {
      name: dealershipDisplayName(contact?.name),
      phone: customerPhoneDisplay(contact?.phone) || null,
    },
    customerFirstName: customerFirstName(deal),
    vehicle: {
      year: Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null,
      make: textOrNull(deal?.vehicle?.make),
      model: textOrNull(deal?.vehicle?.model),
    },
    stage,
    timeline: CUSTOMER_STATUS_TIMELINE.map((key) => ({
      stage: key,
      label: TIMELINE_LABELS[key],
      at: times[key] || null,
      current: stage === key,
    })),
    needs: customerNeeds(deal),
    nextStep: CUSTOMER_NEXT_STEP[stage],
    financeManagerFirstName: financeManagerFirstName(deal),
  };
}

function textOrNull(value: unknown): string | null {
  const text = String(value || '').trim();
  return text ? text.slice(0, 60) : null;
}

export function customerPhone(deal: any): string {
  return String(deal?.customer?.phone || '').trim();
}

export function linkWasActive(deal: any): boolean {
  const link = deal?.customerStatusLink;
  return !!(link && (link.tokenHash || link.expiresAt) && !link.revokedAt);
}

function actorForAudit(actor: StatusActor | null, deal: any): Actor | null {
  if (!actor?.id || !Types.ObjectId.isValid(String(actor.id))) return null;
  return {
    id: String(actor.id),
    name: actor.name || 'Deal Desk',
    role: 'employee',
    orgId: String(deal?.organizationId || actor.orgId || ''),
  };
}

function plain(deal: any) {
  if (deal && typeof deal.toObject === 'function') return deal.toObject();
  return { ...(deal || {}) };
}

export async function findDealByStatusToken(token: string, now = new Date()) {
  if (!isStatusToken(token)) return null;
  const tokenHash = hashStatusToken(token);
  const deal = await DealDeskDeal.findOne({ 'customerStatusLink.tokenHash': tokenHash }).select(PUBLIC_DEAL_SELECT);
  if (!deal) return null;
  const link = (deal as any).customerStatusLink;
  if (!tokenMatches(token, link?.tokenHash) || !linkIsUsable(deal, link, now)) return null;
  return deal;
}

export async function dealershipPublicContact(orgId: unknown): Promise<DealershipContact> {
  const id = String(orgId || '');
  if (!Types.ObjectId.isValid(id)) return { name: 'the dealership', phone: null };
  const orgFilter = new Types.ObjectId(id);
  const [org, main] = await Promise.all([
    Organization.findById(orgFilter).select('name').lean(),
    DealershipPhoneNumber.findOne({ organizationId: orgFilter, kind: 'main' }).select('number').lean(),
  ]);
  return {
    name: dealershipDisplayName((org as any)?.name),
    phone: customerPhoneDisplay((main as any)?.number),
  };
}

export async function issueCustomerStatusLink(deal: any, actor: StatusActor | null, now = new Date()) {
  const issued = createStatusToken();
  const expiresAt = statusLinkExpiresAt(deal, now);
  const rotated = linkWasActive(deal);
  const previous = deal?.customerStatusLink || {};
  const createdBy = previous.createdBy || (actor?.id && Types.ObjectId.isValid(String(actor.id))
    ? { id: new Types.ObjectId(String(actor.id)), name: actor?.name || 'Deal Desk' }
    : { name: actor?.name || 'Deal Desk' });
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, organizationId: deal.organizationId },
    {
      $set: {
        customerStatusLink: {
          tokenHash: issued.tokenHash,
          expiresAt,
          revokedAt: null,
          createdAt: previous.createdAt || now,
          createdBy,
          updatedAt: now,
          pendingAutoText: false,
        },
        lastActivityAt: now,
      },
    },
    { new: true },
  );
  if (!updated) throw new ApiError(409, 'This deal just changed. Refresh and try again.');
  const action = rotated ? 'customer_status_link_rotated' : 'customer_status_link_created';
  await logEvent(updated, actorForAudit(actor, updated), action, { expiresAt: expiresAt.toISOString() });
  const who = actor?.name || 'Deal Desk';
  await postSystemMessage(updated, rotated ? `${who} rotated the customer status link.` : `${who} created a customer status link.`);
  return { url: customerStatusUrl(issued.token), expiresAt, action, tokenHash: issued.tokenHash };
}

export async function revokeCustomerStatusLink(deal: any, actor: StatusActor | null, now = new Date()) {
  if (!linkWasActive(deal)) throw new ApiError(404, 'There is no customer status link to revoke.');
  const updated = await DealDeskDeal.findOneAndUpdate(
    {
      _id: deal._id,
      organizationId: deal.organizationId,
      'customerStatusLink.revokedAt': null,
    },
    {
      $set: {
        'customerStatusLink.revokedAt': now,
        'customerStatusLink.updatedAt': now,
        'customerStatusLink.pendingAutoText': false,
        lastActivityAt: now,
      },
      $unset: { 'customerStatusLink.tokenHash': '' },
    },
    { new: true },
  );
  if (!updated) throw new ApiError(404, 'There is no customer status link to revoke.');
  await logEvent(updated, actorForAudit(actor, updated), 'customer_status_link_revoked', {});
  await postSystemMessage(updated, `${actor?.name || 'Deal Desk'} revoked the customer status link.`);
  return { revoked: true as const };
}

export async function markStatusTextSent(deal: any, actor: StatusActor | null, expiresAt: Date) {
  await logEvent(deal, actorForAudit(actor, deal), 'customer_status_texted', {
    expiresAt: expiresAt.toISOString(),
    channel: 'sms',
  });
  await postSystemMessage(deal, `${actor?.name || 'Deal Desk'} texted the customer a status link.`);
}

export async function markStatusAutoText(deal: any, expiresAt: Date | null, outcome: 'sent' | 'skipped', reason?: string) {
  await logEvent(deal, null, outcome === 'sent' ? 'customer_status_auto_texted' : 'customer_status_auto_text_skipped', {
    ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
    channel: 'sms',
    ...(reason ? { reason } : {}),
  });
  if (outcome === 'sent') await postSystemMessage(deal, 'Texted the customer a status update.');
}

export function stageSnapshot(current: any, previous: { stage?: string; dead?: unknown }) {
  return { ...plain(current), stage: previous.stage, dead: previous.dead ?? null };
}

export type AutoTextDecision =
  | { action: 'skip'; reason: 'disabled' | 'unchanged' | 'no_phone' | 'opted_out' }
  | { action: 'defer' }
  | { action: 'send' };

export function decideCustomerStatusAutoText(input: {
  statusEnabled: boolean;
  autoEnabled: boolean;
  previous: any;
  current: any;
  phone: string;
  optedOut: boolean;
  withinHours: boolean;
}): AutoTextDecision {
  if (!input.statusEnabled || !input.autoEnabled) return { action: 'skip', reason: 'disabled' };
  if (customerStage(input.previous) === customerStage(input.current)) return { action: 'skip', reason: 'unchanged' };
  if (!input.phone) return { action: 'skip', reason: 'no_phone' };
  if (input.optedOut) return { action: 'skip', reason: 'opted_out' };
  if (!input.withinHours) return { action: 'defer' };
  return { action: 'send' };
}
