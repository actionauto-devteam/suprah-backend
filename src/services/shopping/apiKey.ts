import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  SHOPPING_VALUATION_SCOPES,
  ShoppingValuationApiKey,
  ShoppingValuationScope,
} from '../../models/ShoppingValuationApiKey.model';
import { ApiError } from '../../utils/ApiError';
import { writeShoppingAudit } from './audit';

export const SHOPPING_VALUATION_KEY_PREFIX = 'svk_';

export interface PublicShoppingValuationApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ShoppingValuationScope[];
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  createdByName: string;
}

export interface AuthenticatedShoppingValuationKey {
  id: string;
  organizationId: string;
  scopes: ShoppingValuationScope[];
}

export function hashShoppingValuationApiKey(plain: string): string {
  return crypto.createHash('sha256').update(plain).digest('hex');
}

function idOf(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof (value as { toString?: () => string }).toString === 'function') {
    const text = (value as { toString: () => string }).toString();
    if (text && text !== '[object Object]') return text;
  }
  return '';
}

function toPublic(doc: {
  _id?: unknown;
  name?: unknown;
  keyPrefix?: unknown;
  scopes?: unknown;
  lastUsedAt?: unknown;
  revokedAt?: unknown;
  createdAt?: unknown;
  createdByName?: unknown;
}): PublicShoppingValuationApiKey {
  const lastUsedAt = doc.lastUsedAt ? new Date(doc.lastUsedAt as string | number | Date) : null;
  const revokedAt = doc.revokedAt ? new Date(doc.revokedAt as string | number | Date) : null;
  const createdAt = doc.createdAt ? new Date(doc.createdAt as string | number | Date) : null;
  const scopes = Array.isArray(doc.scopes)
    ? doc.scopes.filter((item): item is ShoppingValuationScope =>
        (SHOPPING_VALUATION_SCOPES as readonly string[]).includes(String(item)),
      )
    : [...SHOPPING_VALUATION_SCOPES];
  return {
    id: idOf(doc._id),
    name: typeof doc.name === 'string' ? doc.name : 'Valuation assistant',
    keyPrefix: typeof doc.keyPrefix === 'string' ? doc.keyPrefix : '',
    scopes: scopes.length ? scopes : [...SHOPPING_VALUATION_SCOPES],
    lastUsedAt: lastUsedAt && !Number.isNaN(lastUsedAt.getTime()) ? lastUsedAt.toISOString() : null,
    revokedAt: revokedAt && !Number.isNaN(revokedAt.getTime()) ? revokedAt.toISOString() : null,
    createdAt: createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt.toISOString() : null,
    createdByName: typeof doc.createdByName === 'string' ? doc.createdByName : '',
  };
}

export async function createShoppingValuationApiKey(input: {
  organizationId: string;
  actorId: string;
  actorName: string;
  name?: unknown;
}): Promise<PublicShoppingValuationApiKey & { key: string }> {
  const name =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim().slice(0, 80)
      : 'Valuation assistant';
  const plain = `${SHOPPING_VALUATION_KEY_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
  const created = await ShoppingValuationApiKey.create({
    organizationId: input.organizationId,
    name,
    keyHash: hashShoppingValuationApiKey(plain),
    keyPrefix: plain.slice(0, 12),
    scopes: [...SHOPPING_VALUATION_SCOPES],
    createdById: mongoose.isValidObjectId(input.actorId) ? input.actorId : null,
    createdByName: input.actorName.trim().slice(0, 200) || 'Someone',
  });
  await writeShoppingAudit({
    organizationId: input.organizationId,
    action: 'api_key_created',
    actorType: 'staff',
    actorId: input.actorId,
    details: { keyId: String(created._id), name, keyPrefix: created.keyPrefix },
  });
  return { ...toPublic(created), key: plain };
}

export async function listShoppingValuationApiKeys(organizationId: string) {
  const rows = await ShoppingValuationApiKey.find({ organizationId }).sort({ createdAt: -1 }).lean();
  return rows.map((row) => toPublic(row));
}

export async function revokeShoppingValuationApiKey(input: {
  organizationId: string;
  keyId: string;
  actorId: string;
}) {
  if (!mongoose.isValidObjectId(input.keyId)) throw new ApiError(404, 'API key not found');
  const updated = await ShoppingValuationApiKey.findOneAndUpdate(
    { _id: input.keyId, organizationId: input.organizationId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
    { new: true },
  ).lean();
  if (!updated) throw new ApiError(404, 'API key not found');
  await writeShoppingAudit({
    organizationId: input.organizationId,
    action: 'api_key_revoked',
    actorType: 'staff',
    actorId: input.actorId,
    details: { keyId: input.keyId },
  });
  return toPublic(updated);
}

function bearerToken(authorization: unknown): string {
  const header = typeof authorization === 'string' ? authorization.trim() : '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export async function authenticateShoppingValuationApiKey(
  authorization: unknown,
  requiredScope: ShoppingValuationScope,
): Promise<AuthenticatedShoppingValuationKey> {
  const token = bearerToken(authorization);
  if (!token) throw new ApiError(401, 'Unauthorized');
  const doc = await ShoppingValuationApiKey.findOne({ keyHash: hashShoppingValuationApiKey(token) }).lean();
  if (!doc || doc.revokedAt) throw new ApiError(401, 'Unauthorized');
  const scopes = Array.isArray(doc.scopes) ? doc.scopes : [];
  if (!scopes.includes(requiredScope)) throw new ApiError(403, 'Forbidden');
  await ShoppingValuationApiKey.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => undefined);
  return {
    id: idOf(doc._id),
    organizationId: idOf(doc.organizationId),
    scopes: scopes as ShoppingValuationScope[],
  };
}
