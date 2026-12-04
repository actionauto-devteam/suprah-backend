import { withoutSendErrorPrefix } from './telnyxDeliveryErrors';

export type SmsFailureCategory = 'invalid_number' | 'landline' | 'blocked' | 'carrier_rejected' | 'unknown';

export interface SmsFailureDescription {
  friendlyMessage: string;
  category: SmsFailureCategory;
}

interface TelnyxErrorEntry {
  code?: string;
  title?: string;
  detail?: string;
}

const INVALID_NUMBER: SmsFailureDescription = { friendlyMessage: "This number couldn't be reached — it may be invalid.", category: 'invalid_number' };
const NUMBER_TYPE: SmsFailureDescription = { friendlyMessage: "This number can't get texts from this text line. Call or email the customer instead.", category: 'invalid_number' };
const LANDLINE: SmsFailureDescription = { friendlyMessage: "This looks like a landline and can't receive text messages.", category: 'landline' };
const SPAM: SmsFailureDescription = { friendlyMessage: 'The carrier blocked this text as spam. Call or email the customer instead.', category: 'blocked' };
const LINE_BLOCKED_AS_SPAM: SmsFailureDescription = { friendlyMessage: 'The carrier blocked this text line as spam, so more texts from it may fail. Call or email the customer instead, and tell your admin.', category: 'blocked' };
const OPTED_OUT: SmsFailureDescription = { friendlyMessage: 'This customer opted out of texts (replied STOP), so the carrier blocked this text.', category: 'blocked' };
const SENDING_LIMIT: SmsFailureDescription = { friendlyMessage: 'Too many texts went out from this line, so this one was not sent. Try again later.', category: 'carrier_rejected' };
const LINE_SETUP: SmsFailureDescription = { friendlyMessage: "This text line can't send texts right now. Tell your admin.", category: 'unknown' };
const CONTENT_REJECTED: SmsFailureDescription = { friendlyMessage: "The carrier didn't accept this text. Try a shorter, simpler text.", category: 'carrier_rejected' };
const NOT_DELIVERED: SmsFailureDescription = { friendlyMessage: "The customer's carrier didn't deliver this text. Try again later or call the customer.", category: 'carrier_rejected' };
const UNKNOWN_FAILURE: SmsFailureDescription = { friendlyMessage: 'This message could not be delivered.', category: 'unknown' };

const CODE_GROUPS: Array<[SmsFailureDescription, string[]]> = [
  [LANDLINE, ['40001']],
  [SPAM, ['40002', '40015', '40017', '40322']],
  [LINE_BLOCKED_AS_SPAM, ['40003']],
  [OPTED_OUT, ['40300']],
  [INVALID_NUMBER, ['40012', '40310']],
  [NUMBER_TYPE, ['40301', '40319']],
  [SENDING_LIMIT, ['40011', '40014', '40016', '40018', '40318']],
  [LINE_SETUP, [
    '20012', '40010', '40013', '40019', '40020', '40100', '40150', '40151', '40155', '40305', '40306', '40307', '40309',
    '40311', '40312', '40313', '40314', '40315', '40320', '40321', '40323', '40325', '40329', '40330', '40331', '40333',
  ]],
  [CONTENT_REJECTED, ['40009', '40302', '40304', '40308', '40316', '40317', '40328']],
  [NOT_DELIVERED, ['40004', '40005', '40006', '40008']],
];

const CODE_MESSAGES = new Map<string, SmsFailureDescription>(
  CODE_GROUPS.flatMap(([description, codes]) => codes.map((code): [string, SmsFailureDescription] => [code, description])),
);

function classifyByKeywords(text: string): SmsFailureDescription | null {
  const lower = text.toLowerCase();
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return { friendlyMessage: "The texting service took too long to answer, so this text may not have gone out. Check the conversation before trying again.", category: 'unknown' };
  }
  if (/\bstop\b/.test(lower)) return OPTED_OUT;
  if (lower.includes('spam')) return lower.includes('permanent') ? LINE_BLOCKED_AS_SPAM : SPAM;
  if (lower.includes('landline') || lower.includes('not sms capable') || lower.includes('non-sms') || lower.includes('not routable')) {
    return LANDLINE;
  }
  if (lower.includes('invalid') && (lower.includes('to') || lower.includes('destination') || lower.includes('number'))) {
    return INVALID_NUMBER;
  }
  if (lower.includes('block')) {
    return { friendlyMessage: 'This message was blocked by the carrier or the customer opted out.', category: 'blocked' };
  }
  if (lower.includes('unreachable') || lower.includes('undeliverable') || lower.includes('reject')) {
    return { friendlyMessage: "This message couldn't be delivered to this number.", category: 'carrier_rejected' };
  }
  return null;
}

function plainValue(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function savedErrors(errorDetail: string): TelnyxErrorEntry[] {
  const text = withoutSendErrorPrefix(errorDetail);
  try {
    const parsed = JSON.parse(text);
    const entries: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.errors) ? parsed.errors : [];
    return entries
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
      .map((entry) => ({ code: plainValue(entry.code), title: plainValue(entry.title), detail: plainValue(entry.detail) }));
  } catch {
    return Array.from(text.matchAll(/"code"\s*:\s*"?(\d+)/g), (match) => ({ code: match[1] }));
  }
}

/** Turns the raw Telnyx `errorDetail` already captured on a failed
 *  CommunicationMessage into a short, user-friendly line — never shown raw
 *  to a normal user. Purely reactive over data that's already there; does
 *  not attempt to validate a number before sending. */
export function describeSmsFailure(errorDetail?: string | null): SmsFailureDescription | null {
  if (!errorDetail) return null;

  const entries = savedErrors(errorDetail);
  const byCode = entries.map((entry) => (entry.code ? CODE_MESSAGES.get(entry.code) : undefined)).find(Boolean);
  if (byCode) return byCode;
  const words = entries.map((entry) => [entry.title, entry.detail].filter(Boolean).join(' ')).filter(Boolean);
  if (!words.length) return classifyByKeywords(errorDetail) || UNKNOWN_FAILURE;
  return words.map((text) => classifyByKeywords(text)).find(Boolean) || UNKNOWN_FAILURE;
}
