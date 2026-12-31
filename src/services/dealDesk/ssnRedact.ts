/**
 * Server-side SSN / ITIN redaction for Deal AI.
 *
 * Unknown document text is fail-closed: labeled, formatted, spaced, split,
 * partial, and unlabeled 9-digit values are removed. Known structured fields
 * such as ZIP+4, VINs, phone numbers, and stock / deal numbers are kept.
 */

export const SSN_REDACTED = '[redacted]';

const SAFE_STRUCTURED_KEYS = new Set([
  'zip',
  'zipcode',
  'postalcode',
  'stocknumber',
  'stock',
  'stockkey',
  'dealnumber',
  'dealno',
  'vin',
  'phone',
  'mobile',
  'mileage',
  'year',
  'price',
  'saleprice',
  'bookvalue',
]);

const FREE_TEXT_KEYS = new Set([
  'notes',
  'note',
  'reasons',
  'reason',
  'message',
  'messages',
  'text',
  'flags',
  'comments',
  'comment',
  'summary',
  'aisummary',
]);

const SEP = String.raw`[\s./\u2010-\u2015\u2212-]*`;

/** 3-2-4 with optional separators, including spaced digits. */
const FORMATTED_SSN = new RegExp(
  `(?<!\\d)(?:\\d${SEP}){2}\\d${SEP}(?:\\d${SEP})\\d${SEP}(?:\\d${SEP}){3}\\d(?!\\d)`,
  'g',
);

const LABELED_SSN = new RegExp(
  String.raw`\b(?:ssn|social\s*security(?:\s*(?:number|no\.?|#))?|itin|i\.?t\.?i\.?n\.?|taxpayer\s*id(?:entification)?(?:\s*number)?)\b[^A-Za-z0-9]{0,24}(?:${FORMATTED_SSN.source}|(?:\d${SEP}){8}\d|[Xx*\d]{4,11})`,
  'gi',
);

const PARTIAL_SSN = new RegExp(
  String.raw`(?<!\d)(?:[Xx*]{3}${SEP}[Xx*]{2}${SEP}\d{4}|\d{3}${SEP}[Xx*]{2}${SEP}\d{4}|[Xx*]{5}\d{4})(?!\d)`,
  'g',
);

const ZIP_PLUS_4 = /\b\d{5}-\d{4}\b/g;
const PHONE_LIKE = /(?<!\d)(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}(?!\d)/g;
const VIN_LIKE = /\b[A-HJ-NPR-Z0-9]{17}\b/gi;

export interface SsnMatch {
  digits: string;
  labeled: boolean;
  coApplicant: boolean;
  index: number;
}

function onlyDigits(value: string): string {
  return value.replace(/\D/g, '');
}

function looksLikeSsnDigits(digits: string): boolean {
  if (!/^\d{9}$/.test(digits)) return false;
  if (digits === '000000000') return false;
  return true;
}

function protect(text: string, pattern: RegExp, bucket: string[], prefix = 'P'): string {
  return text.replace(pattern, (match) => {
    const token = `\u0000${prefix}${bucket.length}\u0000`;
    bucket.push(match);
    return token;
  });
}

function restore(text: string, bucket: string[], prefix = 'P'): string {
  return text.replace(new RegExp(`\\u0000${prefix}(\\d+)\\u0000`, 'g'), (_, i) => bucket[Number(i)] ?? '');
}

function contextIsCoApplicant(text: string, index: number): boolean {
  const start = Math.max(0, index - 80);
  return /\b(co[-\s]?(applicant|buyer|borrower|signer)|joint\s+applicant|spouse)\b/i.test(text.slice(start, index));
}

function contextIsLabeled(text: string, index: number): boolean {
  const start = Math.max(0, index - 40);
  return /\b(ssn|social\s*security|itin|taxpayer\s*id)/i.test(text.slice(start, index));
}

