import { validateOutboundMessage, type MoneyAllowance } from './aiOutboundSafety';

const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b|\bssn\b|\bsocial security\b/i;
const DOB_REQUEST = /\b(date of birth|birth\s*date|d\.?o\.?b\.?|birthday)\b/i;
const ASK_SENSITIVE = /\b(what(?:'s| is) your|send|provide|share|need|confirm)\b.{0,40}\b(ssn|social security|date of birth|dob|driver'?s license)\b/i;
const OPT_OUT_LANGUAGE = /\b(you('ve| have) been unsubscribed|opted out|we will stop texting|removed from (our|the) list)\b/i;
const RISKY_FLAGS = /\b(guarantee|approved|available now|in stock|still available|ssn|social security|date of birth)\b/i;

export function classifyHumanAttentionDeterministic(body: string): 'none' | 'human_request' | 'ai_identity_concern' {
  const text = String(body || '').toLowerCase().replace(/[’‘]/g, "'");
  if (
    /\b(talk|speak|chat|text)\s+(to|with)\s+(a\s+|an\s+|someone\s+)?(real\s+|live\s+)?(person|human|salesperson|representative|rep|manager)\b/.test(text)
    || /\b(call me|call me back|give me a call|can (you|someone) call)\b/.test(text)
    || /\b(real|actual|live)\s+(person|human)\b/.test(text)
    || /\b(human|person)\s+please\b/.test(text)
    || /\bstop\s+(the\s+)?(ai|bot|automated)\b/.test(text)
  ) {
    return 'human_request';
  }
  if (
    /\bare\s+you\s+(a\s+|an\s+)?(bot|robot|ai|human|real|machine|automated)\b/.test(text)
    || /\bis\s+this\s+(a\s+|an\s+)?(bot|robot|ai|automated|real\s+person|human)\b/.test(text)
    || /\bam\s+i\s+(talking|texting|chatting)\s+(to|with)\s+(a\s+|an\s+)?(bot|ai|human|real\s+person)\b/.test(text)
  ) {
    return 'ai_identity_concern';
  }
  return 'none';
}

export function validateSalesRepReply(text: string, allowance?: MoneyAllowance): { ok: boolean; reasons: string[]; risky: boolean } {
  const base = validateOutboundMessage(text, allowance);
  const reasons = [...base.reasons];
  if (SSN_PATTERN.test(text) || DOB_REQUEST.test(text) || ASK_SENSITIVE.test(text)) reasons.push('asks for SSN or date of birth');
  if (OPT_OUT_LANGUAGE.test(text)) reasons.push('opt-out language');
  return {
    ok: reasons.length === 0,
    reasons: Array.from(new Set(reasons)),
    risky: RISKY_FLAGS.test(text),
  };
}

export function parseStructuredSalesRepReply(raw: string): {
  text: string | null;
  handoffReason?: string;
  handoffTopic?: string;
  milestoneNote?: string;
  attention?: 'none' | 'human_request' | 'ai_identity_concern';
} | null {
  const trimmed = String(raw || '').trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (!candidate.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object') return null;
    const text = String(parsed.reply || parsed.text || '').trim();
    const attention = ['human_request', 'ai_identity_concern'].includes(parsed.attention) ? parsed.attention : 'none';
    return {
      text: text || null,
      handoffReason: parsed.handoff ? String(parsed.handoffReason || parsed.reason || 'Needs human follow-up') : undefined,
      handoffTopic: parsed.handoffTopic ? String(parsed.handoffTopic) : undefined,
      milestoneNote: parsed.milestone ? String(parsed.milestone) : undefined,
      attention,
    };
  } catch {
    return null;
  }
}
