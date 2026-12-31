/**
 * Worker thread for PDF parsing and OCR. Raw document text never leaves this thread.
 */
import { parentPort } from 'worker_threads';
import { extractPdfPages, extractPdfFormText, pdfTextLooksReliable, PDF_SAFE_LIMITS } from './pdfSafeText';
import { ocrSafeText, shutdownOcrWorker } from './ocrSafeText';
import { parseCreditDocumentText } from './creditDocParse';
import { allowlistDealFields, hasAllowlistedFields } from './fieldAllowlist';
import { redactDobFromUnknownText, redactSsnsFromUnknownText, residualDobRisk, residualSsnRisk } from './ssnRedact';

const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

async function readPdf(buffer: Buffer): Promise<{ text: string; reliable: boolean; reason?: string }> {
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return { text: '', reliable: false, reason: 'not a PDF' };
  }
  let destroy: (() => Promise<void>) | undefined;
  try {
    const extracted = await extractPdfPages(buffer);
    destroy = extracted.destroy;
    const formText = await extractPdfFormText(buffer).catch(() => '');
    const parts: string[] = [];
    if (formText) parts.push(formText);
    for (const page of extracted.pages) {
      if (page.reliable) {
        parts.push(page.text);
        continue;
      }
      if (!page.images.length) {
        if (page.text) parts.push(page.text);
        continue;
      }
      for (const image of page.images) {
        const ocr = await ocrSafeText(image, { rawPdfImage: true });
        if (!ocr.reliable) return { text: '', reliable: false, reason: ocr.reason || 'scan OCR was not reliable' };
        parts.push(ocr.text);
      }
    }
    const text = parts.join('\n').slice(0, PDF_SAFE_LIMITS.maxChars);
    const reliable = pdfTextLooksReliable(text) || pdfTextLooksReliable(formText);
    return { text, reliable, reason: reliable ? undefined : 'no reliable text' };
  } finally {
    await destroy?.();
  }
}

async function handle(msg: { mime: string; kind: string; buffer: Buffer }) {
  const buffer = Buffer.isBuffer(msg.buffer) ? msg.buffer : Buffer.from(msg.buffer);
  let raw = '';
  if (msg.mime === 'application/pdf') {
    const pdf = await readPdf(buffer);
    if (!pdf.reliable) return { ok: false, reason: pdf.reason || 'no reliable text' };
    raw = pdf.text;
  } else if (IMAGE_MIMES.includes(msg.mime)) {
    const ocr = await ocrSafeText(buffer);
    if (!ocr.reliable) return { ok: false, reason: ocr.reason || 'photo OCR was not reliable' };
    raw = ocr.text;
  } else {
    return { ok: false, reason: 'unsupported file type' };
  }

  if (msg.kind === 'drivers_license') {
    raw = '';
    return { ok: false, reason: 'driver licenses stay on this server' };
  }

  const parsed = parseCreditDocumentText(raw, msg.kind);
  const data = allowlistDealFields(parsed.data);
  const redactedText = redactDobFromUnknownText(redactSsnsFromUnknownText(raw)).slice(0, 12_000);
  raw = '';
  if (msg.kind === 'credit_app' || msg.kind === 'proof_income') {
    if (!hasAllowlistedFields(data)) return { ok: false, reason: 'no allowlisted fields could be read' };
    return { ok: true, data };
  }
  if (!redactedText || residualSsnRisk(redactedText) || residualDobRisk(redactedText)) {
    return { ok: false, reason: 'document text could not be made safe for AI' };
  }
  return { ok: true, data, text: redactedText };
}

parentPort?.on('message', async (msg: any) => {
  if (msg?.type === 'shutdown') {
    await shutdownOcrWorker();
    parentPort?.postMessage({ id: msg.id, ok: true });
    return;
  }
  try {
    const result = await handle(msg);
    parentPort?.postMessage({ id: msg.id, ...result });
  } catch {
    parentPort?.postMessage({ id: msg.id, ok: false, reason: 'document parse failed' });
  }
});
