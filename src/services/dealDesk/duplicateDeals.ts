/**
 * Close a Deal Desk deal as a duplicate of another deal.
 *
 * Duplicates leave every board, count, metric and sweep. They stay readable
 * by direct link. Closing never writes DealersCloud and never texts or emails
 * the customer. The kept deal's stage, Finance Manager and financials stay put.
 */
import { Types } from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import { DealDeskMessage } from '../../models/DealDeskSupport.model';
import { ApiError } from '../../utils/ApiError';
import { DEAL_STAGES, type DealStage } from './constants';
import type { Actor, Roles } from './access';
import { emitDealChanged } from './realtime';
import { logEvent, postSystemMessage } from './queue';

/** Mongo clause: deal is not closed as a duplicate. Missing and null both match. */
export const NOT_DUPLICATE = { 'duplicateOf.at': null } as const;

/** Counted on the desk: not Dead and not a closed duplicate. */
export const COUNTED_DEAL = { 'dead.at': null, 'duplicateOf.at': null } as const;

export function isClosedDuplicate(deal: { duplicateOf?: { at?: unknown } | null } | null | undefined): boolean {
  return !!deal?.duplicateOf?.at;
}

export function notDuplicate<T extends Record<string, unknown>>(filter: T): T & typeof NOT_DUPLICATE {
  return { ...filter, ...NOT_DUPLICATE };
}

export function countedDeal<T extends Record<string, unknown>>(filter: T): T & typeof COUNTED_DEAL {
  return { ...filter, ...COUNTED_DEAL };
}

/** Admins, managers and Finance Managers. Salespeople cannot close or reopen. */
export function canCloseDuplicate(roles: Pick<Roles, 'isAdmin' | 'isManager' | 'isFm'>): boolean {
  return !!(roles.isAdmin || roles.isManager || roles.isFm);
}

export function assertCanCloseDuplicate(roles: Pick<Roles, 'isAdmin' | 'isManager' | 'isFm'>) {
  if (!canCloseDuplicate(roles)) throw new ApiError(403, 'Only an admin or a Finance Manager can close or reopen a duplicate deal.');
}

const STAGE_RANK: Record<string, number> = {
  funded: 100,
  signed: 90,
  in_fi: 80,
  working: 70,
  offered: 60,
  ready_for_fi: 50,
  structured: 40,
  processing: 30,
  picked_up: 25,
  needs_info: 20,
  submitted: 15,
  follow_up: 12,
  draft: 5,
  cancelled: 1,
};

const LIVE_FOR_FINDER = new Set(['draft', 'submitted', 'picked_up', 'processing', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'working', 'in_fi', 'signed', 'follow_up']);

