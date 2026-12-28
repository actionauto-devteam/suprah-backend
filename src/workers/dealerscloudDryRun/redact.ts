const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}/g;
const LONG_TOKEN = /\b[A-Za-z0-9_\-]{24,}\b/g;

export function redactText(value: string): string {
  return value
    .replace(EMAIL, '[redacted-email]')
    .replace(PHONE, '[redacted-phone]')
    .replace(LONG_TOKEN, '[redacted-token]');
}

export function redactValue(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'boolean' || typeof value === 'number') return '[set]';
  return '[redacted]';
}

export function summarizeSecretPresence(value: string | undefined): 'set' | 'missing' {
  return value && value.trim() ? 'set' : 'missing';
}

export function redactLogLine(line: string): string {
  return redactText(line);
}

export function fieldLogLine(section: string, field: string, status: string): string {
  return `[dc-dry-run] ${section}.${field} ${status}`;
}
