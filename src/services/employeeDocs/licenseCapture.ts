import { ApiError } from '../../utils/ApiError';
import { decryptPii, encryptPii, ensurePiiKeysReady } from '../dealDesk/pii';
import { EmployeeDocumentField } from './types';

export interface LicenseCaptureInput {
  entryMethod: 'scan' | 'manual';
  firstName?: string;
  middleName?: string;
  lastName?: string;
  street?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  dateOfBirth?: string;
  licenseNumber?: string;
  licenseState?: string;
  licenseExpiration?: string;
}

export interface StoredLicenseRecord {
  entryMethod: 'scan' | 'manual';
  encryptedPayload: string;
  imageStorageKey?: string;
  imageContentType?: string;
  capturedAt: Date;
}

const clean = (value: unknown, max: number) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

export function readLicenseCapture(body: Record<string, any> = {}): LicenseCaptureInput {
  let licenseBody = body.license;
  if (typeof licenseBody === 'string') {
    try {
      licenseBody = JSON.parse(licenseBody);
    } catch {
      licenseBody = undefined;
    }
  }
  const source = licenseBody && typeof licenseBody === 'object' ? licenseBody : body;
  const entryMethod = source.entryMethod === 'scan' || body.entryMethod === 'scan' ? 'scan' : 'manual';
  const license: LicenseCaptureInput = {
    entryMethod,
    firstName: clean(source.firstName, 60),
    middleName: clean(source.middleName, 60),
    lastName: clean(source.lastName, 60),
    street: clean(source.street ?? source.streetAddress, 120),
    city: clean(source.city, 60),
    state: clean(source.state, 2).toUpperCase(),
    postalCode: clean(source.postalCode ?? source.zip, 10).toUpperCase(),
    dateOfBirth: clean(source.dateOfBirth ?? source.dob, 10),
    licenseNumber: clean(source.licenseNumber, 30).toUpperCase(),
    licenseState: clean(source.licenseState ?? source.licenseIssuedIn, 2).toUpperCase(),
    licenseExpiration: clean(source.licenseExpiration, 10),
  };
  if (entryMethod === 'scan' && !license.licenseNumber && !license.firstName && !license.lastName) {
    throw new ApiError(400, 'Scan the license barcode, or switch to manual entry.');
  }
  return license;
}

export async function encryptLicensePayload(license: LicenseCaptureInput): Promise<string> {
  await ensurePiiKeysReady();
  const encrypted = encryptPii(JSON.stringify(license));
  if (!encrypted) throw new ApiError(500, 'License data cannot be stored without encryption.');
  return encrypted;
}

export function decryptLicensePayload(payload?: string | null): LicenseCaptureInput | null {
  if (!payload) return null;
  const plain = decryptPii(payload);
  if (!plain) return null;
  try {
    return JSON.parse(plain) as LicenseCaptureInput;
  } catch {
    return null;
  }
}

export function licenseAutofill(license: LicenseCaptureInput): {
  canonicalValues: Record<string, string>;
  fieldHints: Record<string, string>;
} {
  const canonicalValues: Record<string, string> = {};
  if (license.firstName) canonicalValues.firstName = license.firstName;
  if (license.lastName) canonicalValues.lastName = license.lastName;
  if (license.middleName) canonicalValues.middleInitial = license.middleName.slice(0, 1).toUpperCase();
  if (license.street) canonicalValues.streetAddress = license.street;
  if (license.city) canonicalValues.city = license.city;
  if (license.state) canonicalValues.state = license.state;
  if (license.postalCode) canonicalValues.zip = license.postalCode;
  if (license.dateOfBirth) canonicalValues.dob = license.dateOfBirth;
  if (license.firstName || license.lastName) {
    canonicalValues.fullName = [license.firstName, license.middleName, license.lastName].filter(Boolean).join(' ');
  }
  const fieldHints: Record<string, string> = {};
  if (license.licenseNumber) fieldHints.licenseNumber = license.licenseNumber;
  if (license.licenseState) fieldHints.licenseState = license.licenseState;
  if (license.licenseExpiration) fieldHints.licenseExpiration = license.licenseExpiration;
  return { canonicalValues, fieldHints };
}

export function applyLicenseFieldHints(
  fields: EmployeeDocumentField[],
  hints: Record<string, string>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (field.role !== 'employee') continue;
    const text = `${field.name} ${field.pdfName} ${field.label}`.toLowerCase();
    if (hints.licenseNumber && /(dl.?num|driver'?s? license number|license number)/.test(text) && !/state/.test(text)) {
      values[field.name] = hints.licenseNumber;
    }
    if (hints.licenseState && /(dl.?state|license issued|state of issuance|license state)/.test(text)) {
      values[field.name] = hints.licenseState;
    }
    if (hints.licenseExpiration && /(license exp|dl exp|expiration)/.test(text) && /license|dl/.test(text)) {
      values[field.name] = hints.licenseExpiration;
    }
  }
  return values;
}

export function licenseSummary(license: LicenseCaptureInput | null) {
  if (!license) return null;
  const number = String(license.licenseNumber || '');
  return {
    entryMethod: license.entryMethod,
    hasLicenseNumber: Boolean(number),
    licenseNumberLast4: number ? number.slice(-4) : '',
    licenseState: license.licenseState || '',
    licenseExpiration: license.licenseExpiration || '',
  };
}

export function isAllowedLicenseImage(buffer: Buffer, mimetype: string): boolean {
  if (!buffer?.length || buffer.length > 8 * 1024 * 1024) return false;
  if (mimetype === 'image/jpeg' || mimetype === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8;
  }
  if (mimetype === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mimetype === 'image/webp') {
    return buffer.slice(0, 4).toString() === 'RIFF' && buffer.slice(8, 12).toString() === 'WEBP';
  }
  return false;
}