export function normalizeCustomerName(customer: { firstName?: unknown; lastName?: unknown } | null | undefined): string {
  return `${String(customer?.firstName || '').trim()} ${String(customer?.lastName || '').trim()}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizePhoneLast10(phone: unknown): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

export function normalizeEmail(email: unknown): string {
  return String(email || '').trim().toLowerCase();
}

export function dcDealNumberOf(deal: { dcDealNumber?: unknown; externalRefs?: { dealersCloud?: { dealId?: unknown } } } | null | undefined): string | null {
  const n = deal?.dcDealNumber;
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) return String(n);
  const id = String(deal?.externalRefs?.dealersCloud?.dealId || '').trim();
  return id || null;
}

export interface DuplicateFinderDeal {
  id: string;
  dealNumber: number;
  stage: string;
  financeManager?: { id?: string; name?: string } | null;
  createdAt?: Date | string | null;
  dcDealNumber?: string | null;
  customerName: string;
  nameKey: string;
  phoneKey: string;
  emailKey: string;
  dead?: boolean;
}

export interface DuplicateFinderGroup {
  matchOn: Array<'name' | 'phone' | 'email'>;
  matchWhy: string[];
  suggestedKeep: number;
  suggestedKeepWhy: string;
  deals: Array<{
    dealNumber: number;
    stage: string;
    financeManager: string | null;
    createdAt: string | null;
    dcDealNumber: string | null;
    customerName: string;
  }>;
}

function keepScore(deal: DuplicateFinderDeal): number {
  const rank = STAGE_RANK[deal.stage] || 0;
  const dc = deal.dcDealNumber ? 1 : 0;
  const created = deal.createdAt ? new Date(deal.createdAt).getTime() : 0;
  // Rank dominates, then DC-linked, then newest.
  return rank * 1e15 + dc * 1e14 + created;
}

export function suggestKeep(deals: DuplicateFinderDeal[]): { dealNumber: number; why: string } {
  const ranked = [...deals].sort((a, b) => keepScore(b) - keepScore(a) || a.dealNumber - b.dealNumber);
  const best = ranked[0];
  const reasons: string[] = [];
  if (best.stage === 'funded') reasons.push('funded');
  else reasons.push(`most advanced stage (${best.stage})`);
  if (best.dcDealNumber) reasons.push(`DealersCloud deal ${best.dcDealNumber}`);
  const newer = ranked.filter((d) => d.dealNumber !== best.dealNumber);
  if (!reasons.includes('funded') && !best.dcDealNumber && newer.length) reasons.push('newest among remaining ties');
  return { dealNumber: best.dealNumber, why: reasons.join('; ') };
}

function unionFind(ids: string[]) {
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (id: string): string => {
    const p = parent.get(id) || id;
    if (p !== id) parent.set(id, find(p));
    return parent.get(id) || id;
  };
  const union = (a: string, b: string) => {
    const pa = find(a);
    const pb = find(b);
    if (pa !== pb) parent.set(pa, pb);
  };
  return { find, union };
}

/** Group projected deals that share a normalized name, phone or email. Writes nothing. */
export function groupLikelyDuplicates(rows: DuplicateFinderDeal[]): DuplicateFinderGroup[] {
  const usable = rows.filter((row) => row.nameKey || row.phoneKey || row.emailKey);
  const { find, union } = unionFind(usable.map((row) => row.id));
  const byName = new Map<string, string[]>();
  const byPhone = new Map<string, string[]>();
  const byEmail = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, id: string) => {
    if (!key) return;
    const list = map.get(key) || [];
    list.push(id);
    map.set(key, list);
  };
  for (const row of usable) {
    push(byName, row.nameKey, row.id);
    push(byPhone, row.phoneKey, row.id);
    push(byEmail, row.emailKey, row.id);
  }
  const link = (map: Map<string, string[]>) => {
    for (const ids of map.values()) {
      for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
    }
  };
  link(byName);
  link(byPhone);
  link(byEmail);

  const buckets = new Map<string, DuplicateFinderDeal[]>();
  for (const row of usable) {
    const root = find(row.id);
    const list = buckets.get(root) || [];
    list.push(row);
    buckets.set(root, list);
  }

  const groups: DuplicateFinderGroup[] = [];
  for (const deals of buckets.values()) {
    if (deals.length < 2) continue;
    if (!deals.some((d) => LIVE_FOR_FINDER.has(d.stage))) continue;
    const matchOn: Array<'name' | 'phone' | 'email'> = [];
    const matchWhy: string[] = [];
    const names = new Map<string, number[]>();
    const phones = new Map<string, number[]>();
    const emails = new Map<string, number[]>();
    for (const d of deals) {
      if (d.nameKey) names.set(d.nameKey, [...(names.get(d.nameKey) || []), d.dealNumber]);
      if (d.phoneKey) phones.set(d.phoneKey, [...(phones.get(d.phoneKey) || []), d.dealNumber]);
      if (d.emailKey) emails.set(d.emailKey, [...(emails.get(d.emailKey) || []), d.dealNumber]);
    }
    for (const [key, nums] of names) if (nums.length > 1) { matchOn.push('name'); matchWhy.push(`same customer name “${key}”`); }
    for (const [key, nums] of phones) if (nums.length > 1) { matchOn.push('phone'); matchWhy.push(`same phone ending ${key}`); }
    for (const [key, nums] of emails) if (nums.length > 1) { matchOn.push('email'); matchWhy.push(`same email ${key}`); }
    if (!matchOn.length) continue;
    const keep = suggestKeep(deals);
    groups.push({
      matchOn: [...new Set(matchOn)],
      matchWhy,
      suggestedKeep: keep.dealNumber,
      suggestedKeepWhy: keep.why,
      deals: deals
        .slice()
        .sort((a, b) => a.dealNumber - b.dealNumber)
        .map((d) => ({
          dealNumber: d.dealNumber,
          stage: d.stage,
          financeManager: d.financeManager?.name || null,
          createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
          dcDealNumber: d.dcDealNumber || null,
          customerName: d.customerName,
        })),
    });
  }
  return groups.sort((a, b) => a.deals[0].dealNumber - b.deals[0].dealNumber);
}

const FINDER_SELECT = 'dealNumber stage financeManager createdAt dcDealNumber externalRefs.dealersCloud.dealId customer.firstName customer.lastName customer.phone customer.email dead.at';

export function projectFinderDeal(row: any): DuplicateFinderDeal {
  const customerName = [row.customer?.firstName, row.customer?.lastName].filter(Boolean).join(' ').trim() || 'Unnamed customer';
  return {
    id: String(row._id),
    dealNumber: Number(row.dealNumber) || 0,
    stage: String(row.stage || ''),
    financeManager: row.financeManager ? { id: row.financeManager.id ? String(row.financeManager.id) : undefined, name: row.financeManager.name } : null,
    createdAt: row.createdAt || null,
    dcDealNumber: dcDealNumberOf(row),
    customerName,
    nameKey: normalizeCustomerName(row.customer),
    phoneKey: normalizePhoneLast10(row.customer?.phone),
    emailKey: normalizeEmail(row.customer?.email),
    dead: !!row.dead?.at,
  };
}

/** Lean org scan for the admin finder. Projection only — no full deal documents. */
export async function findLikelyDuplicates(orgId: string): Promise<{ groups: DuplicateFinderGroup[]; scanned: number }> {
  const org = new Types.ObjectId(orgId);
  const rows: any[] = await DealDeskDeal.aggregate([
    { $match: { organizationId: org, ...NOT_DUPLICATE } },
    {
      $project: {
        dealNumber: 1,
        stage: 1,
        financeManager: 1,
        createdAt: 1,
        dcDealNumber: 1,
        'externalRefs.dealersCloud.dealId': 1,
        'customer.firstName': 1,
        'customer.lastName': 1,
        'customer.phone': 1,
        'customer.email': 1,
        'dead.at': 1,
      },
    },
  ]);
  return { groups: groupLikelyDuplicates(rows.map(projectFinderDeal)), scanned: rows.length };
}

export async function lookupDealsForKeep(orgId: string, q: string, excludeDealId?: string) {
  const query = String(q || '').trim();
  if (!query) return [];
  const filter: Record<string, unknown> = { organizationId: new Types.ObjectId(orgId), ...NOT_DUPLICATE };
  if (excludeDealId && Types.ObjectId.isValid(excludeDealId)) filter._id = { $ne: new Types.ObjectId(excludeDealId) };
  const rx = { $regex: query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const ors: Record<string, unknown>[] = [{ 'customer.firstName': rx }, { 'customer.lastName': rx }];
  const asNum = Number(query.replace(/^#/, ''));
  if (Number.isInteger(asNum) && asNum > 0) ors.push({ dealNumber: asNum });
  filter.$or = ors;
  const rows: any[] = await DealDeskDeal.find(filter)
    .select('dealNumber stage customer.firstName customer.lastName')
    .sort({ dealNumber: -1 })
    .limit(12)
    .lean();
  return rows.map((row) => ({
    id: String(row._id),
    dealNumber: row.dealNumber,
    stage: row.stage,
    customerName: [row.customer?.firstName, row.customer?.lastName].filter(Boolean).join(' ').trim() || 'Unnamed customer',
  }));
}

function person(actor: Actor) {
  return { id: new Types.ObjectId(actor.id), name: actor.name };
}

async function loadOrgDealByNumber(orgId: unknown, dealNumber: number) {
  return DealDeskDeal.findOne({ organizationId: orgId, dealNumber });
}

export interface CloseDuplicateInput {
  keepDealNumber: number;
  reason?: string;
  mergeThread?: boolean;
}

export interface CloseDuplicatePreview {
  dup: number;
  keep: number;
  ok: boolean;
  skipReason?: string;
  mergeThread: boolean;
  reason: string | null;
  dupStage?: string;
  keepStage?: string;
  keepCustomerName?: string;
}

export async function previewCloseDuplicate(dup: any, input: CloseDuplicateInput): Promise<CloseDuplicatePreview> {
  const keepDealNumber = Number(input.keepDealNumber);
  const mergeThread = input.mergeThread === true;
  const reason = input.reason ? String(input.reason).trim().slice(0, 500) : '';
  const base: CloseDuplicatePreview = { dup: dup.dealNumber, keep: keepDealNumber, ok: false, mergeThread, reason: reason || null };
  if (!Number.isInteger(keepDealNumber) || keepDealNumber < 1) return { ...base, skipReason: 'Keep deal number is required.' };
  if (keepDealNumber === dup.dealNumber) return { ...base, skipReason: 'A deal cannot be a duplicate of itself.' };
  if (isClosedDuplicate(dup)) return { ...base, skipReason: `Deal #${dup.dealNumber} is already closed as a duplicate.` };
  const keep: any = await loadOrgDealByNumber(dup.organizationId, keepDealNumber);
  if (!keep) return { ...base, skipReason: `Deal #${keepDealNumber} was not found.` };
  if (isClosedDuplicate(keep)) return { ...base, skipReason: `Deal #${keepDealNumber} is itself closed as a duplicate.` };
  return {
    ...base,
    ok: true,
    dupStage: dup.stage,
    keepStage: keep.stage,
    keepCustomerName: [keep.customer?.firstName, keep.customer?.lastName].filter(Boolean).join(' ').trim() || 'Unnamed customer',
  };
}

