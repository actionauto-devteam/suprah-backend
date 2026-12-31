/**
 * Bounded on-server PDF text extraction for Deal AI.
 * Reads the text layer and AcroForm fields. Mixed pages can fall back to images.
 */
import { PDFDocument, PDFTextField, PDFDropdown, PDFRadioGroup, PDFCheckBox } from 'pdf-lib';

export const PDF_SAFE_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  maxPages: 8,
  maxChars: 40_000,
  timeoutMs: 8_000,
};

export interface PdfPageExtract {
  page: number;
  text: string;
  reliable: boolean;
  images: Array<Buffer & { width?: number; height?: number; kind?: number }>;
}

export interface PdfSafeTextResult {
  text: string;
  formText: string;
  pageCount: number;
  pages: PdfPageExtract[];
  imageOnly: boolean;
  reliable: boolean;
  reason?: string;
}

let pdfjsLoader: Promise<any> | null = null;
function loadPdfJs(): Promise<any> {
  if (!pdfjsLoader) {
    pdfjsLoader = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsLoader;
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

function letterCount(text: string): number {
  return (text.match(/[A-Za-z]/g) || []).length;
}

export function pdfTextLooksReliable(text: string): boolean {
  const letters = letterCount(text);
  if (letters >= 40) return true;
  return /\b(employer|income|applicant|address|occupation|residence|pay\s*stub|gross)\b/i.test(text) && letters >= 16;
}

async function pageImages(pdfjs: any, page: any, maxImages: number): Promise<PdfPageExtract['images']> {
  const images: PdfPageExtract['images'] = [];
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
    const buf = Buffer.from(img.data) as PdfPageExtract['images'][number];
    buf.width = img.width;
    buf.height = img.height;
    buf.kind = img.kind;
    images.push(buf);
  }
  return images;
}

export async function extractPdfPages(bytes: Buffer): Promise<{ pages: PdfPageExtract[]; pageCount: number; destroy: () => Promise<void> }> {
  const pdfjs = await loadPdfJs();
  const loading = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: true,
    verbosity: 0,
    stopAtErrors: false,
    enableXfa: false,
  });
  const pdf = await loading.promise;
  const destroy = async () => {
    await pdf.destroy().catch(() => undefined);
    await loading.destroy?.().catch(() => undefined);
  };
  try {
    if ((pdf.numPages || 0) > PDF_SAFE_LIMITS.maxPages) {
      throw new Error('PDF has too many pages for safe extraction');
    }
    const pages: PdfPageExtract[] = [];
    for (let i = 1; i <= (pdf.numPages || 0); i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent({ disableCombineTextItems: false });
      const text = (content.items || [])
        .map((item: any) => (typeof item?.str === 'string' ? item.str : ''))
        .filter(Boolean)
        .join(' ')
        .trim();
      const reliable = pdfTextLooksReliable(text);
      const images = reliable ? [] : await pageImages(pdfjs, page, 2);
      pages.push({ page: i, text, reliable, images });
    }
    return { pages, pageCount: pdf.numPages || pages.length, destroy };
  } catch (err) {
    await destroy();
    throw err;
  }
}

export async function extractPdfSafeText(bytes: Buffer): Promise<PdfSafeTextResult> {
  if (!bytes?.length) {
    return { text: '', formText: '', pageCount: 0, pages: [], imageOnly: true, reliable: false, reason: 'empty file' };
  }
  if (bytes.length > PDF_SAFE_LIMITS.maxBytes) {
    return { text: '', formText: '', pageCount: 0, pages: [], imageOnly: false, reliable: false, reason: 'file too large' };
  }
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return { text: '', formText: '', pageCount: 0, pages: [], imageOnly: false, reliable: false, reason: 'not a PDF' };
  }

  let destroy: (() => Promise<void>) | undefined;
  try {
    const [extracted, formText] = await Promise.all([
      extractPdfPages(bytes),
      extractPdfFormText(bytes).catch(() => ''),
    ]);
    destroy = extracted.destroy;
    const pageText = extracted.pages.map((page) => page.text).filter(Boolean).join('\n');
    const text = [pageText, formText].filter(Boolean).join('\n').slice(0, PDF_SAFE_LIMITS.maxChars);
    const reliable = extracted.pages.some((page) => page.reliable) || pdfTextLooksReliable(formText) || formText.trim().length >= 12;
    return {
      text,
      formText,
      pageCount: extracted.pageCount,
      pages: extracted.pages,
      imageOnly: !reliable,
      reliable,
      reason: reliable ? undefined : 'no reliable digital text layer',
    };
  } catch (err: any) {
    return {
      text: '',
      formText: '',
      pageCount: 0,
      pages: [],
      imageOnly: true,
      reliable: false,
      reason: err?.message || 'PDF extraction failed',
    };
  } finally {
    await destroy?.();
  }
}
