/**
 * AI internal-note policy.
 *
 * Labeled default: AI_INTERNAL_NOTE_FILTER=on
 * Drop notes whose only content is a summary or paraphrase of the customer's
 * latest message. Keep short, actionable alerts (pause/handoff, sold car,
 * buy signal, appointment, escalation).
 */

const OFF = new Set(['0', 'false', 'off', 'no']);

export function aiInternalNoteFilterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.AI_INTERNAL_NOTE_FILTER ?? 'on').trim().toLowerCase();
  return !OFF.has(raw);
}

const ACTIONABLE = [
  /\bpaused\b/i,
  /\bneeds? a human\b/i,
  /\bhuman (?:needs to )?reply\b/i,
  /\bhandoff\b/i,
  /\bsold(?:\s+car|\s+vehicle)?\b/i,
  /\bbuy(?:ing)?\b|\bpurchase\b|\bready to (?:buy|deal|move forward)\b|\bdeposit\b|\bwants? to buy\b/i,
  /\bappointment\b|\btest drive\b|\bbooked\b|\bscheduled\b/i,
  /\bescalat/i,
  /\bmanager\b/i,
  /\bcomplaint\b/i,
  /\bhistory details withheld\b/i,
  /\brep should review\b/i,
];

export function isActionableAiInternalNote(text: string): boolean {
  const value = String(text || '');
  return ACTIONABLE.some((pattern) => pattern.test(value));
}

export function shortenAiActionReason(reason: string): string {
  const text = String(reason || '').toLowerCase();
  if (/\bsold\b/.test(text)) return 'sold car';
  if (/\bappoint|\btest drive|\bbooked|\bscheduled/.test(text)) return 'appointment';
  if (/\bbuy|\bpurchase|\bdeposit|\bmove forward|\bready to deal/.test(text)) return 'buy signal';
  if (/\bidentity|\bautomated|\bbot\b|\breal person|\bai\b/.test(text)) return 'asked if automated';
  if (/\bhuman|\bperson|\bcall me|\brepresentative|\brep\b/.test(text)) return 'asked for a person';
  if (/\bescalat|\bmanager|\bcomplaint/.test(text)) return 'escalation';
  if (/\btechnical|\bsafety check|\btimed out|\bunavailable/.test(text)) return 'safety check';
  if (/\bhistory|\bcarfax|\bdamage|\baccident|\btrim/.test(text)) return 'history review';
  const words = String(reason || '')
    .replace(/[^\w\s-]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
  return (words.join(' ') || 'needs reply').toLowerCase();
}

export function shortAiPauseNote(agentName: string, reason: string, mentionPrefix = ''): string {
  const name = String(agentName || 'Anna').trim() || 'Anna';
  return `${mentionPrefix}${name} paused, needs a human reply — ${shortenAiActionReason(reason)}`;
}

export function decideAiInternalNote(
  text: string,
  opts: { agentName?: string; kind?: 'milestone' | 'handoff' | 'other'; mentionPrefix?: string } = {},
): { keep: boolean; text: string } {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { keep: false, text: '' };
  if (!aiInternalNoteFilterEnabled()) return { keep: true, text: trimmed };

  if (opts.kind === 'handoff' || /\bpaused\b|\bneeds a human\b|\bhuman needs to respond\b/i.test(trimmed)) {
    return { keep: true, text: shortAiPauseNote(opts.agentName || 'Anna', trimmed, opts.mentionPrefix || '') };
  }

  if (!isActionableAiInternalNote(trimmed)) return { keep: false, text: '' };

  const reason = shortenAiActionReason(trimmed);
  if (reason === 'sold car') {
    return { keep: true, text: `${opts.agentName || 'Anna'}: sold car — needs a human` };
  }
  if (trimmed.length > 90) return { keep: true, text: reason };
  return { keep: true, text: trimmed };
}
