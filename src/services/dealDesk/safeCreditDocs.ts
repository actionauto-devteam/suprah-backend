/**
 * Prepare credit applications and proof of income for Deal AI.
 * Text is extracted on this server, SSNs are stripped, and the raw file
 * never leaves the process.
 */
import { extractPdfEmbeddedImages, extractPdfSafeText } from './pdfSafeText';
import { ocrPdfImages, ocrSafeText } from './ocrSafeText';
import { parseCreditDocumentText, type LocalCreditParse } from './creditDocParse';
import { redactSsnsFromUnknownText, residualSsnRisk } from './ssnRedact';

export const SAFE_CREDIT_KINDS = ['credit_app', 'proof_income'] as const;
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export interface SafeCreditDoc {
  kind: string;
  text: string;
  local: LocalCreditParse;
}

export interface SafeCreditSkip {
  kind: string;
  reason: string;
}

const KIND_LABEL: Record<string, string> = {
  credit_app: 'Credit application',
  proof_income: 'Proof of income',
};

export function safeCreditSkipNote(skips: SafeCreditSkip[]): string {
  if (!skips.length) return '';
  const labels = [...new Set(skips.map((skip) => KIND_LABEL[skip.kind] || skip.kind))];
  const subject = labels.length === 2 ? `${labels[0]} and ${labels[1]}` : labels[0] || 'A sensitive document';
  const verb = labels.length === 1 ? 'was' : 'were';
  return `${subject} ${verb} skipped because the server could not extract reliable text with the Social Security number removed. Enter those details by hand.`;
}

function finishText(raw: string): { text: string; ok: boolean; reason?: string } {
  const redacted = redactSsnsFromUnknownText(raw);
  if (residualSsnRisk(redacted)) {
    return { text: '', ok: false, reason: 'SSN-like digits remained after redaction' };
  }
  if (!redacted || redacted.replace(/\[redacted\]/g, '').trim().length < 16) {
    return { text: '', ok: false, reason: 'no reliable text after redaction' };
  }
  return { text: redacted, ok: true };
}

export async function prepareSafeCreditDocument(doc: {
  kind: string;
  mime: string;
  size: number;
  buffer: Buffer;
}): Promise<{ ok: true; value: SafeCreditDoc } | { ok: false; skip: SafeCreditSkip }> {
  const skip = (reason: string) => ({ ok: false as const, skip: { kind: doc.kind, reason } });
  if (doc.size > 10 * 1024 * 1024 || doc.buffer.length > 10 * 1024 * 1024) {
    return skip('file too large');
  }

  let raw = '';
  if (doc.mime === 'application/pdf') {
    const pdf = await extractPdfSafeText(doc.buffer);
    raw = pdf.text;
    if (!pdf.reliable) {
      try {
        const images = await extractPdfEmbeddedImages(doc.buffer, 3);
        if (!images.length) return skip(pdf.reason || 'no reliable digital text');
        const ocr = await ocrPdfImages(images);
        if (!ocr.reliable) return skip(ocr.reason || 'scan OCR was not reliable');
        raw = ocr.text;
      } catch {
        return skip(pdf.reason || 'scan could not be read on the server');
      }
    }
  } else if (IMAGE_MIMES.includes(doc.mime)) {
    const ocr = await ocrSafeText(doc.buffer);
    if (!ocr.reliable) return skip(ocr.reason || 'photo OCR was not reliable');
    raw = ocr.text;
  } else {
    return skip('unsupported file type');
  }

  const local = parseCreditDocumentText(raw, doc.kind);
  const finished = finishText(raw);
  if (!finished.ok) return skip(finished.reason || 'redaction failed closed');
  return { ok: true, value: { kind: doc.kind, text: finished.text, local } };
}