async function mergeThreadAndNotes(dup: any, keep: any, actor: Actor) {
  const messages: any[] = await DealDeskMessage.find({ dealId: dup._id }).sort({ createdAt: 1 }).limit(500).lean();
  const copiedIds: Types.ObjectId[] = [];
  for (const msg of messages) {
    const created = await DealDeskMessage.create({
      organizationId: keep.organizationId,
      dealId: keep._id,
      kind: msg.kind || 'user',
      authorId: msg.authorId,
      authorName: msg.authorName,
      body: `[Merged from #${dup.dealNumber}] ${msg.body}`.slice(0, 4000),
      mergedFromDealNumber: dup.dealNumber,
      mergedFromDealId: dup._id,
      mergedFromMessageId: msg._id,
    });
    copiedIds.push(created._id);
  }

  let notesCopied = 0;
  if (dup.needsInfoNote) {
    await postSystemMessage(keep, `[Merged from #${dup.dealNumber}] Needs-info note: ${dup.needsInfoNote}`);
    notesCopied += 1;
  }
  if (dup.cancelReason) {
    await postSystemMessage(keep, `[Merged from #${dup.dealNumber}] Cancel reason: ${dup.cancelReason}`);
    notesCopied += 1;
  }

  await postSystemMessage(keep, `${actor.name} merged the thread from duplicate deal #${dup.dealNumber} (${copiedIds.length} message${copiedIds.length === 1 ? '' : 's'}).`);
  return { messagesCopied: copiedIds.length, notesCopied, copiedMessageIds: copiedIds.map(String) };
}

