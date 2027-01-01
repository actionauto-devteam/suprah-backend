import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { ApiError } from '../../utils/ApiError';
import { storageService, BucketType } from '../storage.service';

export const LICENSE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const LICENSE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const MAX_EDGE = 1600;
const JPEG_QUALITY = 78;

export interface PreparedLicenseImage {
  buffer: Buffer;
  contentType: 'image/jpeg';
  width: number;
  height: number;
}

function testRoot(): string {
  return path.join('/tmp', 'suprah-test-drive-license');
}

export function decodeLicenseDataUrl(value: unknown): { buffer: Buffer; mimetype: string; size: number } | null {
  const raw = String(value || '').trim();
  const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) return null;
  return { buffer, mimetype: match[1].toLowerCase(), size: buffer.length };
}

export async function staffLicenseImageUrl(key: string | undefined, leadId: string, side: 'front' | 'back'): Promise<string | null> {
  if (!key) return null;
  if (!key.startsWith('test-license:')) {
    const signed = await storageService.getSignedUrl(key, 15 * 60);
    if (signed) return signed;
  }
  return `/api/leads/${leadId}/license-images/${side}`;
}

export async function prepareLicenseImage(file: { buffer: Buffer; mimetype?: string; size?: number }): Promise<PreparedLicenseImage> {
  const size = file.size ?? file.buffer.length;
  if (!file.buffer?.length) throw new ApiError(400, 'Take a photo of the license.');
  if (size > LICENSE_IMAGE_MAX_BYTES) throw new ApiError(400, 'Each license photo must be 8 MB or smaller.');
  const mime = String(file.mimetype || '').toLowerCase();
  if (mime && !LICENSE_IMAGE_TYPES.has(mime) && mime !== 'application/octet-stream') {
    throw new ApiError(400, 'License photos must be JPG, PNG, WEBP, or HEIC.');
  }
  try {
    const sharp = (await import('sharp')).default;
    const image = sharp(file.buffer, { failOn: 'none' }).rotate();
    const meta = await image.metadata();
    if (!meta.width || !meta.height) throw new Error('unreadable');
    const buffer = await image
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();
    const out = await sharp(buffer).metadata();
    return { buffer, contentType: 'image/jpeg', width: out.width || meta.width, height: out.height || meta.height };
  } catch {
    throw new ApiError(400, 'That license photo could not be read. Take the picture again.');
  }
}

export async function storeLicenseImage(params: {
  organizationId: string;
  agreementId: string;
  side: 'front' | 'back';
  image: PreparedLicenseImage;
}): Promise<string> {
  const key = `test-drive-licenses/${params.organizationId}/${params.agreementId}/${params.side}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`;
  if (process.env.NODE_ENV === 'test') {
    const full = path.join(testRoot(), key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, params.image.buffer);
    return `test-license:${key}`;
  }
  return storageService.upload(
    { buffer: params.image.buffer, originalname: `${params.side}.jpg`, mimetype: 'image/jpeg' },
    `test-drive-licenses/${params.organizationId}/${params.agreementId}`,
    BucketType.PRIVATE,
    { allowLocalFallback: false },
  );
}

export async function streamLicenseImage(key: string): Promise<{ stream: Readable; contentType: string } | null> {
  if (!key) return null;
  if (key.startsWith('test-license:')) {
    const full = path.join(testRoot(), key.slice('test-license:'.length));
    try {
      const buffer = await fs.readFile(full);
      return { stream: Readable.from(buffer), contentType: 'image/jpeg' };
    } catch {
      return null;
    }
  }
  return storageService.streamPrivateFile(key);
}

export async function deleteLicenseImage(key?: string | null): Promise<void> {
  if (!key) return;
  if (key.startsWith('test-license:')) {
    await fs.unlink(path.join(testRoot(), key.slice('test-license:'.length))).catch(() => undefined);
    return;
  }
  await storageService.delete(key, BucketType.PRIVATE).catch(() => undefined);
}
