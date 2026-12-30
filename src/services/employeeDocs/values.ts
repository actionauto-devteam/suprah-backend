import { decryptPii, encryptPii, ensurePiiKeysReady } from '../dealDesk/pii';
import { ApiError } from '../../utils/ApiError';
import { CanonicalKey, EmployeeDocumentField } from './types';

export function last4(value: string): string {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length >= 4) return digits.slice(-4);
  const trimmed = String(value || '').trim();
  return trimmed ? trimmed.slice(-4) : '';
}

export function maskSensitive(value: string): string {
  const tail = last4(value);
  return tail ? `••••${tail}` : '';
}

export function formatSignedDate(date = new Date()): string {
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mm}/${dd}/${date.getFullYear()}`;
}

export function toUsDate(value: string): string {
  const text = String(value || '').trim();
  if (!text) return '';
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[2]}/${iso[3]}/${iso[1]}`;
  const us = text.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (!us) return text;
  const year = us[3].length === 2 ? `20${us[3]}` : us[3];
  return `${us[1].padStart(2, '0')}/${us[2].padStart(2, '0')}/${year}`;
}

function fieldHaystack(field: EmployeeDocumentField): string {
  return `${field.name} ${field.pdfName} ${field.label}`.toLowerCase();
}

export function composeDerivedCanonicalValues(
  canonicalValues: Record<string, string> = {},
): Record<string, string> {
  const next = { ...canonicalValues };
  const first = String(next.firstName || '').trim();
  const last = String(next.lastName || '').trim();
  const middle = String(next.middleInitial || '').trim();
  if (first || last) next.fullName = [first, middle, last].filter(Boolean).join(' ');
  if (next.streetAddress && !next.address) next.address = next.streetAddress;
  if (next.address && !next.streetAddress) next.streetAddress = next.address;
  if (next.dob) next.dob = toUsDate(next.dob) || next.dob;
  if (next.startDate) next.startDate = toUsDate(next.startDate) || next.startDate;
  if (next.signedDate) next.signedDate = toUsDate(next.signedDate) || next.signedDate;
  return next;
}

export function composedFieldValue(
  field: EmployeeDocumentField,
  canonicalValues: Record<string, string>,
): string {
  const composed = composeDerivedCanonicalValues(canonicalValues);
  const haystack = fieldHaystack(field);
  if (/f1_01|first name and middle/.test(haystack)) {
    return [composed.firstName, composed.middleInitial].filter(Boolean).join(' ').trim();
  }
  if (/f1_04|city,?\s*state,?\s*(and|&)?\s*zip/.test(haystack)) {
    return [composed.city, composed.state, composed.zip].filter(Boolean).join(', ').replace(/, ([A-Z]{2}), /, ', $1 ');
  }
  if (/f1_03|w-4 street address|w-4 address/.test(haystack)) {
    return [composed.streetAddress || composed.address, composed.apartment].filter(Boolean).join(', ');
  }
  if (field.canonicalKey === 'streetAddress' && /(including city|full address)/i.test(field.label)) {
    return [composed.streetAddress, composed.apartment, composed.city, composed.state, composed.zip].filter(Boolean).join(', ');
  }
  if (/(middle initial|middle name initial)/.test(haystack) && composed.middleInitial) return composed.middleInitial;
  if (/(apt number|apartment)/.test(haystack) && composed.apartment) return composed.apartment;
  return '';
}

const FIELD_MAP_KEYS = ['fieldValues', 'values', 'canonicalValues'] as const;
const BLOCKED_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function scalarFieldMap(input: unknown): Record<string, string | boolean> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const next: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!key || key.startsWith('$') || BLOCKED_FIELD_KEYS.has(key)) continue;
    if (typeof value === 'boolean') next[key] = value;
    else if (typeof value === 'string' || typeof value === 'number') next[key] = String(value);
  }
  return next;
}

/**
 * express-mongo-sanitize deletes JSON keys that contain ".".
 * PDF field names such as "I-9 U.S. Citizen" or IRS widget paths use dots,
 * so employee-document writes restore those scalar maps from the raw body.
 */
