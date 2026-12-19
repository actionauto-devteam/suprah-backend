/**
 * Who a Deal Desk thread message is actually tagging.
 *
 * Structured ids win when the client sends them (or embeds
 * `@[Name](userId)` tokens, the same shape Feeds already uses). `@Name`
 * text is also matched against the org roster so a plain typed mention
 * still resolves. An alias that belongs to more than one person is skipped
 * so a shared first name cannot fan a deal preview out to the wrong people.
 */
import { extractMentions, stripMentionTokens } from '../../utils/feedMentions';
import { Actor, canViewDeal, rolesFor } from './access';

const OBJECT_ID = /^[a-fA-F0-9]{24}$/;
const MAX_STRUCTURED = 50;
const PREVIEW_MAX = 120;

export interface MentionPerson {
  id: string;
  organizationId: string;
  fullName?: string | null;
  username?: string | null;
  role?: string | null;
  isActive?: boolean | null;
}

export interface MentionDeal {
  salesperson?: { id?: unknown } | null;
  createdBy?: { id?: unknown } | null;
  reviewer?: { id?: unknown } | null;
  financeManager?: { id?: unknown } | null;
}

export interface MentionSettings {
  reviewerIds?: unknown[] | null;
  financeManagerIds?: unknown[] | null;
  managerIds?: unknown[] | null;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMentionText(value: string): string {
  return stripMentionTokens(value || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ');
}

function mentionBoundaryRegex(alias: string): RegExp | null {
  const normalized = alias.trim().replace(/\s+/g, ' ');
  if (normalized.length < 2 || normalized.toLowerCase() === 'all') return null;
  return new RegExp(
    `(^|[^\\p{L}\\p{N}_@])@\\s*${escapeRegex(normalized).replace(/\\ /g, '\\s+')}(?=$|[^\\p{L}\\p{N}_])`,
    'iu',
  );
}

function aliasesFor(person: { fullName?: string | null; username?: string | null }): string[] {
  const aliases = new Set<string>();
  const username = String(person.username || '').trim();
  if (username) aliases.add(username);
  const full = String(person.fullName || '').trim().replace(/\s+/g, ' ');
  if (full) aliases.add(full);
  const parts = full.split(' ').filter(Boolean);
  if (parts[0]) aliases.add(parts[0]);
  if (parts.length >= 2) aliases.add(`${parts[0]} ${parts[parts.length - 1]}`);
  return [...aliases];
}

/** Ids the client named explicitly, plus `@[Name](id)` tokens in the body. */
export function structuredMentionIds(mentions: unknown, body: string): string[] {
  const ids = new Set<string>();
  const push = (value: unknown) => {
    const id = String(value ?? '').trim().toLowerCase();
    if (OBJECT_ID.test(id)) ids.add(id);
  };
  const list = Array.isArray(mentions) ? mentions.slice(0, MAX_STRUCTURED) : [];
  for (const item of list) {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      push(record.id ?? record.userId ?? record._id);
    } else {
      push(item);
    }
  }
  for (const id of extractMentions(body || '').userIds) ids.add(id);
  return [...ids];
}

/** Unique `@alias` matches. Shared aliases (two people named Alex) match nobody. */
export function mentionIdsFromNames(
  body: string,
  people: Array<{ id: string; fullName?: string | null; username?: string | null }>,
): string[] {
  const text = normalizeMentionText(body);
  if (!text.includes('@')) return [];
  const owners = new Map<string, { alias: string; ids: Set<string> }>();
  for (const person of people) {
    for (const alias of aliasesFor(person)) {
      const key = alias.toLowerCase();
      const row = owners.get(key) || { alias, ids: new Set<string>() };
      row.ids.add(person.id);
      owners.set(key, row);
    }
  }
  const matched = new Set<string>();
  for (const row of owners.values()) {
    if (row.ids.size !== 1) continue;
    const rx = mentionBoundaryRegex(row.alias);
    if (rx && rx.test(text)) matched.add([...row.ids][0]);
  }
  return [...matched];
}

function actorOf(person: MentionPerson, orgId: string): Actor {
  const role = person.role === 'manager' || person.role === 'admin' ? person.role : 'employee';
  return {
    id: person.id,
    name: String(person.fullName || person.username || 'User'),
    role,
    orgId,
  };
}

/**
 * Same organization, allowed to view this deal, not the author (or a linked
 * identity of the author). Structured ids and unique @names are unioned.
 */
export function resolveMentionRecipients(input: {
  body: string;
  mentions?: unknown;
  authorIds: Iterable<string>;
  orgId: string;
  deal: MentionDeal;
  settings: MentionSettings;
  people: MentionPerson[];
}): string[] {
  const authorIds = new Set([...input.authorIds].map((id) => String(id || '').trim().toLowerCase()).filter(Boolean));
  const orgId = String(input.orgId);
  const people = input.people.map((person) => ({ ...person, id: String(person.id || '').trim().toLowerCase() }));
  const deal = {
    salesperson: input.deal.salesperson || undefined,
    createdBy: input.deal.createdBy || undefined,
    reviewer: input.deal.reviewer || undefined,
    financeManager: input.deal.financeManager || undefined,
  };
  const eligible = people.filter((person) => {
    if (!person?.id || !OBJECT_ID.test(person.id)) return false;
    if (String(person.organizationId) !== orgId) return false;
    if (person.isActive === false) return false;
    if (authorIds.has(person.id)) return false;
    const actor = actorOf(person, orgId);
    return canViewDeal(actor, rolesFor(actor, input.settings as any), deal);
  });
  const allowed = new Set(eligible.map((person) => person.id));
  const chosen = new Set<string>();
  for (const id of structuredMentionIds(input.mentions, input.body)) {
    if (allowed.has(id)) chosen.add(id);
  }
  for (const id of mentionIdsFromNames(input.body, eligible)) chosen.add(id);
  return [...chosen];
}

/**
 * Short preview for a lock screen. SSN, DOB, and card/credit-score values
 * are removed before the cut so a truncated bubble cannot keep them.
 */
export function mentionPreview(body: string, max = PREVIEW_MAX): string {
  const plain = redactSensitive(normalizeMentionText(body)).replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  if (plain.length <= max) return plain;
  return `${plain.slice(0, max - 1).trimEnd()}…`;
}

function redactSensitive(text: string): string {
  return text
    .replace(
      /\b(?:ssn|social\s+security(?:\s+number)?|d\.?o\.?b\.?|date\s+of\s+birth|birth\s*date|birthday|born\s+on|credit\s*score|fico|beacon)\b\s*[:#-]?\s*\S+/gi,
      '[redacted]',
    )
    .replace(/\b(?:ssn|social\s+security(?:\s+number)?)\b[^0-9]{0,16}\d{9}\b/gi, '[redacted]')
    .replace(/\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/g, '[redacted]')
    .replace(/\b\d(?:[ -]?\d){12,18}\b/g, '[redacted]');
}

export function dealDeskMentionUrl(dealId: string, frontendUrl: string): string {
  const base = String(frontendUrl || '').trim().replace(/\/+$/, '');
  return `${base}/crm/deal-desk/${dealId}`;
}

/**
 * Web push body the Deal Desk composer opens. `data` is only the absolute
 * deal URL and the deal id — no message id, no conversation id, no second url.
 * APNs copies those same `data` fields onto the native alert.
 */
export function buildDealDeskMentionPush(input: {
  dealNumber: number | string;
  authorName: string;
  body: string;
  dealId: string;
  frontendUrl: string;
}): {
  title: string;
  body: string;
  tag: string;
  data: { url: string; dealId: string };
} {
  const author = String(input.authorName || '').trim().slice(0, 80) || 'Someone';
  const url = dealDeskMentionUrl(input.dealId, input.frontendUrl);
  const preview = mentionPreview(input.body) || 'You were mentioned in a deal thread.';
  return {
    title: `Deal #${input.dealNumber} - ${author} mentioned you`,
    body: preview,
    tag: `deal-mention:${input.dealId}`,
    data: { url, dealId: input.dealId },
  };
}
