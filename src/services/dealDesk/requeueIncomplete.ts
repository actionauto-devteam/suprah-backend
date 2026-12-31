/**
 * One-time selection for incomplete Deal Desk deals already on the live desk.
 *
 * Runtime code does not pull deals back. This module is for the cleanup
 * script only. Default is dry-run; writing requires an explicit apply flag.
 */
import { DealStage } from './constants';
import { isDealIncomplete, submitMissing } from './completeness';
import { leadOwnerCandidateIds, ownerFromLead, type DealOwner } from './ownerFallback';

export const REQUEUE_STAGES: DealStage[] = [
  'submitted',
  'picked_up',
  'processing',
  'needs_info',
  'structured',
  'ready_for_fi',
  'offered',
  'working',
];

export const REQUEUE_EXCLUDED_STAGES: DealStage[] = ['in_fi', 'signed', 'funded', 'cancelled', 'follow_up'];

const STAFF_TOUCH_MS = 24 * 60 * 60 * 1000;

export interface RequeueDeal {
  _id?: unknown;
  dealNumber?: number;
  stage?: string;
  dead?: { at?: Date | string | null } | null;
  salesperson?: { id?: unknown; name?: string } | null;
  createdBy?: { id?: unknown; name?: string } | null;
  reviewer?: { id?: unknown } | null;
  financeManager?: { id?: unknown } | null;
  customer?: { firstName?: string; leadId?: unknown } | null;
  lastActivityAt?: Date | string | null;
  updatedAt?: Date | string | null;
  stageHistory?: { actorId?: unknown; enteredAt?: Date | string }[];
}

export interface StaffTouch {
  actorId?: unknown;
  createdAt?: Date | string | null;
  at?: Date | string | null;
}

export interface RequeueDecision {
  include: boolean;
  reason: string;
  missing: { code: string; label: string }[];
}

const idOf = (value: unknown) => (value == null ? '' : String(value));

export function staffIdsFromSettings(settings: {
  reviewerIds?: unknown[];
  financeManagerIds?: unknown[];
  managerIds?: unknown[];
} | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const list of [settings?.reviewerIds, settings?.financeManagerIds, settings?.managerIds]) {
    for (const id of list || []) if (id) ids.add(String(id));
  }
  return ids;
}

function touchedAt(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** True when an FM or desk user wrote an audit event or stage move in the last 24 hours. */
export function staffTouchedRecently(
  deal: RequeueDeal,
  staffIds: Set<string>,
  events: StaffTouch[] = [],
  now = Date.now(),
): boolean {
  const cutoff = now - STAFF_TOUCH_MS;
  for (const event of events) {
    const actor = idOf(event.actorId);
    if (actor && staffIds.has(actor) && touchedAt(event.createdAt || event.at) >= cutoff) return true;
  }
  for (const entry of deal.stageHistory || []) {
    const actor = idOf(entry.actorId);
    if (actor && staffIds.has(actor) && touchedAt(entry.enteredAt) >= cutoff) return true;
  }
  const reviewer = idOf(deal.reviewer?.id);
  const fm = idOf(deal.financeManager?.id);
  if ((reviewer && staffIds.has(reviewer)) || (fm && staffIds.has(fm))) {
    if (touchedAt(deal.lastActivityAt || deal.updatedAt) >= cutoff) return true;
  }
  return false;
}

export function requeueDecision(
  deal: RequeueDeal,
  opts: { staffIds: Set<string>; events?: StaffTouch[]; now?: number },
): RequeueDecision {
  const missing = submitMissing(deal).map((item) => ({ code: item.code, label: item.label }));
  if (deal.dead?.at) return { include: false, reason: 'dead', missing };
  if ((deal as { duplicateOf?: { at?: unknown } | null }).duplicateOf?.at) return { include: false, reason: 'duplicate', missing };
  const stage = String(deal.stage || '');
  if (REQUEUE_EXCLUDED_STAGES.includes(stage as DealStage)) return { include: false, reason: 'excluded_stage', missing };
  if (!REQUEUE_STAGES.includes(stage as DealStage)) return { include: false, reason: 'not_on_desk', missing };
  if (!isDealIncomplete(deal)) return { include: false, reason: 'complete', missing };
  if (staffTouchedRecently(deal, opts.staffIds, opts.events || [], opts.now)) {
    return { include: false, reason: 'staff_touched_recently', missing };
  }
  return { include: true, reason: 'incomplete', missing };
}

export function dryRunLine(deal: RequeueDeal, ownerName: string, missing: { label: string }[]): string {
  const first = String(deal.customer?.firstName || '').trim() || 'Unknown';
  const labels = missing.map((item) => item.label).join(', ') || 'none';
  return `#${deal.dealNumber ?? '?'}  ${first}  ${deal.stage || '?'}  owner=${ownerName || 'none'}  Missing: ${labels}`;
}

export async function resolveRequeueOwner(
  organizationId: string,
  deal: RequeueDeal,
  lead: { assignedTo?: unknown; onlineRep?: unknown; salesRep?: unknown } | null,
): Promise<DealOwner | null> {
  if (deal.salesperson?.id) {
    return { id: String(deal.salesperson.id), name: String(deal.salesperson.name || '') };
  }
  if (deal.createdBy?.id) {
    return { id: String(deal.createdBy.id), name: String(deal.createdBy.name || '') };
  }
  if (lead && leadOwnerCandidateIds(lead).length) return ownerFromLead(organizationId, lead);
  return null;
}