export async function closeDealAsDuplicate(dup: any, actor: Actor, input: CloseDuplicateInput) {
  const preview = await previewCloseDuplicate(dup, input);
  if (!preview.ok) throw new ApiError(400, preview.skipReason || 'That pair cannot be closed.');
  const keep: any = await loadOrgDealByNumber(dup.organizationId, preview.keep);
  if (!keep) throw new ApiError(404, `Deal #${preview.keep} was not found.`);

  const now = new Date();
  const reason = preview.reason;
  let mergeResult = { messagesCopied: 0, notesCopied: 0, copiedMessageIds: [] as string[] };
  if (preview.mergeThread) mergeResult = await mergeThreadAndNotes(dup, keep, actor);

  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: dup._id, organizationId: dup.organizationId, 'duplicateOf.at': null },
    {
      $set: {
        duplicateOf: {
          at: now,
          by: person(actor),
          reason: reason || undefined,
          keepDealId: keep._id,
          keepDealNumber: keep.dealNumber,
          fromStage: dup.stage,
          fromFinanceManager: dup.financeManager || undefined,
          mergedThread: preview.mergeThread,
          mergedMessageIds: mergeResult.copiedMessageIds,
        },
        lastActivityAt: now,
      },
    },
    { new: true },
  );
  if (!updated) throw new ApiError(409, 'The deal just changed — refresh and try again.');

  await DealDeskDeal.updateOne(
    { _id: keep._id, organizationId: keep.organizationId },
    {
      $push: {
        closedDuplicates: {
          dealId: dup._id,
          dealNumber: dup.dealNumber,
          at: now,
          by: person(actor),
          reason: reason || undefined,
        },
      },
      $set: { lastActivityAt: now },
    },
  );

  const why = reason ? ` Reason: ${reason}` : '';
  await logEvent(updated, actor, 'closed_as_duplicate', {
    keepDealNumber: keep.dealNumber,
    keepDealId: String(keep._id),
    reason: reason || undefined,
    mergedThread: preview.mergeThread,
    stage: dup.stage,
  });
  await logEvent(keep, actor, 'duplicate_closed_into_this_deal', {
    duplicateDealNumber: dup.dealNumber,
    duplicateDealId: String(dup._id),
    reason: reason || undefined,
    mergedThread: preview.mergeThread,
  });
  await postSystemMessage(updated, `${actor.name} closed this deal as a duplicate of #${keep.dealNumber}.${why}`);
  await postSystemMessage(keep, `${actor.name} closed #${dup.dealNumber} as a duplicate of this deal.${why}`);
  emitDealChanged(updated, 'closed_as_duplicate');
  emitDealChanged(keep, 'duplicate_closed_into_this_deal');
  import('./vehicleSoldGuard')
    .then(({ releaseSoldFlagsFromDeal }) => releaseSoldFlagsFromDeal(updated))
    .catch((err) => console.error('[deal-desk] releasing sold flags failed', err));
  return { deal: updated, keep, preview, merge: mergeResult };
}

