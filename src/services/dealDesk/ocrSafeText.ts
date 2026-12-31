/**
 * Conservative on-server OCR for Deal AI scans and photos.
 * Uses vendored Tesseract data only. No external OCR service.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { pdfTextLooksReliable } from './pdfSafeText';

export const OCR_SAFE_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  maxPixels: 20_000_000,
  maxEdge: 2000,
  timeoutMs: 12_000,
  minConfidence: 78,
};

export interface OcrSafeTextResult {
  text: string;
  confidence: number;
  reliable: boolean;
  reason?: string;
}

function trainedDataDir(): string {
  const candidates = [
    path.join(__dirname, '../../assets/dealDesk'),
    path.join(__dirname, '../../../src/assets/dealDesk'),
    path.join(process.cwd(), 'src/assets/dealDesk'),
    path.join(process.cwd(), 'dist/assets/dealDesk'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'eng.traineddata.gz'))) return dir;
  }
  throw new Error('OCR language data is not installed');
}

async function preprocessImage(bytes: Buffer): Promise<Buffer> {
  const image = sharp(bytes, { failOn: 'truncated', limitInputPixels: OCR_SAFE_LIMITS.maxPixels });
  const meta = await image.metadata();
  if (!meta.width || !meta.height) throw new Error('unreadable image');
  return image
    .rotate()
    .grayscale()
    .resize({
      width: OCR_SAFE_LIMITS.maxEdge,
      height: OCR_SAFE_LIMITS.maxEdge,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
}

async function rawToPng(bytes: Buffer): Promise<Buffer> {
  const width = Number((bytes as any).width);
  const height = Number((bytes as any).height);
  const kind = Number((bytes as any).kind);
  if (!width || !height) return preprocessImage(bytes);
  const channels = kind === 1 ? 1 : kind === 2 ? 3 : 4;
  return sharp(bytes, { raw: { width, height, channels } })
    .png()
    .toBuffer()
    .then((png) => preprocessImage(png));
}

let workerPromise: Promise<any> | null = null;

async function createOcrWorker(): Promise<any> {
  const { createWorker } = await import('tesseract.js');
  const langPath = trainedDataDir();
  const cachePath = path.join(os.tmpdir(), 'suprah-deal-ocr');
  fs.mkdirSync(cachePath, { recursive: true });
  return createWorker('eng', 1, {
    langPath,
    cachePath,
    gzip: true,
    logger: () => undefined,
    errorHandler: () => undefined,
  });
}

async function getWorker(): Promise<any> {
  if (!workerPromise) {
    workerPromise = createOcrWorker().catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

export async function shutdownOcrWorker(): Promise<void> {
  if (!workerPromise) return;
  const pending = workerPromise;
  workerPromise = null;
  try {
    const worker = await pending;
    await worker.terminate();
  } catch {
    // Worker may already be gone.
  }
}

export async function ocrSafeText(bytes: Buffer, opts?: { rawPdfImage?: boolean }): Promise<OcrSafeTextResult> {
  if (!bytes?.length) return { text: '', confidence: 0, reliable: false, reason: 'empty file' };
  if (bytes.length > OCR_SAFE_LIMITS.maxBytes) {
    return { text: '', confidence: 0, reliable: false, reason: 'file too large' };
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const prepared = opts?.rawPdfImage ? await rawToPng(bytes) : await preprocessImage(bytes);
    const worker = await getWorker();
    const result = await Promise.race([
      worker.recognize(prepared) as Promise<{ data?: { text?: string; confidence?: number } }>,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('OCR timed out')), OCR_SAFE_LIMITS.timeoutMs);
      }),
    ]);
    const text = String(result?.data?.text || '').trim();
    const confidence = Number(result?.data?.confidence || 0);
    if (confidence < OCR_SAFE_LIMITS.minConfidence) {
      return { text: '', confidence, reliable: false, reason: 'OCR confidence too low' };
    }
    if (!pdfTextLooksReliable(text)) {
      return { text: '', confidence, reliable: false, reason: 'OCR text was not reliable' };
    }
    return { text, confidence, reliable: true };
  } catch (err: any) {
    if (String(err?.message || '') === 'OCR timed out') {
      await shutdownOcrWorker();
    }
    return { text: '', confidence: 0, reliable: false, reason: err?.message === 'OCR timed out' ? 'OCR timed out' : 'OCR failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
