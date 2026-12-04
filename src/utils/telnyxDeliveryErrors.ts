const MAX_STORED_LENGTH = 500;
const MAX_STORED_ENTRIES = 3;
const SEND_ERROR_PREFIX = /^Telnyx API error \d+:\s*/;

interface StoredTelnyxError {
  code?: string;
  title?: string;
  detail?: string;
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
}

function deliveryErrorEntries(payload: any): any[] {
  const lists = [payload?.errors, Array.isArray(payload?.to) ? payload.to[0]?.errors : undefined];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    const entries = list.filter((entry) => entry && typeof entry === 'object');
    if (entries.length) return entries;
  }
  return [];
}

function storedEntry(entry: any): StoredTelnyxError | null {
  const stored: StoredTelnyxError = {};
  const code = cleanText(entry.code, 12);
  const title = cleanText(entry.title, 120);
  const detail = cleanText(entry.detail, 240);
  if (code) stored.code = code;
  if (title) stored.title = title;
  if (detail && detail !== title) stored.detail = detail;
  return Object.keys(stored).length ? stored : null;
}

export function telnyxDeliveryErrorDetail(payload: any): string | undefined {
  const entries = deliveryErrorEntries(payload)
    .slice(0, MAX_STORED_ENTRIES)
    .map((entry) => storedEntry(entry))
    .filter((entry): entry is StoredTelnyxError => entry !== null);
  if (!entries.length) return undefined;
  for (let count = entries.length; count > 0; count -= 1) {
    const text = JSON.stringify(entries.slice(0, count));
    if (text.length <= MAX_STORED_LENGTH) return text;
  }
  const [{ code, title, detail }] = entries;
  const shortTitle = (title || detail || '').slice(0, 60);
  return JSON.stringify([{ ...(code ? { code } : {}), ...(shortTitle ? { title: shortTitle } : {}) }]);
}

export function withoutSendErrorPrefix(errorDetail: string): string {
  return errorDetail.replace(SEND_ERROR_PREFIX, '');
}

function readableEntry(entry: any): string {
  if (!entry || typeof entry !== 'object') return '';
  const code = cleanText(entry.code, 12);
  const title = cleanText(entry.title, 160);
  const detail = cleanText(entry.detail, 300);
  const words = title && detail && detail !== title ? `${title}: ${detail}` : title || detail;
  if (words && code) return `${words} (code ${code})`;
  return words || (code ? `Error code ${code}` : '');
}

export function readableSmsErrorDetail(errorDetail?: string | null): string | undefined {
  if (!errorDetail) return undefined;
  const text = String(errorDetail);
  let parsed: any;
  try {
    parsed = JSON.parse(withoutSendErrorPrefix(text));
  } catch {
    return text;
  }
  const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.errors) ? parsed.errors : null;
  if (!entries) return text;
  const lines = entries.map((entry: any) => readableEntry(entry)).filter(Boolean);
  return lines.length ? lines.join('; ') : text;
}
