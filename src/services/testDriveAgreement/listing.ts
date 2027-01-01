import Vehicle from '../../models/Vehicle.model';
import type { TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';
import { MAX_MMS_IMAGE_BYTES } from '../textMedia.service';
import type { OutgoingTextFile } from '../textMedia.service';

const PHOTO_FETCH_MS = 8_000;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

export function publicHttpUrl(value: unknown): string {
  const link = String(value || '').trim();
  if (!link || link.length > 500 || /\s/.test(link)) return '';
  try {
    const url = new URL(link);
    return url.protocol === 'https:' || url.protocol === 'http:' ? link : '';
  } catch {
    return '';
  }
}

export function listingUrlOf(vehicle: Partial<TestDriveVehicleSnapshot> | null | undefined): string {
  return publicHttpUrl(vehicle?.listingUrl);
}

export function photoUrlOf(vehicle: Partial<TestDriveVehicleSnapshot> | null | undefined): string {
  return publicHttpUrl(vehicle?.photoUrl);
}

export async function enrichVehicleMedia(organizationId: string, snapshot: TestDriveVehicleSnapshot): Promise<TestDriveVehicleSnapshot> {
  const vehicleId = snapshot.vehicleId ? String(snapshot.vehicleId) : '';
  const vin = String(snapshot.vin || '').trim().toUpperCase();
  const stock = String(snapshot.stock || '').trim();
  const query: Record<string, unknown> = { organizationId, isDeleted: { $ne: true } };
  let row: any = null;
  if (vehicleId) {
    row = await Vehicle.findOne({ ...query, _id: vehicleId }).select('vdpUrl images').lean();
  }
  if (!row && vin) {
    row = await Vehicle.findOne({ ...query, vin }).select('vdpUrl images').lean();
  }
  if (!row && stock) {
    row = await Vehicle.findOne({ ...query, stockNumber: stock }).select('vdpUrl images').lean();
  }
  const listingUrl = publicHttpUrl(row?.vdpUrl) || publicHttpUrl(snapshot.listingUrl);
  const photoUrl = publicHttpUrl(Array.isArray(row?.images) ? row.images[0] : '') || publicHttpUrl(snapshot.photoUrl);
  return { ...snapshot, listingUrl, photoUrl };
}

function contentTypeOf(header: string | null, url: string): string {
  const raw = String(header || '').split(';')[0].trim().toLowerCase();
  if (raw.startsWith('image/')) return raw;
  if (/\.png(\?|$)/i.test(url)) return 'image/png';
  if (/\.gif(\?|$)/i.test(url)) return 'image/gif';
  if (/\.webp(\?|$)/i.test(url)) return 'image/webp';
  return 'image/jpeg';
}

export async function fetchVehiclePhotoFile(photoUrl: string, filename: string): Promise<OutgoingTextFile | null> {
  const url = publicHttpUrl(photoUrl);
  if (!url || !/^https:\/\//i.test(url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PHOTO_FETCH_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok) return null;
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_PHOTO_BYTES) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > MAX_PHOTO_BYTES) return null;
    let contentType = contentTypeOf(response.headers.get('content-type'), url);
    let out = buffer;
    if (contentType === 'image/webp' || buffer.length > MAX_MMS_IMAGE_BYTES || !['image/jpeg', 'image/png', 'image/gif'].includes(contentType)) {
      try {
        const sharp = (await import('sharp')).default;
        out = await sharp(buffer).rotate().jpeg({ quality: 78 }).toBuffer();
        contentType = 'image/jpeg';
        if (out.length > MAX_MMS_IMAGE_BYTES) {
          out = await sharp(buffer).rotate().resize({ width: 1280, withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
        }
      } catch {
        return null;
      }
    }
    if (!out.length) return null;
    return {
      buffer: out,
      originalname: filename,
      mimetype: contentType,
      size: out.length,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
