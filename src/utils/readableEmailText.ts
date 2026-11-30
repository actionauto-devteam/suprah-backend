import { htmlToText } from './gmailMessageParser';
import { extractADFFromBody, isADFContent, parseADF } from './adfParser';

const HTML_TAG = /<\/?(?:br|div|p|b|strong|em|i|u|span|table|tbody|thead|tr|td|th|font|a|html|body|head|style|li|ul|ol|h[1-6]|img|center|hr)\b[^>]*>/gi;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  bull: '\u2022',
  middot: '\u00b7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  deg: '\u00b0',
  zwnj: '\u200c',
  zwj: '\u200d',
  shy: '\u00ad',
};

const ALWAYS_FILLER = /[\u00ad\u034f\u200b\u2060\ufeff]/g;
const JOINER_NEAR_SPACE = /[\u200c\u200d]+(?=\s|$)|(?<=^|\s)[\u200c\u200d]+/g;

function withoutFiller(text: string): string {
  const cleaned = text.replace(ALWAYS_FILLER, '').replace(JOINER_NEAR_SPACE, '');
  if (cleaned === text) return text;
  return cleaned
    .replace(/[ \t\u00a0]{2,}/g, ' ')
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const ENTITY = /&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g;

export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (match, entity: string) => {
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = hex ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function looksLikeHtml(text: string): boolean {
  return (text.match(HTML_TAG) || []).length >= 2;
}

function money(value: string | undefined): string {
  const amount = Number(String(value || '').replace(/[$,\s]/g, ''));
  return Number.isFinite(amount) && amount > 0 ? `$${amount.toLocaleString('en-US')}` : '';
}

async function adfSummary(text: string): Promise<string | null> {
  const parsed = await parseADF(extractADFFromBody(text) || text).catch(() => null);
  if (!parsed) return null;
  const firstName = parsed.firstName === 'Unknown' ? '' : parsed.firstName;
  const name = [firstName, parsed.lastName].filter(Boolean).join(' ').trim();
  const vehicle = [parsed.vehicle?.year, parsed.vehicle?.make, parsed.vehicle?.model, parsed.vehicle?.trim].filter(Boolean).join(' ');
  const ids = [parsed.vehicle?.stock ? `Stock ${parsed.vehicle.stock}` : '', parsed.vehicle?.vin ? `VIN ${parsed.vehicle.vin}` : ''].filter(Boolean).join(', ');
  const price = money(parsed.vehicle?.price);
  const lines = [
    name ? `Name: ${name}` : '',
    parsed.phone ? `Phone: ${parsed.phone}` : '',
    parsed.email ? `Email: ${parsed.email}` : '',
    vehicle ? `Vehicle: ${vehicle}${ids ? ` (${ids})` : ''}` : '',
    price ? `Price: ${price}` : '',
    parsed.comments ? `Comments: ${parsed.comments.trim()}` : '',
  ].filter(Boolean);
  return lines.length ? lines.join('\n') : null;
}

export async function readableEmailText(text: string): Promise<string> {
  const value = String(text || '');
  if (!value.trim()) return value;
  if (isADFContent(value)) {
    const summary = await adfSummary(value);
    if (summary) return withoutFiller(decodeEntities(summary));
  }
  return withoutFiller(decodeEntities(looksLikeHtml(value) ? htmlToText(value) : value));
}
