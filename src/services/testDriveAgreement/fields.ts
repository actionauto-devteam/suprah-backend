import { ApiError } from '../../utils/ApiError';
import { decodeSignatureDataUrl, signatureSha256 } from './signature';

export interface SignerFields {
  firstName: string;
  middleName: string;
  lastName: string;
  street: string;
  city: string;
  state: string;
  postalCode: string;
  dateOfBirth: string;
  licenseNumber: string;
  licenseState: string;
  licenseExpiration: string;
  insuranceCarrier: string;
}

const clean = (value: unknown, max: number) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATE = /^[A-Z]{2}$/;
const POSTAL = /^(\d{5}(-\d{4})?|[A-Z]\d[A-Z] ?\d[A-Z]\d)$/i;
const LICENSE = /^[A-Z0-9-]{4,30}$/i;

function parseDateOnly(value: string): Date | null {
  if (!DATE.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  if (date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

function ageOn(dob: Date, now: Date): number {
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const month = now.getUTCMonth() - dob.getUTCMonth();
  if (month < 0 || (month === 0 && now.getUTCDate() < dob.getUTCDate())) age -= 1;
  return age;
}

function requireText(value: unknown, label: string, max: number, min = 1): string {
  const text = clean(value, max);
  if (text.length < min) throw new ApiError(400, `${label} is required.`);
  return text;
}

export function readSignerSubmission(body: Record<string, unknown>, now = new Date()): {
  signer: SignerFields;
  signaturePng: Buffer;
  signatureSha256: string;
  signatureDataUrl: string;
  entryMethod: 'scan' | 'manual' | 'photo';
} {
  const address = body.address && typeof body.address === 'object' ? (body.address as Record<string, unknown>) : {};
  const firstName = requireText(body.firstName, 'First name', 60);
  const lastName = requireText(body.lastName, 'Last name', 60);
  const middleName = clean(body.middleName, 60);
  const street = requireText(body.street ?? address.street, 'Street address', 120);
  const city = requireText(body.city ?? address.city, 'City', 60);
  const state = requireText(body.state ?? address.state, 'State', 2).toUpperCase();
  const postalCode = requireText(body.postalCode ?? address.postalCode, 'ZIP code', 10).toUpperCase();
  const dateOfBirth = requireText(body.dateOfBirth, 'Date of birth', 10);
  const licenseNumber = requireText(body.licenseNumber, 'License number', 30).toUpperCase();
  const licenseState = requireText(body.licenseState, 'Issuing state', 2).toUpperCase();
  const licenseExpiration = requireText(body.licenseExpiration, 'License expiration', 10);
  const insuranceCarrier = requireText(body.insuranceCarrier, 'Insurance carrier', 80, 2);

  if (!STATE.test(state)) throw new ApiError(400, 'State must be a two-letter code.');
  if (!STATE.test(licenseState)) throw new ApiError(400, 'Issuing state must be a two-letter code.');
  if (!POSTAL.test(postalCode.replace(/\s+/g, ''))) throw new ApiError(400, 'Enter a valid ZIP code.');
  if (!LICENSE.test(licenseNumber)) throw new ApiError(400, 'Enter a valid license number.');

  const dob = parseDateOnly(dateOfBirth);
  if (!dob) throw new ApiError(400, 'Date of birth must be YYYY-MM-DD.');
  const age = ageOn(dob, now);
  if (age < 18 || age > 100) throw new ApiError(400, 'The driver must be at least 18 years old.');

  const expires = parseDateOnly(licenseExpiration);
  if (!expires) throw new ApiError(400, 'License expiration must be YYYY-MM-DD.');
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (expires.getTime() < today.getTime()) throw new ApiError(400, 'This license is expired.');

  if (body.disclosureAcknowledged !== true && body.disclosureAcknowledged !== 'true') {
    throw new ApiError(400, 'You must acknowledge the test drive agreement before signing.');
  }
  const version = clean(body.disclosureVersion, 40);
  if (!version) throw new ApiError(400, 'Disclosure version is required.');

  const signatureDataUrl = String(body.signatureDataUrl || '');
  const signaturePng = decodeSignatureDataUrl(signatureDataUrl);
  const entryMethod = body.entryMethod === 'scan' ? 'scan' : body.entryMethod === 'photo' ? 'photo' : 'manual';

  return {
    signer: {
      firstName,
      middleName,
      lastName,
      street,
      city,
      state,
      postalCode,
      dateOfBirth,
      licenseNumber,
      licenseState,
      licenseExpiration,
      insuranceCarrier,
    },
    signaturePng,
    signatureSha256: signatureSha256(signaturePng),
    signatureDataUrl,
    entryMethod,
  };
}
