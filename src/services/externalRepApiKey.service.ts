import crypto from 'crypto';
import mongoose from 'mongoose';
import ExternalRepApiKey, { EXTERNAL_REP_SCOPES, ExternalRepScope } from '../models/ExternalRepApiKey.model';
import AuditLog from '../models/AuditLog.model';
import { ApiError } from '../utils/ApiError';
import logger from '../utils/logger';

export const EXTERNAL_REP_KEY_PREFIX = 'srk_';

export interface PublicExternalRepApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ExternalRepScope[];
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  createdByName: string;
}

export interface CreatedExternalRepApiKey extends PublicExternalRepApiKey {
  key: string;
}

export interface AuthenticatedExternalRepKey {
  id: string;
  organizationId: string;
  scopes: ExternalRepScope[];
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

export function hashExternalRepApiKey(plain: string): string {
  return crypto.createHash('sha256').update(plain).digest('hex');
}

function parseScopes(raw: unknown): ExternalRepScope[] {
  if (raw === undefined) return ['rep:messages'];
  if (!Array.isArray(raw) || !raw.length) throw new ApiError(400, 'scopes must include rep:messages or rep:calls');
  const allowed = new Set<string>(EXTERNAL_REP_SCOPES);
  const scopes = [...new Set(raw.map((item) => String(item)))];
  if (scopes.some((item) => !allowed.has(item))) throw new ApiError(400, 'Unknown API key scope');
  return scopes as ExternalRepScope[];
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
}): PublicExternalRepApiKey {
  const lastUsedAt = doc.lastUsedAt ? new Date(doc.lastUsedAt as string | number | Date) : null;
  const revokedAt = doc.revokedAt ? new Date(doc.revokedAt as string | number | Date) : null;
  const createdAt = doc.createdAt ? new Date(doc.createdAt as string | number | Date) : null;
  const scopes = Array.isArray(doc.scopes)
    ? doc.scopes
      .map((item) => String(item))
      .filter((item): item is ExternalRepScope => (EXTERNAL_REP_SCOPES as readonly string[]).includes(item))
    : ['rep:messages' as ExternalRepScope];
  return {
    id: idOf(doc._id),
    name: typeof doc.name === 'string' ? doc.name : 'External rep',
    keyPrefix: typeof doc.keyPrefix === 'string' ? doc.keyPrefix : '',
    scopes: scopes.length ? scopes : ['rep:messages'],
    lastUsedAt: lastUsedAt && !Number.isNaN(lastUsedAt.getTime()) ? lastUsedAt.toISOString() : null,
    revokedAt: revokedAt && !Number.isNaN(revokedAt.getTime()) ? revokedAt.toISOString() : null,
    createdAt: createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt.toISOString() : null,
    createdByName: typeof doc.createdByName === 'string' ? doc.createdByName : '',
  };
}

export async function createExternalRepApiKey(input: {
  organizationId: string;
  actorId: string;
  actorName: string;
  name?: unknown;
  scopes?: unknown;
}): Promise<CreatedExternalRepApiKey> {
  const name = typeof input.name === 'string' && input.name.trim()
    ? input.name.trim().slice(0, 80)
    : 'External rep';
  const scopes = parseScopes(input.scopes);
  const plain = `${EXTERNAL_REP_KEY_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
  const created = await ExternalRepApiKey.create({
    organizationId: input.organizationId,
    name,
    keyHash: hashExternalRepApiKey(plain),
    keyPrefix: plain.slice(0, 12),
    scopes,
    createdById: mongoose.isValidObjectId(input.actorId) ? input.actorId : null,
    createdByName: input.actorName.trim().slice(0, 200) || 'Someone',
  });

  try {
    await AuditLog.create({
      entityType: 'Organization',
      entityId: input.organizationId,
      action: 'CREATE',
      reason: 'External rep API key created',
      performedBy: input.actorId,
      organizationId: input.organizationId,
      changes: { keyId: String(created._id), name, scopes, keyPrefix: created.keyPrefix },
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[ExternalRep] Key audit failed');
  }

  return { ...toPublic(created), key: plain };
}

export async function listExternalRepApiKeys(organizationId: string): Promise<PublicExternalRepApiKey[]> {
  const rows = await ExternalRepApiKey.find({ organizationId }).sort({ createdAt: -1 }).lean();
  return rows.map((row) => toPublic(row));
}

export async function revokeExternalRepApiKey(input: {
  organizationId: string;
  keyId: string;
  actorId: string;
}): Promise<PublicExternalRepApiKey> {
  if (!mongoose.isValidObjectId(input.keyId)) throw new ApiError(404, 'API key not found');
  const updated = await ExternalRepApiKey.findOneAndUpdate(
    { _id: input.keyId, organizationId: input.organizationId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
    { new: true },
  ).lean();
  if (!updated) throw new ApiError(404, 'API key not found');

  try {
    await AuditLog.create({
      entityType: 'Organization',
      entityId: input.organizationId,
      action: 'UPDATE',
      reason: 'External rep API key revoked',
      performedBy: input.actorId,
      organizationId: input.organizationId,
      changes: { keyId: input.keyId, revoked: true },
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[ExternalRep] Key revoke audit failed');
  }

  return toPublic(updated);
}

function bearerToken(authorization: unknown): string {
  const header = typeof authorization === 'string' ? authorization.trim() : '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export async function authenticateExternalRepApiKey(
  authorization: unknown,
  requiredScope: ExternalRepScope = 'rep:messages',
): Promise<AuthenticatedExternalRepKey> {
  const token = bearerToken(authorization);
  if (!token) throw new ApiError(401, 'Unauthorized');
  const keyHash = hashExternalRepApiKey(token);
  const doc = await ExternalRepApiKey.findOne({ keyHash }).lean();
  if (!doc) throw new ApiError(401, 'Unauthorized');
  if (doc.revokedAt) throw new ApiError(401, 'Unauthorized');
  const scopes = Array.isArray(doc.scopes) ? doc.scopes : [];
  if (!scopes.includes(requiredScope)) throw new ApiError(403, 'Forbidden');
  await ExternalRepApiKey.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => undefined);
  return {
    id: idOf(doc._id),
    organizationId: idOf(doc.organizationId),
    scopes: scopes as ExternalRepScope[],
  };
}