export async function reopenDuplicateDeal(deal: any, actor: Actor, note?: string) {
  if (!isClosedDuplicate(deal)) throw new ApiError(409, 'This deal isn’t closed as a duplicate.');
  const was = deal.duplicateOf;
  const updated = await DealDeskDeal.findOneAndUpdate(
    { _id: deal._id, organizationId: deal.organizationId, 'duplicateOf.at': { $ne: null } },
    { $set: { duplicateOf: null, lastActivityAt: new Date() } },
    { new: true },
  );
  if (!updated) throw new ApiError(409, 'The deal just changed — refresh and try again.');

  if (was?.keepDealId) {
    await DealDeskDeal.updateOne(
      { _id: was.keepDealId, organizationId: deal.organizationId },
      { $pull: { closedDuplicates: { dealNumber: deal.dealNumber } }, $set: { lastActivityAt: new Date() } },
    );
  }

  // Merged copies stay on the kept deal. They are already marked merged from #X.
  await logEvent(updated, actor, 'reopened_duplicate', {
    keepDealNumber: was?.keepDealNumber,
    reason: was?.reason,
    mergedThread: !!was?.mergedThread,
    stage: updated.stage,
    financeManager: updated.financeManager?.name,
    note: note || undefined,
  });
  await postSystemMessage(
    updated,
    `${actor.name} reopened this deal to ${updated.stage}${updated.financeManager?.name ? ` with ${updated.financeManager.name}` : ''}.${note ? ` ${note}` : ''}${was?.mergedThread ? ` Thread copies merged into #${was.keepDealNumber} were left in place and stay marked as merged from #${deal.dealNumber}.` : ''}`,
  );
  emitDealChanged(updated, 'reopened_duplicate');
  if (updated.stage === 'signed' || updated.stage === 'funded') {
    import('./vehicleSoldGuard')
      .then(({ propagateSoldFromDeal }) => propagateSoldFromDeal(updated))
      .catch((err) => console.error('[deal-desk] vehicle sold propagate failed', err));
  }
  return updated;
}

export async function bulkCloseDuplicates(
  orgId: string,
  actor: Actor,
  pairs: Array<{ dup: number; keep: number; reason?: string; mergeThread?: boolean }>,
  dryRun = true,
) {
  const results: Array<CloseDuplicatePreview & { closed?: boolean }> = [];
  for (const pair of pairs || []) {
    const dupNumber = Number(pair?.dup);
    const keepNumber = Number(pair?.keep);
    if (!Number.isInteger(dupNumber) || dupNumber < 1) {
      results.push({ dup: dupNumber, keep: keepNumber, ok: false, skipReason: 'Duplicate deal number is required.', mergeThread: pair?.mergeThread === true, reason: pair?.reason || null });
      continue;
    }
    const dup: any = await loadOrgDealByNumber(new Types.ObjectId(orgId), dupNumber);
    if (!dup) {
      results.push({ dup: dupNumber, keep: keepNumber, ok: false, skipReason: `Deal #${dupNumber} was not found.`, mergeThread: pair?.mergeThread === true, reason: pair?.reason || null });
      continue;
    }
    const preview = await previewCloseDuplicate(dup, { keepDealNumber: keepNumber, reason: pair?.reason, mergeThread: pair?.mergeThread });
    if (!preview.ok || dryRun) {
      results.push({ ...preview, closed: false });
      continue;
    }
    try {
      await closeDealAsDuplicate(dup, actor, { keepDealNumber: keepNumber, reason: pair?.reason, mergeThread: pair?.mergeThread });
      results.push({ ...preview, closed: true });
    } catch (err: any) {
      results.push({ ...preview, ok: false, skipReason: err?.message || 'Close failed.', closed: false });
    }
  }
  return { dryRun: dryRun !== false, results };
}

export const FINDER_PROJECTION_FIELDS = FINDER_SELECT;
export const FINDER_STAGES = DEAL_STAGES as readonly DealStage[];
