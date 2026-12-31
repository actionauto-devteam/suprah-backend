/**
 * Governed lender-rule versions. History entries are append-only.
 * Evaluation uses a rule only when its status is active and now is inside
 * its effective dates. A future rate-sheet parser should call
 * `proposeRuleChange` and leave approval to an approver.
 */
import type { LenderEligibilityRule } from './lenderEligibility';

export const FM_NOTES_SEEDED_AT = new Date('2026-12-18T12:00:00.000Z');
export const FM_NOTES_SEED_REASON = 'Seeded from FM notes on Dec 18, 2026';
export const DEFAULT_STALE_DAYS = 90;
export const DEFAULT_APPROVER_ROLES = ['admin'] as const;

export type LenderRuleStatus = 'active' | 'proposed' | 'expired' | 'rejected';
export type LenderRuleSourceKind = 'fm_note' | 'rate_sheet' | 'lender_rep';
export type LenderRuleHistoryAction = 'seeded' | 'proposed' | 'approved' | 'rejected' | 'expired' | 'verified';

export interface LenderRuleSource {
  kind: LenderRuleSourceKind;
  reference?: string;
  attachmentUrl?: string;
}

export interface RuleActor {
  id?: string | null;
  name?: string | null;
}

export interface LenderRuleHistoryEntry {
  at: Date;
  actorId: string | null;
  actorName: string | null;
  action: LenderRuleHistoryAction;
  reason: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface GovernedLenderRule extends LenderEligibilityRule {
  version?: number;
  status?: LenderRuleStatus;
  owner?: string | null;
  effectiveFrom?: Date | string | null;
  effectiveTo?: Date | string | null;
  source?: LenderRuleSource;
  lastVerifiedAt?: Date | string | null;
  lastVerifiedBy?: string | null;
  history?: LenderRuleHistoryEntry[];
  supersedes?: string | null;
}

export interface AppliedLenderRule {
  id?: string;
  version?: number;
  status: LenderRuleStatus;
  source?: LenderRuleSource;
  lastVerifiedAt: string | null;
  stale: boolean;
  effectiveFrom?: string;
  effectiveTo?: string | null;
}

export interface ApproverSettings {
  lenderRuleApproverRoles?: string[] | null;
  lenderRuleApproverIds?: unknown[] | null;
  lenderRuleStaleDays?: number | null;
}

const BODY_KEYS = [
  'shortName',
  'membershipRequired',
  'membershipHow',
  'membershipRequirement',
  'geographicEligibility',
  'states',
  'residencyStates',
  'employerEligibility',
  'employers',
  'requirement',
  'outOfState',
  'establishedCreditRequired',
  'rankingAdjustments',
  'firstTimeBuyer',
  'minEmploymentMonths',
  'minResidenceMonths',
  'minCreditHistoryMonths',
  'minScore',
  'maxTerm',
  'maxLtv',
  'maxDti',
  'maxMileage',
  'minModelYear',
] as const;

function at(value: Date | string | null | undefined): Date | undefined {
  if (value == null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function clone<T>(value: T): T {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function ruleSnapshot(rule: GovernedLenderRule | null | undefined): Record<string, unknown> | null {
  if (!rule) return null;
  const out: Record<string, unknown> = {};
  for (const key of BODY_KEYS) if (rule[key] !== undefined) out[key] = clone(rule[key]);
  if (rule.status) out.status = rule.status;
  if (rule.version != null) out.version = rule.version;
  if (rule.effectiveFrom) out.effectiveFrom = at(rule.effectiveFrom)?.toISOString();
  if (rule.effectiveTo) out.effectiveTo = at(rule.effectiveTo)?.toISOString();
  if (rule.source) out.source = clone(rule.source);
  if (rule.owner !== undefined) out.owner = rule.owner;
  if (rule.lastVerifiedAt) out.lastVerifiedAt = at(rule.lastVerifiedAt)?.toISOString();
  return out;
}

function historyEntry(action: LenderRuleHistoryAction, actor: RuleActor | null, reason: string, when: Date, before: GovernedLenderRule | null, after: GovernedLenderRule | null): LenderRuleHistoryEntry {
  return {
    at: when,
    actorId: actor?.id ?? null,
    actorName: actor?.name ?? null,
    action,
    reason,
    before: ruleSnapshot(before),
    after: ruleSnapshot(after),
  };
}

function withHistory(rule: GovernedLenderRule, entry: LenderRuleHistoryEntry): LenderRuleHistoryEntry[] {
  return [...(rule.history || []).map((item) => ({ ...item })), entry];
}

/** Missing status means a caller-supplied test or legacy rule and stays in force. */
export function isRuleInForce(rule: GovernedLenderRule | null | undefined, now: Date = new Date()): boolean {
  if (!rule || rule.active === false) return false;
  if (rule.status && rule.status !== 'active') return false;
  const from = at(rule.effectiveFrom);
  if (from && from.getTime() > now.getTime()) return false;
  const to = at(rule.effectiveTo);
  if (to && to.getTime() <= now.getTime()) return false;
  return true;
}

export function staleAfterDays(settings?: ApproverSettings | null): number {
  const days = settings?.lenderRuleStaleDays;
  return typeof days === 'number' && Number.isFinite(days) && days > 0 ? days : DEFAULT_STALE_DAYS;
}

export function isRuleStale(rule: GovernedLenderRule | null | undefined, now: Date = new Date(), staleDays = DEFAULT_STALE_DAYS): boolean {
  if (!rule || (rule.status == null && rule.lastVerifiedAt == null)) return false;
  const verified = at(rule.lastVerifiedAt);
  if (!verified) return true;
  return now.getTime() - verified.getTime() >= staleDays * 24 * 60 * 60 * 1000;
}

export function normalizeRuleSource(source: unknown): LenderRuleSource | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const kind = (source as LenderRuleSource).kind;
  if (kind !== 'fm_note' && kind !== 'rate_sheet' && kind !== 'lender_rep') return undefined;
  const reference = typeof (source as LenderRuleSource).reference === 'string' ? (source as LenderRuleSource).reference!.trim() : '';
  const attachmentUrl = typeof (source as LenderRuleSource).attachmentUrl === 'string' ? (source as LenderRuleSource).attachmentUrl!.trim() : '';
  return { kind, ...(reference ? { reference } : {}), ...(attachmentUrl ? { attachmentUrl } : {}) };
}

export function appliedRuleView(rule: GovernedLenderRule & { _id?: unknown }, now: Date = new Date(), staleDays = DEFAULT_STALE_DAYS): AppliedLenderRule {
  return {
    id: rule._id != null ? String(rule._id) : undefined,
    version: rule.version,
    status: rule.status || 'active',
    source: normalizeRuleSource(rule.source),
    lastVerifiedAt: at(rule.lastVerifiedAt)?.toISOString() ?? null,
    stale: isRuleStale(rule, now, staleDays),
    effectiveFrom: at(rule.effectiveFrom)?.toISOString(),
    effectiveTo: at(rule.effectiveTo)?.toISOString() ?? null,
  };
}

/** One in-force rule per lender: the latest effectiveFrom wins. */
export function selectInForceRules<T extends GovernedLenderRule & { lenderId?: unknown }>(rules: T[], now: Date = new Date()): T[] {
  const byLender = new Map<string, T>();
  for (const rule of rules) {
    if (rule.lenderId == null || !isRuleInForce(rule, now)) continue;
    const key = String(rule.lenderId);
    const current = byLender.get(key);
    const from = at(rule.effectiveFrom)?.getTime() ?? 0;
    const currentFrom = current ? at(current.effectiveFrom)?.getTime() ?? 0 : -1;
    if (!current || from >= currentFrom) byLender.set(key, rule);
  }
  return [...byLender.values()];
}

export function approverConfig(settings?: ApproverSettings | null): { roles: string[]; userIds: string[] } {
  const roles = (settings?.lenderRuleApproverRoles || []).map((role) => String(role).trim()).filter(Boolean);
  const userIds = (settings?.lenderRuleApproverIds || []).map((id) => String(id)).filter(Boolean);
  return { roles: roles.length || userIds.length ? roles : [...DEFAULT_APPROVER_ROLES], userIds };
}

export function isLenderRuleApprover(actor: { id: string; role: string }, settings?: ApproverSettings | null): boolean {
  const config = approverConfig(settings);
  return config.roles.includes(actor.role) || config.userIds.includes(actor.id);
}

function applyPatch(base: GovernedLenderRule | null, patch: Record<string, unknown>, unset: string[] = []): GovernedLenderRule {
  const next: GovernedLenderRule = { ...(base || {}) };
  for (const key of ['_id', 'organizationId', 'lenderId', 'createdAt', 'updatedAt', '__v', 'history', 'id']) delete (next as Record<string, unknown>)[key];
  for (const key of unset) {
    if (key.includes('.')) {
      const [head, child] = key.split('.');
      const group = { ...((next as Record<string, any>)[head] || {}) };
      delete group[child];
      (next as Record<string, any>)[head] = group;
    } else {
      delete (next as Record<string, unknown>)[key];
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key.includes('.')) {
      const [head, child] = key.split('.');
      (next as Record<string, any>)[head] = { ...((next as Record<string, any>)[head] || {}), [child]: value };
    } else {
      (next as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

export function seedGovernedRule(body: LenderEligibilityRule, version = 1): GovernedLenderRule {
  const seeded: GovernedLenderRule = {
    ...body,
    source: normalizeRuleSource(body.source) || { kind: 'fm_note', reference: 'FM notes, Dec 18, 2026' },
    status: 'active',
    active: true,
    version,
    owner: null,
    effectiveFrom: FM_NOTES_SEEDED_AT,
    effectiveTo: null,
    lastVerifiedAt: FM_NOTES_SEEDED_AT,
    lastVerifiedBy: null,
    history: [],
  };
  seeded.history = [historyEntry('seeded', null, FM_NOTES_SEED_REASON, FM_NOTES_SEEDED_AT, null, seeded)];
  return seeded;
}

export function proposeRuleChange(input: {
  current?: GovernedLenderRule | null;
  patch: Record<string, unknown>;
  unset?: string[];
  actor: RuleActor;
  reason: string;
  effectiveFrom?: Date | string | null;
  now?: Date;
  nextVersion: number;
  supersedes?: string | null;
}): GovernedLenderRule {
  const now = input.now || new Date();
  const proposed = applyPatch(input.current || null, input.patch, input.unset);
  proposed.status = 'proposed';
  proposed.active = false;
  proposed.version = input.nextVersion;
  proposed.owner = input.actor.id ?? null;
  proposed.effectiveFrom = at(input.effectiveFrom) || now;
  proposed.effectiveTo = null;
  proposed.lastVerifiedAt = null;
  proposed.lastVerifiedBy = null;
  proposed.supersedes = input.supersedes ?? null;
  proposed.history = [];
  proposed.history = [historyEntry('proposed', input.actor, input.reason, now, input.current || null, proposed)];
  return proposed;
}

export function approveProposedRule(input: {
  current?: GovernedLenderRule | null;
  proposed: GovernedLenderRule;
  actor: RuleActor;
  reason?: string;
  now?: Date;
}): { current: GovernedLenderRule | null; proposed: GovernedLenderRule } {
  const now = input.now || new Date();
  const from = at(input.proposed.effectiveFrom) || now;
  const proposed: GovernedLenderRule = { ...input.proposed, status: 'active', active: true, effectiveFrom: from, history: withHistory(input.proposed, historyEntry('approved', input.actor, input.reason || 'Approved', now, input.current || null, { ...input.proposed, status: 'active', effectiveFrom: from })) };
  let current: GovernedLenderRule | null = null;
  if (input.current) {
    const expiredNow = from.getTime() <= now.getTime();
    current = {
      ...input.current,
      effectiveTo: from,
      status: expiredNow ? 'expired' : input.current.status || 'active',
      active: expiredNow ? false : input.current.active !== false,
    };
    current.history = withHistory(input.current, historyEntry('expired', input.actor, input.reason || `Expired when version ${proposed.version} takes effect`, now, input.current, current));
  }
  return { current, proposed };
}

export function rejectProposedRule(input: { proposed: GovernedLenderRule; actor: RuleActor; reason: string; now?: Date }): GovernedLenderRule {
  const now = input.now || new Date();
  const rejected: GovernedLenderRule = { ...input.proposed, status: 'rejected', active: false };
  rejected.history = withHistory(input.proposed, historyEntry('rejected', input.actor, input.reason, now, input.proposed, rejected));
  return rejected;
}

export function expireRule(input: { rule: GovernedLenderRule; actor: RuleActor; reason: string; effectiveTo?: Date | string | null; now?: Date }): GovernedLenderRule {
  const now = input.now || new Date();
  const to = at(input.effectiveTo) || now;
  const expired: GovernedLenderRule = { ...input.rule, status: 'expired', active: false, effectiveTo: to };
  expired.history = withHistory(input.rule, historyEntry('expired', input.actor, input.reason, now, input.rule, expired));
  return expired;
}

/** Touches verification only. The rule body in the history after-snapshot matches the before-snapshot. */
export function verifyRule(input: { rule: GovernedLenderRule; actor: RuleActor; reason?: string; now?: Date }): GovernedLenderRule {
  const now = input.now || new Date();
  const verified: GovernedLenderRule = { ...input.rule, lastVerifiedAt: now, lastVerifiedBy: input.actor.id ?? null };
  verified.history = withHistory(input.rule, historyEntry('verified', input.actor, input.reason || 'Verified', now, input.rule, verified));
  return verified;
}
