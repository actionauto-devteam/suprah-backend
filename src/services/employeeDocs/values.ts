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

export function propagateCanonicalValues(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean> = {},
  canonicalValues: Record<string, string> = {},
  options: { fillSignedDate?: boolean; signedDate?: string } = {},
): Record<string, string | boolean> {
  const merged: Record<string, string | boolean> = { ...values };
  const signedDate = options.signedDate || formatSignedDate();

  for (const field of fields) {
    if (field.role !== 'employee') continue;
    const explicit = Object.prototype.hasOwnProperty.call(values, field.name);
    if (!explicit && field.canonicalKey && canonicalValues[field.canonicalKey] != null && canonicalValues[field.canonicalKey] !== '') {
      merged[field.name] = canonicalValues[field.canonicalKey];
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
    const canonical = canonicalValues[field.canonicalKey];
    if (canonical != null && canonical !== '' && (merged[field.name] == null || merged[field.name] === '')) {
      merged[field.name] = canonical;
    }
  }

  return merged;
}

export function collectCanonicalValues(
  fields: EmployeeDocumentField[],
  values: Record<string, string | boolean>,
  incoming: Record<string, string> = {},
): Record<string, string> {
  const canonical: Record<string, string> = { ...incoming };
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
