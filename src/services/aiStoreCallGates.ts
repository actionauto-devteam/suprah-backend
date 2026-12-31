export const AI_CALL_DISCLOSURE =
  'Hi, this is an AI assistant calling from the dealership. This call is recorded. Please stay on the line.';

export const AI_CALL_REFUSAL = {
  disabled: 'Store-line AI calls are turned off.',
  notConfigured: 'Store-line AI calls are not configured.',
  list: 'Send one deal or one lead. Lists and retries are not allowed.',
  missingTarget: 'Send dealNumber or leadId.',
  missingBrief: 'purpose and brief are required.',
  notFound: 'That deal or lead was not found.',
  noPhone: 'That deal or lead has no phone number.',
  phoneMismatch: 'The phone number does not match this deal or lead.',
  noDeal: 'This call must be about the customer\'s existing deal.',
  stop: 'This customer replied STOP, so they cannot be called.',
  revoked: 'This customer\'s phone consent was revoked, so they cannot be called.',
  noConsent: 'This customer has not given phone consent, so they cannot be called.',
  dnc: 'This customer is marked Do Not Contact, so they cannot be called.',
  lookupFailed: 'We couldn\'t confirm this customer can be called, so the call was not placed.',
  busy: 'An AI call is already in progress for this dealership.',
  hourly: 'This dealership has reached the AI call limit for this hour.',
  noStoreNumber: 'No store number is ready for this call.',
} as const;

export type AiCallRefusalReason = keyof typeof AI_CALL_REFUSAL;

export interface AiCallGateInput {
  enabled: boolean;
  connectionId: string;
  relayUrl: string;
  dealNumber?: unknown;
  leadId?: unknown;
  deals?: unknown;
  leads?: unknown;
  phones?: unknown;
  purpose?: unknown;
  brief?: unknown;
}

export function aiCallsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.DEAL_DESK_AI_CALLS_ENABLED || '').trim().toLowerCase() === 'true';
}

export function lastTen(phone: unknown): string {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

export function phonesMatch(left: unknown, right: unknown): boolean {
  const a = lastTen(left);
  const b = lastTen(right);
  return a.length === 10 && a === b;
}

export function readCallTarget(input: AiCallGateInput): { ok: true; dealNumber: number | null; leadId: string | null } | { ok: false; reason: AiCallRefusalReason } {
  if (input.deals !== undefined || input.leads !== undefined || input.phones !== undefined) {
    return { ok: false, reason: 'list' };
  }
  if (Array.isArray(input.dealNumber) || Array.isArray(input.leadId)) {
    return { ok: false, reason: 'list' };
  }
  const dealNumber = input.dealNumber === undefined || input.dealNumber === null || input.dealNumber === ''
    ? null
    : Number(input.dealNumber);
  const leadId = typeof input.leadId === 'string' && input.leadId.trim() ? input.leadId.trim() : null;
  if (dealNumber !== null && (!Number.isInteger(dealNumber) || dealNumber < 1)) {
    return { ok: false, reason: 'missingTarget' };
  }
  if (dealNumber === null && !leadId) return { ok: false, reason: 'missingTarget' };
  const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
  const brief = typeof input.brief === 'string' ? input.brief.trim() : '';
  if (!purpose || !brief) return { ok: false, reason: 'missingBrief' };
  return { ok: true, dealNumber, leadId };
}

export function preflightAiCall(input: AiCallGateInput): { ok: true; dealNumber: number | null; leadId: string | null } | { ok: false; reason: AiCallRefusalReason } {
  if (!input.enabled) return { ok: false, reason: 'disabled' };
  if (!input.connectionId.trim() || !/^wss:\/\//i.test(input.relayUrl.trim())) {
    return { ok: false, reason: 'notConfigured' };
  }
  return readCallTarget(input);
}

export interface ConsentLookup {
  optedOut: boolean;
  consentStatus: string | null;
  consented: boolean;
  revokedAt?: Date | string | null;
}

export function consentRefusal(lookup: ConsentLookup | null, lookupFailed: boolean): AiCallRefusalReason | null {
  if (lookupFailed || !lookup) return 'lookupFailed';
  if (lookup.optedOut) return 'stop';
  if (lookup.consentStatus === 'revoked' || lookup.revokedAt) return 'revoked';
  if (!(lookup.consented && lookup.consentStatus === 'granted')) return 'noConsent';
  return null;
}

export function restrictionRefusal(status: 'allowed' | 'restricted' | 'unavailable'): AiCallRefusalReason | null {
  if (status === 'unavailable') return 'lookupFailed';
  if (status === 'restricted') return 'dnc';
  return null;
}

const HUMAN_REQUEST = /\b(talk to (a |someone|a person|a human|a rep|an agent)|speak to (a |someone|a person|a human|a rep)|real person|human please|call me back|have (a |someone|a rep) call)\b/i;
const STOP_CALLING = /\b(stop calling|don'?t call( me)?( again)?|do not call( me)?|quit calling|remove me from (your )?call)/i;

export function customerAskedForHuman(text: string): boolean {
  return HUMAN_REQUEST.test(text);
}

export function customerAskedToStopCalling(text: string): boolean {
  return STOP_CALLING.test(text);
}

const MONEY_OR_APPROVAL = /\$\s?\d|\b\d+(\.\d+)?\s?%|\b(apr|interest rate|approved|approval|monthly payment|per month|auction)\b/i;

export function replyLeavesTheBrief(reply: string, brief: string): boolean {
  const spoken = String(reply || '');
  if (!MONEY_OR_APPROVAL.test(spoken)) return false;
  const allowed = String(brief || '').toLowerCase();
  const claims = spoken.match(/\$\s?\d[\d,]*(?:\.\d+)?|\b\d+(?:\.\d+)?\s?%|\b(?:apr|interest rate|approved|approval|monthly payment|auction)\b/gi) || [];
  return claims.some((claim) => !allowed.includes(claim.toLowerCase().replace(/\s+/g, ' ').trim()) && !allowed.includes(claim.toLowerCase()));
}

export function safeSpokenReply(reply: string, brief: string): string {
  const text = String(reply || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!text) return 'I can have a sales rep follow up with you. Would that be okay?';
  if (replyLeavesTheBrief(text, brief)) {
    return 'I can only share what is already on your deal. A sales rep can go over numbers with you.';
  }
  return text;
}
