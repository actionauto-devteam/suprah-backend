/**
 * Employee document PDFs live in the private bucket (or local disk when R2
 * is not configured). They are never given a public URL; authenticated routes
 * stream the bytes back.
 */
import crypto from 'crypto';
import { Readable } from 'stream';
import { storageService, BucketType } from '../storage.service';

const memoryStore = new Map<string, { buffer: Buffer; contentType: string }>();

function useMemoryStore(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.EMPLOYEE_DOCS_MEMORY_STORAGE === '1';
}

export function employeeDocFolder(orgId: string, kind: 'templates' | 'assignments' | 'signatures', id: string): string {
  return `employee-docs/${orgId}/${kind}/${id}`;
}

export function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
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