export function restoreSanitizedFieldMaps(
  body: Record<string, any> = {},
  rawBody?: string,
): Record<string, any> {
  const next = { ...(body || {}) };
  if (typeof rawBody !== 'string' || !rawBody.trim()) return next;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return next;
    for (const key of FIELD_MAP_KEYS) {
      const restored = scalarFieldMap(parsed[key]);
      if (restored) next[key] = restored;
    }
  } catch {
    // Keep the already parsed body when the raw payload is not JSON.
  }
  return next;
}

export function resolveIncomingFieldValues(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean> = {},
): Record<string, string | boolean> {
  const byName = new Map(fields.map((field) => [field.name, field]));
  const byPdfName = new Map(fields.map((field) => [field.pdfName, field]));
  const next: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(values || {})) {
    if (key === 'policiesAcknowledged' || key === 'step') {
      next[key] = value;
      continue;
    }
    const exact = byName.get(key) || byPdfName.get(key);
    if (exact) {
      next[exact.name] = value;
      continue;
    }
    const suffixMatches = fields.filter((field) => (
      field.name === key
      || field.pdfName === key
      || field.name.endsWith(`.${key}`)
      || field.pdfName.endsWith(`.${key}`)
      || field.label === key
    ));
    if (suffixMatches.length === 1) next[suffixMatches[0].name] = value;
    else next[key] = value;
  }
  return next;
}

export function stripRoleFieldWrites(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean>,
  role: 'employee' | 'manager',
): Record<string, string | boolean> {
  const allowed = new Set(fields.filter((field) => field.role === role).map((field) => field.name));
  const next: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(values || {})) {
    if (allowed.has(key) || key === 'policiesAcknowledged' || key === 'step') next[key] = value;
  }
  return next;
}

function normalizeFieldDates(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean>,
): Record<string, string | boolean> {
  const next = { ...values };
  for (const field of fields) {
    const current = next[field.name];
    if (typeof current !== 'string' || !current.trim()) continue;
    if (
      field.type === 'date'
      || field.canonicalKey === 'dob'
      || field.canonicalKey === 'signedDate'
      || field.canonicalKey === 'startDate'
    ) {
      next[field.name] = toUsDate(current) || current;
    }
  }
  return next;
}

export function propagateCanonicalValues(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean> = {},
  canonicalValues: Record<string, string> = {},
  options: { fillSignedDate?: boolean; signedDate?: string } = {},
): Record<string, string | boolean> {
  const composedCanonical = composeDerivedCanonicalValues(canonicalValues);
  Object.assign(canonicalValues, composedCanonical);
  const merged: Record<string, string | boolean> = { ...values };
  const signedDate = options.signedDate || formatSignedDate();

  for (const field of fields) {
    if (field.role !== 'employee') continue;
    const explicit = Object.prototype.hasOwnProperty.call(values, field.name);
    const derived = composedFieldValue(field, composedCanonical);
    const w4Address = /f1_03|w-4 street address|w-4 address/.test(`${field.name} ${field.pdfName} ${field.label}`.toLowerCase());
    if (!explicit && derived && (!field.canonicalKey || w4Address)) {
      merged[field.name] = derived;
      continue;
    }
    if (!explicit && field.canonicalKey && composedCanonical[field.canonicalKey] != null && composedCanonical[field.canonicalKey] !== '') {
      merged[field.name] = composedCanonical[field.canonicalKey];
    }
    if (options.fillSignedDate && field.canonicalKey === 'signedDate' && (merged[field.name] == null || merged[field.name] === '')) {
      merged[field.name] = signedDate;
    }
  }

  if (options.fillSignedDate) {
    const split = fields
      .filter((field) => field.role === 'employee' && field.canonicalKey === 'signedDate' && field.rect.width <= 30)
      .sort((a, b) => a.page - b.page || a.rect.x - b.rect.x);
    const [mm, dd, yyyy] = signedDate.split('/');
    const parts = [mm, dd, yyyy];
    split.forEach((field, index) => {
      if (!Object.prototype.hasOwnProperty.call(values, field.name)) {
        merged[field.name] = parts[index % 3] || signedDate;
      }
    });
  }

  if (canonicalValues.fullName) {
    // Keep first/last in sync when only a full name was collected.
    if (!canonicalValues.firstName || !canonicalValues.lastName) {
      const parts = canonicalValues.fullName.trim().split(/\s+/);
      if (!canonicalValues.firstName && parts[0]) canonicalValues.firstName = parts[0];
      if (!canonicalValues.lastName && parts.length > 1) canonicalValues.lastName = parts.slice(1).join(' ');
    }
  }
  if (!canonicalValues.fullName && (canonicalValues.firstName || canonicalValues.lastName)) {
    canonicalValues.fullName = [canonicalValues.firstName, canonicalValues.lastName].filter(Boolean).join(' ');
  }

  for (const field of fields) {
    if (field.role !== 'employee' || !field.canonicalKey) continue;
    if (Object.prototype.hasOwnProperty.call(values, field.name)) continue;
    const canonical = composedCanonical[field.canonicalKey];
    if (canonical != null && canonical !== '' && (merged[field.name] == null || merged[field.name] === '')) {
      merged[field.name] = canonical;
    }
  }

  return normalizeFieldDates(fields, merged);
}

