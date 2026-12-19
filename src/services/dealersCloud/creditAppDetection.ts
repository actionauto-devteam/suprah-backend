/**
 * DealersCloud credit-application detection for ADF email intake.
 *
 * Add a row to CREDIT_APP_RULES to recognize another shape. Rules see the
 * provider, lead type, subject, comments, and the email text that sits
 * above the ADF. They do not treat a normal vehicle lead as a credit app
 * just because the shopper mentioned financing.
 */
import { envEnabled } from '../../utils/envFlag';

export const CREDIT_APP_LABEL = 'Credit Application';

export const DEALERS_CLOUD_CREDIT_APP_DEALS_ENV = 'DEALERS_CLOUD_CREDIT_APP_DEALS';
export const DEALERS_CLOUD_CREDIT_APP_AUTO_SUBMIT_ENV = 'DEALERS_CLOUD_CREDIT_APP_AUTO_SUBMIT';

/** On unless DEALERS_CLOUD_CREDIT_APP_DEALS is false, 0, off, or no. */
export function dealersCloudCreditAppDealsEnabled(): boolean {
  return envEnabled(DEALERS_CLOUD_CREDIT_APP_DEALS_ENV);
}

/** On unless DEALERS_CLOUD_CREDIT_APP_AUTO_SUBMIT is false, 0, off, or no. */
export function dealersCloudCreditAppAutoSubmitEnabled(): boolean {
  return envEnabled(DEALERS_CLOUD_CREDIT_APP_AUTO_SUBMIT_ENV);
}

export interface CreditAppDetectionInput {
  provider?: string;
  vendor?: string;
  source?: string;
  leadType?: string;
  subject?: string;
  comments?: string;
  /** Plain text that appears before the ADF block in the email. */
  preface?: string;
}

export interface CreditAppRule {
  id: string;
  description: string;
  matches: (input: CreditAppDetectionInput) => boolean;
}

export interface CreditAppDetection {
  matched: boolean;
  ruleId?: string;
}

const CREDIT_APP_NAME = /^\s*credit application\s*$/i;
const DIGITAL_DEAL = /credit\s*app(?:lication)?\s*[-–—]\s*digital\s*deal/i;
const LABELED_CREDIT_APP = /(?:lead\s*type|provider|source)\s*[:\-]\s*credit application\b/i;

function field(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isCreditApplicationName(value: unknown): boolean {
  return CREDIT_APP_NAME.test(field(value));
}

function haystack(input: CreditAppDetectionInput, keys: Array<keyof CreditAppDetectionInput>): string {
  return keys.map((key) => field(input[key])).filter(Boolean).join('\n');
}

/**
 * Ordered list. The first match wins and is stored on the lead and deal
 * so a later rule can be added without guessing which signal fired.
 */
export const CREDIT_APP_RULES: CreditAppRule[] = [
  {
    id: 'provider_credit_application',
    description: 'ADF provider, source, lead type, or subject is exactly "Credit Application".',
    matches: (input) => [input.provider, input.source, input.leadType, input.subject].some(isCreditApplicationName),
  },
  {
    id: 'labeled_credit_application',
    description: 'A lead-type, provider, or source label in the subject, comments, or email preface says "Credit Application".',
    matches: (input) => LABELED_CREDIT_APP.test(haystack(input, ['subject', 'comments', 'preface'])),
  },
  {
    id: 'cargurus_credit_app_digital_deal',
    description: 'CarGurus "- Credit App - Digital Deal" leads, including ones whose ADF lead type is "Vehicle Lead".',
    matches: (input) => DIGITAL_DEAL.test(haystack(input, ['provider', 'vendor', 'source', 'leadType', 'subject', 'comments', 'preface'])),
  },
];

export function detectDealersCloudCreditApp(input: CreditAppDetectionInput): CreditAppDetection {
  const rule = CREDIT_APP_RULES.find((candidate) => {
    try {
      return candidate.matches(input);
    } catch {
      return false;
    }
  });
  return rule ? { matched: true, ruleId: rule.id } : { matched: false };
}

export function prefaceBeforeAdf(body: string): string {
  if (!body) return '';
  const at = body.search(/<\?adf|<adf[\s>]|<prospect[\s>]/i);
  const head = at > 0 ? body.slice(0, at) : '';
  return head.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1500);
}

