import {
  PDFArray,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFRadioGroup,
  PDFSignature,
  PDFTextField,
  PDFWidgetAnnotation,
} from 'pdf-lib';
import { EmployeeDocumentField, FieldType } from './types';

function widgetPageIndex(pdf: PDFDocument, widget: PDFWidgetAnnotation): number {
  const pages = pdf.getPages();
  const pageRef = widget.P();
  if (pageRef) {
    const idx = pages.findIndex((page) => page.ref === pageRef);
    if (idx >= 0) return idx;
  }
  for (let i = 0; i < pages.length; i += 1) {
    const annots = pages[i].node.lookup(PDFName.of('Annots'));
    if (!annots) continue;
    const arr = annots instanceof PDFArray ? annots : pdf.context.lookup(annots);
    if (!arr || !(arr instanceof PDFArray)) continue;
    for (const entry of arr.asArray()) {
      const dict = pdf.context.lookup(entry);
      if (dict === widget.dict) return i;
    }
  }
  return 0;
}

function fieldTypeOf(field: unknown): FieldType | null {
  if (field instanceof PDFSignature) return 'signature';
  if (field instanceof PDFCheckBox) return 'checkbox';
  if (field instanceof PDFRadioGroup) return 'radio';
  if (field instanceof PDFDropdown) return 'dropdown';
  if (field instanceof PDFTextField) return 'text';
  return null;
}

function optionsOf(field: unknown): string[] | undefined {
  try {
    if (field instanceof PDFRadioGroup || field instanceof PDFDropdown) {
      const options = field.getOptions();
      return options?.length ? options : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function sortFields<T extends { page: number; rect: { x: number; y: number; height: number } }>(fields: T[]): T[] {
  return [...fields].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const aTop = a.rect.y + a.rect.height;
    const bTop = b.rect.y + b.rect.height;
    if (Math.abs(aTop - bTop) > 2) return bTop - aTop;
    return a.rect.x - b.rect.x;
  });
}

export async function extractPdfFields(bytes: Buffer): Promise<{ pageCount: number; fields: EmployeeDocumentField[] }> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const form = pdf.getForm();
  const extracted: EmployeeDocumentField[] = [];

  for (const field of form.getFields()) {
    const type = fieldTypeOf(field);
    if (!type) continue;
    const widgets = field.acroField.getWidgets();
    const widget = widgets[0];
    if (!widget) continue;
    const rect = widget.getRectangle();
    const page = widgetPageIndex(pdf, widget) + 1;
    const pdfName = field.getName();
    extracted.push({
      name: pdfName,
      pdfName,
      label: pdfName,
      type,
      page,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      options: optionsOf(field),
      required: false,
      sensitive: false,
      role: 'employee',
    });
  }

  return { pageCount: pdf.getPageCount(), fields: sortFields(extracted) };
}

export function isPng(buffer: Buffer): boolean {
  return buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a;
}

export function decodeSignatureDataUrl(dataUrl: string): Buffer {
  const match = String(dataUrl || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error('Signature must be a PNG data URL');
  }
  const buffer = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  if (!isPng(buffer)) throw new Error('Signature must be a PNG image');
  if (buffer.length < 32 || buffer.length > 2 * 1024 * 1024) {
    throw new Error('Signature image is empty or too large');
  }
  return buffer;
}
