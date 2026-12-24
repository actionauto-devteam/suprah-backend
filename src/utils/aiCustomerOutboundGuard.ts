/**
 * Customer outbound guard.
 *
 * Owner rule:
 * - If the customer asks for the Carfax, send only the Carfax link.
 *   No damage-history list and no trim-decode mismatch (for example LE vs XSE).
 *   Those details go in an internal note for the team.
 * - If the customer directly asks about accidents or damage, a brief honest
 *   positive answer is allowed, then steer back to an appointment.
 * - Never volunteer history unprompted.
 * - Internal-only content never reaches a customer text. Prefer stripping;
 *   if nothing customer-safe remains, hold the message for a rep.
 */

const CARFAX_LINK = /(?:https?:\/\/)?(?:www\.)?carfax\.com\/[^\s)]+/i;

const HISTORY_DISCLOSURE = [
  /\bcarfax\b/i,
  /\bauto\s*check\b/i,
  /\bvehicle history\b/i,
  /\bhistory report\b/i,
  /\bdamage history\b/i,
  /\baccident(?:s|ed)?\b/i,
  /\b(?:frame |structural )?damage(?:d)?\b/i,
  /\bcollision\b/i,
  /\bwreck(?:ed)?\b/i,
];

const TRIM_MISMATCH = [
  /\btrim[- ]decode\b/i,
  /\bdecoded trim\b/i,
  /\btrim mismatch\b/i,
  /\bvin decode\b/i,
  /\b(?:listed|advertised|shown) as\b.{0,40}\b(?:decode|decoded|actually)\b/i,
  /\b(?:LE|XLE|XSE|SE|LIMITED|SPORT)\b\s*(?:vs\.?|versus|not)\s*\b(?:LE|XLE|XSE|SE|LIMITED|SPORT)\b/i,
];

const CUSTOMER_ASKED_CARFAX = /\b(carfax|auto\s*check|vehicle history report|history report)\b/i;
const CUSTOMER_ASKED_ACCIDENT = /\b(accident|accidents|damage|damaged|wreck|collision|condition)\b/i;
const APPOINTMENT_STEER = /\b(appointment|come in|come by|stop by|test drive|schedule|today|tomorrow|this afternoon|this evening)\b/i;