/** Find SSN/ITIN candidates in raw extracted text before redaction. */
export function findSsnMatches(text: string): SsnMatch[] {
  const source = String(text || '');
  const matches: SsnMatch[] = [];
  const seen = new Set<string>();
  const push = (raw: string, index: number) => {
    const digits = onlyDigits(raw);
    if (!looksLikeSsnDigits(digits)) return;
    const key = `${digits}:${index}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({
      digits,
      labeled: contextIsLabeled(source, index),
      coApplicant: contextIsCoApplicant(source, index),
      index,
    });
  };

  const formatted = new RegExp(FORMATTED_SSN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = formatted.exec(source))) push(m[0], m.index);

  const unlabeled = /(?<!\d)\d{9}(?!\d)/g;
  while ((m = unlabeled.exec(source))) {
    const around = source.slice(Math.max(0, m.index - 12), m.index + 16);
    if (/\d{5}-\d{4}/.test(around)) continue;
    push(m[0], m.index);
  }
  return matches;
}

function collapseDigitRuns(text: string): string {
  return text.replace(/(?:\d[\s.\u2010-\u2015\u2212-]*){8}\d/g, (run) => {
    const digits = onlyDigits(run);
    return digits.length === 9 ? digits : run;
  });
}

/**
 * Redact SSN/ITIN values from unknown free text.
 * ZIP+4, phone numbers, and VINs are preserved.
 */
export function redactSsnsFromUnknownText(text: string): string {
  let out = String(text || '');
  if (!out) return '';
  const held: string[] = [];
  out = protect(out, ZIP_PLUS_4, held);
  out = protect(out, VIN_LIKE, held);
  out = protect(out, PHONE_LIKE, held);

  out = out.replace(LABELED_SSN, SSN_REDACTED);
  out = out.replace(PARTIAL_SSN, SSN_REDACTED);
  out = out.replace(FORMATTED_SSN, SSN_REDACTED);

  const collapsed = collapseDigitRuns(out);
  out = collapsed.replace(/(?<!\d)\d{9}(?!\d)/g, SSN_REDACTED);
  out = out.replace(FORMATTED_SSN, SSN_REDACTED);
  out = out.replace(/(?<!\d)\d{3}\s+\d{2}\s+\d{4}(?!\d)/g, SSN_REDACTED);

  out = restore(out, held);
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/** True when redacted text still looks like it may contain an SSN. */
export function residualSsnRisk(text: string): boolean {
  const source = String(text || '');
  if (!source) return false;
  const held: string[] = [];
  let probe = protect(source, ZIP_PLUS_4, held);
  probe = protect(probe, VIN_LIKE, held);
  probe = protect(probe, PHONE_LIKE, held);
  probe = probe.replace(/\[redacted\]/gi, ' ');
  if (new RegExp(FORMATTED_SSN.source).test(probe)) return true;
  if (/(?<!\d)\d{9}(?!\d)/.test(probe)) return true;
  if (/\b(?:ssn|social\s*security|itin)\b[^A-Za-z]{0,24}\d{3,}/i.test(probe)) return true;
  const collapsed = collapseDigitRuns(probe);
  if (/(?<!\d)\d{9}(?!\d)/.test(collapsed)) return true;
  return false;
}

function keyName(key: string): string {
  return key.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

/**
 * Scrub SSN-like values from structured Deal AI data.
 * Known identifiers (ZIP+4, stock, deal, VIN, phone) stay intact.
 * Free-text fields still get the unknown-text scrub.
 */
export function scrubStructuredSsn(value: any, key = ''): any {
  const name = keyName(key);
  if (typeof value === 'string') {
    if (SAFE_STRUCTURED_KEYS.has(name)) return value;
    if (FREE_TEXT_KEYS.has(name) || !name) return redactSsnsFromUnknownText(value);
    return value
      .replace(LABELED_SSN, SSN_REDACTED)
      .replace(PARTIAL_SSN, SSN_REDACTED)
      .replace(FORMATTED_SSN, SSN_REDACTED);
  }
  if (Array.isArray(value)) return value.map((item) => scrubStructuredSsn(item, key));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Array.isArray(value) ? value : { ...value };
    for (const child of Object.keys(value)) out[child] = scrubStructuredSsn(value[child], child);
    return out;
  }
  return value;
}

/** Scrub summary prose: keep stock / deal tokens, still strip SSN patterns. */
export function scrubSummaryText(text: string): string {
  let out = String(text || '');
  const held: string[] = [];
  out = protect(out, /\b(?:stock|deal)\s*(?:number|no\.?|#)?\s*[:#]?\s*[A-Za-z0-9-]{3,}\b/gi, held, 'S');
  out = protect(out, ZIP_PLUS_4, held, 'S');
  out = protect(out, VIN_LIKE, held, 'S');
  out = protect(out, PHONE_LIKE, held, 'S');
  out = redactSsnsFromUnknownText(out);
  return restore(out, held, 'S');
}

const LABELED_DOB = /\b(?:d\.?o\.?b\.?|date\s*of\s*birth|birth\s*date|birthday|born(?:\s+on)?)\b[^A-Za-z0-9]{0,16}(?:\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}|\d{4}[\/.\-]\d{1,2}[\/.\-]\d{1,2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{2,4})/gi;

/** Remove labeled dates of birth from free text. Unlabeled dates stay, so sale dates survive. */
export function redactDobFromUnknownText(text: string): string {
  return String(text || '').replace(LABELED_DOB, SSN_REDACTED);
}

export function residualDobRisk(text: string): boolean {
  return new RegExp(LABELED_DOB.source, 'i').test(String(text || ''));
}

/** Back-compat name used by Deal AI prompt scrubbing. Unknown text stays fail-closed. */
export function scrubSsnLikeText(text: string): string {
  return redactDobFromUnknownText(redactSsnsFromUnknownText(text));
}
