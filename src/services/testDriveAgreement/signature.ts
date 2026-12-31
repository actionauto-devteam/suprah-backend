import crypto from 'crypto';
import { ApiError } from '../../utils/ApiError';

/** Fits under the API-wide 512kb JSON body limit with the rest of the form. */
export const SIGNATURE_DATA_URL_MAX_CHARS = 350_000;
export const SIGNATURE_PNG_MAX_BYTES = 200_000;
export const SIGNATURE_PNG_MIN_BYTES = 32;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function decodeSignatureDataUrl(dataUrl: unknown): Buffer {
  const raw = String(dataUrl || '');
  if (raw.length > SIGNATURE_DATA_URL_MAX_CHARS) {
    throw new ApiError(400, 'The signature image is too large. Sign again with a smaller drawing.');
  }
  const match = raw.match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw new ApiError(400, 'Signature must be a PNG image.');
  const buffer = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  if (buffer.length < SIGNATURE_PNG_MIN_BYTES || buffer.length > SIGNATURE_PNG_MAX_BYTES) {
    throw new ApiError(400, 'The signature image is empty or too large.');
  }
  if (!buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new ApiError(400, 'Signature must be a PNG image.');
  }
  return buffer;
}

export function signatureSha256(png: Buffer): string {
  return crypto.createHash('sha256').update(png).digest('hex');
}