const SENSITIVE_XML_TAGS = [
  'ssn',
  'socialsecurity',
  'socialsecuritynumber',
  'dateofbirth',
  'birthdate',
  'birthday',
  'dob',
  'driverslicense',
  'driverlicense',
  'licensenumber',
  'dlnumber',
  'income',
  'grossincome',
  'monthlyincome',
  'annualincome',
  'otherincome',
  'salary',
  'wage',
  'wages',
];

/** Drop ADF elements that carry credit-file data so they never become lead fields. */
export function stripSensitiveAdfNodes(xml: string): string {
  if (!xml) return '';
  let out = xml;
  for (const tag of SENSITIVE_XML_TAGS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), '');
    out = out.replace(new RegExp(`<${tag}\\b[^>]*/>`, 'gi'), '');
  }
  return out;
}

/**
 * Remove SSN, date of birth, income, and driver's license values from text
 * we are about to store. Phone numbers and VINs are left alone.
 */
export function redactSensitiveCreditText(text: string): string {
  if (!text) return '';
  let out = stripSensitiveAdfNodes(text);
  out = out.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[redacted]');
  out = out.replace(/\b(ssn|social security(?: number)?)\b(\s*[:#-]?\s*)\d{3}-?\d{2}-?\d{4}/gi, '$1$2[redacted]');
  out = out.replace(
    /\b(date of birth|birth date|birthdate|dob|d\.o\.b\.)\b(\s*[:#-]?\s*)(?:\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2},?\s+\d{4})/gi,
    '$1$2[redacted]',
  );
  out = out.replace(
    /\b((?:gross|net|monthly|annual|yearly)\s+)?(income|salary|wages)\b(\s*[:#-]?\s*|\s+is\s+)\$?\d[\d,]*(?:\.\d{2})?/gi,
    '$1$2$3[redacted]',
  );
  out = out.replace(
    /\b(driver'?s?\s*license(?:\s*(?:number|#|no\.?))?|dl\s*(?:number|#|no\.?)|license\s*(?:number|#|no\.?))\b(\s*[:#-]?\s*)[A-Za-z0-9][A-Za-z0-9-]{2,}/gi,
    '$1$2[redacted]',
  );
  return out;
}

const PLACEHOLDER_NAMES = new Set([
  'unknown', 'customer', 'guest', 'user', 'buyer', 'shopper', 'test', 'lead', 'none', 'na', 'noname',
  'anonymous', 'visitor', 'client', 'prospect',
]);

export function normalizePersonName(value: unknown): string {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function compactName(value: string): string {
  return normalizePersonName(value).replace(/ /g, '');
}

export interface NamedLead {
  leadId: string;
  firstName?: string;
  lastName?: string;
  createdAt?: Date | string | null;
}

export interface PersonName {
  first: string;
  last: string;
}

export function personName(first?: unknown, last?: unknown): PersonName | null {
  const firstName = normalizePersonName(first);
  const lastName = normalizePersonName(last);
  if (firstName.length < 2 || PLACEHOLDER_NAMES.has(firstName)) return null;
  return { first: firstName, last: lastName && !PLACEHOLDER_NAMES.has(lastName) ? lastName : '' };
}

/** True when both sides have a real name and either the first or last name differs. */
export function creditAppNamesConflict(
  contact: { firstName?: string; lastName?: string },
  lead: { firstName?: string; lastName?: string },
): boolean {
  const incoming = personName(contact.firstName, contact.lastName);
  const existing = personName(lead.firstName, lead.lastName);
  if (!incoming || !existing) return false;
  if (incoming.first !== existing.first) return true;
  if (incoming.last && existing.last && incoming.last !== existing.last) return true;
  return false;
}

export type CreditAppLeadChoice =
  | { action: 'keep' }
  | { action: 'append'; leadId: string }
  | { action: 'review'; reason: 'contact_name_mismatch' };

/**
 * Among open leads that already share an email or phone: attach when the
 * applicant's name matches, and send the inquiry to review when the name is
 * someone else. A shared family email must not pull a co-applicant onto
 * another person's lead. A lead with no usable name is not a conflict.
 */
export function chooseCreditAppLead(
  contact: { firstName?: string; lastName?: string },
  leads: NamedLead[],
): CreditAppLeadChoice {
  if (!personName(contact.firstName, contact.lastName) || !leads.length) return { action: 'keep' };
  const conflicts = leads.filter((lead) => creditAppNamesConflict(contact, lead));
  const matches = leads.filter((lead) => personName(lead.firstName, lead.lastName) && !creditAppNamesConflict(contact, lead));
  if (matches.length) {
    const newest = [...matches].sort((a, b) => {
      const at = (lead: NamedLead) => {
        const time = lead.createdAt ? new Date(lead.createdAt).getTime() : 0;
        return Number.isFinite(time) ? time : 0;
      };
      return at(b) - at(a) || String(b.leadId).localeCompare(String(a.leadId));
    })[0];
    return { action: 'append', leadId: newest.leadId };
  }
  if (conflicts.length) return { action: 'review', reason: 'contact_name_mismatch' };
  return { action: 'keep' };
}

export interface StaffName {
  id: string;
  name: string;
  email?: string;
}

export interface SalespersonAlias {
  alias: string;
  fullName: string;
}

/** Nicknames DealersCloud sends. The full name still has to match one Suprah user. */
export const SALESPERSON_ALIASES: SalespersonAlias[] = [
  { alias: 'LJ', fullName: 'Leonardo Filadoro' },
];

export type StaffMatch =
  | { status: 'matched'; id: string; name: string }
  | { status: 'unmatched'; reason: 'blank' | 'no_match' | 'ambiguous' | 'alias_unmapped' };

function uniqueByFullName(staff: StaffName[], fullName: string): StaffName[] {
  const key = normalizePersonName(fullName);
  if (!key) return [];
  return staff.filter((person) => normalizePersonName(person.name) === key);
}

export interface DealersCloudRef {
  id?: string;
  source: string;
  provider?: string;
  leadType?: string;
  ruleId?: string;
}

export interface CreditAppCoApplicant {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  relationship: 'co-applicant';
}

function contactPiece(value: unknown, max = 120): string {
  const text = redactSensitiveCreditText(typeof value === 'string' ? value : '').replace(/\[redacted\]/g, '').trim();
  return text.slice(0, max);
}

/** Name, email, and phone only. Drops anything that looks like credit-file data. */
export function safeCoApplicants(people: unknown): CreditAppCoApplicant[] {
  if (!Array.isArray(people)) return [];
  const out: CreditAppCoApplicant[] = [];
  for (const person of people) {
    if (!person || typeof person !== 'object') continue;
    const row = person as Record<string, unknown>;
    const firstName = contactPiece(row.firstName, 80);
    const lastName = contactPiece(row.lastName, 80);
    const email = contactPiece(row.email, 160);
    const phone = contactPiece(row.phone, 40);
    if (!firstName && !lastName && !email && !phone) continue;
    out.push({
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      relationship: 'co-applicant',
    });
  }
  return out.slice(0, 5);
}

function coApplicantKey(person: CreditAppCoApplicant): string {
  return [
    normalizePersonName(person.firstName),
    normalizePersonName(person.lastName),
    String(person.email || '').trim().toLowerCase(),
    String(person.phone || '').replace(/\D/g, ''),
  ].join('|');
}

export function mergeCoApplicants(existing: unknown, incoming: CreditAppCoApplicant[]): CreditAppCoApplicant[] {
  const merged = safeCoApplicants(existing);
  for (const person of incoming) {
    const key = coApplicantKey(person);
    if (!merged.some((item) => coApplicantKey(item) === key)) merged.push(person);
  }
  return merged.slice(0, 5);
}

export function coApplicantNote(people: CreditAppCoApplicant[]): string {
  const lines = people.map((person) => {
    const name = [person.firstName, person.lastName].filter(Boolean).join(' ') || 'Co-applicant';
    const contact = [person.email, person.phone].filter(Boolean).join(', ');
    return contact ? `${name} (${contact})` : name;
  });
  return `Co-applicant on this DealersCloud credit application: ${lines.join('; ')}.`;
}

export interface CreditAppAdfFields {
  provider?: string;
  vendor?: string;
  source?: string;
  leadType?: string;
  comments?: string;
  parsedContent?: string;
  salespersonName?: string;
  dealersCloudProspectId?: string;
  dealersCloudProspectSource?: string;
  coApplicants?: Array<{ firstName?: string; lastName?: string; email?: string; phone?: string }>;
}

export interface PreparedCreditApp<T extends CreditAppAdfFields = CreditAppAdfFields> {
  adf: T;
  body?: string;
  detection: CreditAppDetection;
  sourceProvider: 'DealersCloud';
  salespersonName?: string;
  ref: DealersCloudRef;
  leadDraft: Record<string, unknown>;
}

/**
 * When the feature flag is on and the ADF is a credit app, redact sensitive
 * credit data and describe the lead fields intake should store. Returns null
 * when the flag is off or the message is not a credit app, so ordinary ADF
 * intake stays unchanged.
 */
export function prepareDealersCloudCreditApp<T extends CreditAppAdfFields>(input: {
  adf: T;
  subject?: string;
  body?: string;
}): PreparedCreditApp<T> | null {
  if (!dealersCloudCreditAppDealsEnabled()) return null;
  const preface = prefaceBeforeAdf(input.body || '');
  const detection = detectDealersCloudCreditApp({
    provider: input.adf.provider,
    vendor: input.adf.vendor,
    source: input.adf.source,
    leadType: input.adf.leadType,
    subject: input.subject,
    comments: input.adf.comments,
    preface,
  });
  if (!detection.matched || !detection.ruleId) return null;
  const comments = redactSensitiveCreditText(input.adf.comments || '');
  const parsedContent = redactSensitiveCreditText(input.adf.parsedContent || '');
  const coApplicants = safeCoApplicants(input.adf.coApplicants);
  const id = String(input.adf.dealersCloudProspectId || '').trim();
  const ref: DealersCloudRef = {
    ...(id ? { id, source: input.adf.dealersCloudProspectSource || 'DealersCloud' } : { source: 'DealersCloud' }),
    provider: field(input.adf.provider) || undefined,
    leadType: field(input.adf.leadType) || undefined,
    ruleId: detection.ruleId,
  };
  const storedRef: DealersCloudRef = {
    source: ref.source,
    ...(ref.id ? { id: ref.id } : {}),
    ...(ref.provider ? { provider: ref.provider } : {}),
    ...(ref.leadType ? { leadType: ref.leadType } : {}),
  };
  return {
    adf: { ...input.adf, comments, parsedContent },
    body: input.body !== undefined ? redactSensitiveCreditText(input.body) : undefined,
    detection,
    sourceProvider: 'DealersCloud',
    salespersonName: field(input.adf.salespersonName) || undefined,
    ref,
    leadDraft: {
      dealersCloudCreditApp: true,
      ...(field(input.adf.salespersonName) ? { dealersCloudSalespersonName: field(input.adf.salespersonName) } : {}),
      labels: [CREDIT_APP_LABEL],
      externalRefs: { dealersCloud: storedRef },
      ...(coApplicants.length ? { coApplicants } : {}),
    },
  };
}

export function matchStaffByName(
  rawName: unknown,
  staff: StaffName[],
  aliases: SalespersonAlias[] = SALESPERSON_ALIASES,
): StaffMatch {
  const normalized = normalizePersonName(rawName);
  if (!normalized) return { status: 'unmatched', reason: 'blank' };
  const compact = compactName(normalized);
  const alias = aliases.find((entry) => compactName(entry.alias) === compact || normalizePersonName(entry.alias) === normalized);
  if (alias) {
    const hits = uniqueByFullName(staff, alias.fullName);
    if (hits.length === 1) return { status: 'matched', id: hits[0].id, name: hits[0].name };
    return { status: 'unmatched', reason: hits.length > 1 ? 'ambiguous' : 'alias_unmapped' };
  }
  const full = uniqueByFullName(staff, normalized);
  if (full.length === 1) return { status: 'matched', id: full[0].id, name: full[0].name };
  if (full.length > 1) return { status: 'unmatched', reason: 'ambiguous' };
  const token = normalized.split(' ');
  if (token.length === 1 && token[0].length >= 2) {
    const first = staff.filter((person) => normalizePersonName(person.name).split(' ')[0] === token[0]);
    if (first.length === 1) return { status: 'matched', id: first[0].id, name: first[0].name };
    if (first.length > 1) return { status: 'unmatched', reason: 'ambiguous' };
  }
  return { status: 'unmatched', reason: 'no_match' };
}
