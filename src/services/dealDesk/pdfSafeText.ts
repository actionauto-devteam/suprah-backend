/**
 * Bounded on-server PDF text extraction for Deal AI.
 * Reads the text layer and AcroForm fields. Does not render pages.
 */
import { PDFDocument, PDFTextField, PDFDropdown, PDFRadioGroup, PDFCheckBox } from 'pdf-lib';

export const PDF_SAFE_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  maxPages: 8,
  maxChars: 40_000,
  timeoutMs: 8_000,
};

export interface PdfSafeTextResult {
  text: string;
  formText: string;
  pageCount: number;
  imageOnly: boolean;
  reliable: boolean;
  reason?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

let pdfjsModule: any = null;
function loadPdfJs(): any {
  if (!pdfjsModule) {
    // CJS legacy build so Jest and the production CommonJS server can both load it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    pdfjsModule = require('pdfjs-dist/legacy/build/pdf.js');
  }
  return pdfjsModule;
}

function fieldValue(field: unknown): string {
  try {
    if (field instanceof PDFTextField) return String(field.getText() || '').trim();
    if (field instanceof PDFDropdown) return (field.getSelected() || []).join(', ').trim();
    if (field instanceof PDFRadioGroup) return String(field.getSelected() || '').trim();
    if (field instanceof PDFCheckBox) return field.isChecked() ? 'yes' : '';
  } catch {
    return '';
  }
  return '';
}

export async function extractPdfFormText(bytes: Buffer): Promise<string> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const lines: string[] = [];
  try {
    const form = pdf.getForm();
    for (const field of form.getFields()) {
      const name = String(field.getName() || '').trim();
      const value = fieldValue(field);
      if (!name && !value) continue;
      lines.push(value ? `${name}: ${value}` : name);
    }
  } catch {
    return '';
  }
  return lines.join('\n');
}

async function extractPdfLayerText(bytes: Buffer): Promise<{ text: string; pageCount: number }> {
  const pdfjs = loadPdfJs();
  const loading = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: true,
    verbosity: 0,
    stopAtErrors: false,
  });
  const pdf = await loading.promise;
  try {
    const pageCount = Math.min(pdf.numPages || 0, PDF_SAFE_LIMITS.maxPages);
    if ((pdf.numPages || 0) > PDF_SAFE_LIMITS.maxPages) {
      throw new Error('PDF has too many pages for safe extraction');
    }
    const pages: string[] = [];
    for (let i = 1; i <= pageCount; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent({ disableCombineTextItems: false });
      const line = (content.items || [])
        .map((item: any) => (typeof item?.str === 'string' ? item.str : ''))
        .filter(Boolean)
        .join(' ');
      if (line.trim()) pages.push(line.trim());
    }
    return { text: pages.join('\n'), pageCount: pdf.numPages || pageCount };
  } finally {
    await pdf.destroy().catch(() => undefined);
  }
}

function letterCount(text: string): number {
  return (text.match(/[A-Za-z]/g) || []).length;
}

export function pdfTextLooksReliable(text: string): boolean {
  const letters = letterCount(text);
  if (letters >= 40) return true;
  return /\b(employer|income|applicant|address|occupation|residence|pay\s*stub|gross)\b/i.test(text) && letters >= 16;
}

export async function extractPdfSafeText(bytes: Buffer): Promise<PdfSafeTextResult> {
  if (!bytes?.length) {
    return { text: '', formText: '', pageCount: 0, imageOnly: true, reliable: false, reason: 'empty file' };
  }
  if (bytes.length > PDF_SAFE_LIMITS.maxBytes) {
    return { text: '', formText: '', pageCount: 0, imageOnly: false, reliable: false, reason: 'file too large' };
  }
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return { text: '', formText: '', pageCount: 0, imageOnly: false, reliable: false, reason: 'not a PDF' };
  }

  try {
    const extracted = await withTimeout(
      (async () => {
        const [layer, formText] = await Promise.all([
          extractPdfLayerText(bytes).catch(() => ({ text: '', pageCount: 0 })),
          extractPdfFormText(bytes).catch(() => ''),
        ]);
        return { layer, formText };
      })(),
      PDF_SAFE_LIMITS.timeoutMs,
      'PDF extraction timed out',
    );
    const text = [extracted.layer.text, extracted.formText].filter(Boolean).join('\n').slice(0, PDF_SAFE_LIMITS.maxChars);
    const reliable = pdfTextLooksReliable(text) || pdfTextLooksReliable(extracted.formText) || extracted.formText.trim().length >= 12;
    return {
      text,
      formText: extracted.formText,
      pageCount: extracted.layer.pageCount,
      imageOnly: !reliable,
      reliable,
      reason: reliable ? undefined : 'no reliable digital text layer',
    };
  } catch (err: any) {
    return {
      text: '',
      formText: '',
      pageCount: 0,
      imageOnly: true,
      reliable: false,
      reason: err?.message || 'PDF extraction failed',
    };
  }
}

/** Best-effort extraction of embedded page images from a scanned PDF. */
export async function extractPdfEmbeddedImages(bytes: Buffer, maxImages = 3): Promise<Buffer[]> {
  const pdfjs = loadPdfJs();
  const loading = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const pdf = await loading.promise;
  const images: Buffer[] = [];
  try {
    const pages = Math.min(pdf.numPages || 0, maxImages);
    for (let i = 1; i <= pages && images.length < maxImages; i += 1) {
      const page = await pdf.getPage(i);
      const ops = await page.getOperatorList();
      for (let j = 0; j < ops.fnArray.length && images.length < maxImages; j += 1) {
        const fn = ops.fnArray[j];
        if (fn !== pdfjs.OPS.paintImageXObject && fn !== pdfjs.OPS.paintInlineImageXObject) continue;
        const name = ops.argsArray[j]?.[0];
        const img = await new Promise<any>((resolve) => {
          try {
            page.objs.get(name, resolve);
          } catch {
            resolve(null);
          }
        });
        if (!img?.data || !img.width || !img.height) continue;
        images.push(Buffer.from(img.data));
        (images[images.length - 1] as any).width = img.width;
        (images[images.length - 1] as any).height = img.height;
        (images[images.length - 1] as any).kind = img.kind;
      }
    }
  } finally {
    await pdf.destroy().catch(() => undefined);
  }
  return images;
}
