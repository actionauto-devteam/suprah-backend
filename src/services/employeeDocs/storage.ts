/**
 * Employee document PDFs live in the private bucket (or local disk when R2
 * is not configured). They are never given a public URL; authenticated routes
 * stream the bytes back.
 *
 * Keys are isolated by dealership/owner scope:
 *   employee-docs/{dealershipOrOwnerScope}/templates/{templateId}.pdf
 *   employee-docs/{dealershipOrOwnerScope}/{employeeId}/{assignmentId}.pdf
 */
import crypto from 'crypto';
import path from 'path';
import { Readable } from 'stream';
import { storageService, BucketType } from '../storage.service';
import { DealershipScope } from './scope';

const memoryStore = new Map<string, { buffer: Buffer; contentType: string }>();

function useMemoryStore(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.EMPLOYEE_DOCS_MEMORY_STORAGE === '1';
}

export function dealershipStorageScope(scope: DealershipScope | string): string {
  if (typeof scope === 'string') return scope;
  return String(scope.dealershipId || scope.organizationId);
}

export function employeeDocFolder(orgId: string, kind: 'templates' | 'assignments' | 'signatures', id: string): string {
  return `employee-docs/${orgId}/${kind}/${id}`;
}

export function templatePdfKey(scope: DealershipScope | string, templateId: string): string {
  return `employee-docs/${dealershipStorageScope(scope)}/templates/${templateId}.pdf`;
}

export function assignmentStorageOwnerId(assignment: { employeeId?: unknown; _id?: unknown }): string {
  if (assignment.employeeId) return String(assignment.employeeId);
  return `external-${String(assignment._id || 'new-hire')}`;
}

export function signedPdfKey(scope: DealershipScope | string, employeeId: string, assignmentId: string): string {
  return `employee-docs/${dealershipStorageScope(scope)}/${employeeId}/${assignmentId}.pdf`;
}

export function licenseImageKey(
  scope: DealershipScope | string,
  employeeId: string,
  assignmentId: string,
  extension: string,
): string {
  const safeExt = extension.replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'jpg';
  return `employee-docs/${dealershipStorageScope(scope)}/${employeeId}/${assignmentId}-license.${safeExt}`;
}

export function signatureObjectKey(
  scope: DealershipScope | string,
  employeeId: string,
  assignmentId: string,
  who: 'employee' | 'manager' | 'examiner',
): string {
  return `employee-docs/${dealershipStorageScope(scope)}/${employeeId}/${assignmentId}-${who}-signature.png`;
}

export function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function putEmployeeDocAtKey(
  key: string,
  file: { buffer: Buffer; originalname: string; mimetype: string },
): Promise<string> {
  if (useMemoryStore()) {
    memoryStore.set(key, { buffer: file.buffer, contentType: file.mimetype });
    return key;
  }
  const folder = path.posix.dirname(key);
  const fileName = path.posix.basename(key);
  return storageService.upload(
    { buffer: file.buffer, originalname: fileName, mimetype: file.mimetype },
    folder,
    BucketType.PRIVATE,
    { allowLocalFallback: true, preserveFilename: true },
  );
}

export async function putEmployeeDocFile(
  orgId: string,
  kind: 'templates' | 'assignments' | 'signatures',
  id: string,
  file: { buffer: Buffer; originalname: string; mimetype: string },
): Promise<string> {
  const safeName = file.originalname.replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'file.bin';
  const key = `${employeeDocFolder(orgId, kind, id)}/${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${safeName}`;
  if (useMemoryStore()) {
    memoryStore.set(key, { buffer: file.buffer, contentType: file.mimetype });
    return key;
  }
  return storageService.upload(
    { buffer: file.buffer, originalname: safeName, mimetype: file.mimetype },
    employeeDocFolder(orgId, kind, id),
    BucketType.PRIVATE,
    { allowLocalFallback: true, preserveFilename: false },
  );
}

export async function getEmployeeDocBuffer(key: string, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  if (!key) throw new Error('Document not found in storage');
  if (memoryStore.has(key)) return memoryStore.get(key)!.buffer;

  const streamed = await storageService.streamPrivateFile(key);
  if (!streamed) throw new Error('Document not found in storage');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of streamed.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      streamed.stream.destroy();
      throw new Error('File too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function getEmployeeDocStream(key: string): Promise<{ stream: Readable; contentType: string } | null> {
  if (memoryStore.has(key)) {
    const stored = memoryStore.get(key)!;
    return { stream: Readable.from(stored.buffer), contentType: stored.contentType || 'application/pdf' };
  }
  const streamed = await storageService.streamPrivateFile(key);
  if (!streamed) return null;
  return { stream: streamed.stream, contentType: streamed.contentType || 'application/pdf' };
}

export function resetEmployeeDocMemoryStoreForTests(): void {
  memoryStore.clear();
}

export function employeeDocMemoryKeysForTests(): string[] {
  return [...memoryStore.keys()];
}