export function collectCanonicalValues(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean>,
  incoming: Record<string, string> = {},
): Record<string, string> {
  const canonical: Record<string, string> = composeDerivedCanonicalValues(incoming);
  for (const field of fields) {
    if (!field.canonicalKey || field.role !== 'employee') continue;
    const value = values[field.name];
    if (value == null || value === '' || typeof value === 'boolean') continue;
    if (!canonical[field.canonicalKey]) canonical[field.canonicalKey] = String(value);
  }
  return canonical;
}

export async function splitAndEncryptValues(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean>,
): Promise<{
  fieldValues: Record<string, string | boolean>;
  encryptedFieldValues: Record<string, string>;
  maskedSensitiveSummary: Record<string, string>;
}> {
  await ensurePiiKeysReady();
  const fieldValues: Record<string, string | boolean> = {};
  const encryptedFieldValues: Record<string, string> = {};
  const maskedSensitiveSummary: Record<string, string> = {};

  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(values, field.name)) continue;
    const raw = values[field.name];
    if (field.sensitive) {
      const plain = String(raw ?? '').trim();
      if (!plain) continue;
      const encrypted = encryptPii(plain);
      if (!encrypted) throw new ApiError(500, 'Sensitive employee document fields cannot be stored without encryption.');
      encryptedFieldValues[field.name] = encrypted;
      maskedSensitiveSummary[field.name] = maskSensitive(plain);
    } else if (typeof raw === 'boolean') {
      fieldValues[field.name] = raw;
    } else {
      fieldValues[field.name] = String(raw ?? '');
    }
  }

  return { fieldValues, encryptedFieldValues, maskedSensitiveSummary };
}

export function decryptAssignmentValues(
  fields: EmployeeDocumentField[],
  fieldValues: Record<string, string | boolean> = {},
  encryptedFieldValues: Record<string, string> = {},
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = { ...fieldValues };
  for (const field of fields) {
    if (!field.sensitive) continue;
    const payload = encryptedFieldValues[field.name];
    if (!payload) continue;
    const plain = decryptPii(payload);
    if (plain != null) values[field.name] = plain;
  }
  return values;
}

export function missingRequiredFields(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean>,
): EmployeeDocumentField[] {
  return fields.filter((field) => {
    if (!field.required || field.role !== 'employee' || field.type === 'signature') return false;
    const value = values[field.name];
    if (field.type === 'checkbox') return value !== true && String(value || '').trim() === '';
    return value == null || String(value).trim() === '';
  });
}

export function sensitiveCanonicalKeys(): CanonicalKey[] {
  return ['ssn', 'routingNumber', 'accountNumber'];
}