const INTERNAL_PATTERNS = [
  /\bteam mt call\b/i,
  /\binternal note\b/i,
  /\binternal\b/i,
  /\bfor the rep\b/i,
  /\btell the rep\b/i,
  /\bdo not tell the customer\b/i,
  /\brep[- ]facing\b/i,
  /\ba human needs to respond\b/i,
  /\bneeds a human reply\b/i,
  /\bis paused\b/i,
  /\[\[(?:HANDOFF|MILESTONE):/i,
];

export interface CustomerOutboundGuardResult {
  action: 'send' | 'strip' | 'hold';
  text: string;
  withheldDetails: string[];
  reasons: string[];
}

function sentencesOf(text: string): string[] {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function customerAskedForCarfax(customerText: string): boolean {
  return CUSTOMER_ASKED_CARFAX.test(String(customerText || ''));
}

export function customerAskedAboutAccidentsOrDamage(customerText: string): boolean {
  return CUSTOMER_ASKED_ACCIDENT.test(String(customerText || ''));
}

export function extractCarfaxLink(...texts: Array<string | null | undefined>): string | null {
  for (const text of texts) {
    const match = String(text || '').match(CARFAX_LINK);
    if (!match) continue;
    const raw = match[0].replace(/[.,;]+$/, '');
    return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  }
  return null;
}

export function carfaxLinkFromVehicle(vehicle: { comments?: string; vdpUrl?: string; options?: string } | null | undefined): string | null {
  if (!vehicle) return null;
  return extractCarfaxLink(vehicle.comments, vehicle.vdpUrl, vehicle.options);
}

export function historyDisclosureIn(text: string): boolean {
  return HISTORY_DISCLOSURE.some((pattern) => pattern.test(String(text || '')));
}

export function trimMismatchIn(text: string): boolean {
  return TRIM_MISMATCH.some((pattern) => pattern.test(String(text || '')));
}

export function internalOnlyContentIn(text: string): boolean {
  return INTERNAL_PATTERNS.some((pattern) => pattern.test(String(text || '')));
}

function isDamageList(sentence: string): boolean {
  const hits = (sentence.match(/\b(accident|damage|damaged|collision|wreck|scratch|dent|paint)\b/gi) || []).length;
  return hits >= 2 || /\b(damage history|reported accidents?|accident history|history shows)\b/i.test(sentence);
}

export function guardCustomerOutboundText(
  text: string,
  opts: { customerText?: string; carfaxLink?: string | null; internalOnly?: boolean } = {},
): CustomerOutboundGuardResult {
  const original = String(text || '').trim();
  const customerText = String(opts.customerText || '');
  if (!original) {
    return { action: 'hold', text: '', withheldDetails: [], reasons: ['empty'] };
  }

  const withheldDetails: string[] = [];
  const reasons: string[] = [];
  const kept: string[] = [];
  const askedCarfax = customerAskedForCarfax(customerText);
  const askedAccident = customerAskedAboutAccidentsOrDamage(customerText);
  let keptAccidentSentence = false;

  for (const sentence of sentencesOf(original)) {
    if (internalOnlyContentIn(sentence)) {
      withheldDetails.push(sentence);
      reasons.push('internal-only content');
      continue;
    }
    if (opts.internalOnly) {
      kept.push(sentence);
      continue;
    }
    if (trimMismatchIn(sentence)) {
      withheldDetails.push(sentence);
      reasons.push('trim-decode mismatch');
      continue;
    }
    if (askedCarfax) {
      if (historyDisclosureIn(sentence) || extractCarfaxLink(sentence)) {
        if (historyDisclosureIn(sentence) && !extractCarfaxLink(sentence)) withheldDetails.push(sentence);
        continue;
      }
      kept.push(sentence);
      continue;
    }
    if (historyDisclosureIn(sentence)) {
      if (askedAccident && !isDamageList(sentence) && !keptAccidentSentence) {
        kept.push(sentence);
        keptAccidentSentence = true;
        continue;
      }
      withheldDetails.push(sentence);
      reasons.push(askedAccident ? 'damage-history list' : 'unprompted vehicle-history disclosure');
      continue;
    }
    kept.push(sentence);
  }

  if (askedCarfax && !opts.internalOnly) {
    const link = extractCarfaxLink(opts.carfaxLink, original);
    const historyBits = sentencesOf(original).filter((sentence) => historyDisclosureIn(sentence) || trimMismatchIn(sentence));
    for (const bit of historyBits) if (!withheldDetails.includes(bit)) withheldDetails.push(bit);
    if (!link) {
      return {
        action: 'hold',
        text: '',
        withheldDetails,
        reasons: ['carfax link unavailable'],
      };
    }
    return {
      action: original === link ? 'send' : 'strip',
      text: link,
      withheldDetails,
      reasons: withheldDetails.length ? ['carfax request: link only'] : [],
    };
  }

  let cleaned = kept.join(' ').replace(/\s+/g, ' ').trim();
  if (askedAccident && cleaned && !APPOINTMENT_STEER.test(cleaned)) {
    cleaned = `${cleaned} Want to set a time to come see it?`.trim();
  }

  if (!withheldDetails.length && cleaned === original) {
    return { action: 'send', text: original, withheldDetails: [], reasons: [] };
  }
  if (cleaned.length < 10) {
    return {
      action: 'hold',
      text: '',
      withheldDetails,
      reasons: Array.from(new Set(reasons.length ? reasons : ['nothing customer-safe remained'])),
    };
  }
  return {
    action: cleaned === original && !withheldDetails.length ? 'send' : 'strip',
    text: cleaned,
    withheldDetails,
    reasons: Array.from(new Set(reasons)),
  };
}

export function withheldHistoryNote(details: string[]): string {
  const preview = details.join(' ').replace(/\s+/g, ' ').trim().slice(0, 240);
  return preview
    ? `History details withheld from the customer reply. Rep should review: ${preview}`
    : 'History details withheld from the customer reply. Rep should review.';
}

export function carfaxOnlyReply(link: string): string {
  return extractCarfaxLink(link) || link;
}
