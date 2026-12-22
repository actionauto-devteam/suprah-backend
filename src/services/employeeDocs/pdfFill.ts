import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFFont,
  PDFRadioGroup,
  PDFTextField,
  StandardFonts,
  rgb,
} from 'pdf-lib';
import { sha256Hex } from './storage';
import { AuditCertificateInput, EmployeeDocumentField, FillPdfInput } from './types';

function asString(value: string | boolean | undefined): string {
  if (value === true) return 'true';
  if (value === false || value == null) return '';
  return String(value);
}

function truthy(value: string | boolean | undefined): boolean {
  if (value === true) return true;
  const text = asString(value).trim().toLowerCase();
  return ['true', 'yes', 'on', '1', 'checked', 'x'].includes(text);
}

async function drawSignature(
  pdf: PDFDocument,
  png: Buffer,
  field: EmployeeDocumentField,
): Promise<void> {
  const page = pdf.getPages()[field.page - 1];
  if (!page) return;
  const image = await pdf.embedPng(png);
  const pad = 2;
  const maxW = Math.max(8, field.rect.width - pad * 2);
  const maxH = Math.max(8, field.rect.height - pad * 2);
  const scale = Math.min(maxW / image.width, maxH / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  page.drawImage(image, {
    x: field.rect.x + pad,
    y: field.rect.y + Math.max(0, (field.rect.height - height) / 2),
    width,
    height,
  });
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxWidth) current = next;
    else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

async function appendCertificate(
  pdf: PDFDocument,
  certificate: AuditCertificateInput,
  employeeSignaturePng?: Buffer,
  managerSignaturePng?: Buffer,
): Promise<void> {
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const margin = 48;
  let y = 744;

  page.drawText('Electronic Signature & Audit Certificate', {
    x: margin,
    y,
    size: 16,
    font: bold,
    color: rgb(0.1, 0.1, 0.15),
  });
  y -= 22;
  page.drawText('Action Auto / Suprah employee document signing record', {
    x: margin,
    y,
    size: 10,
    font,
    color: rgb(0.25, 0.25, 0.3),
  });
  y -= 28;

  const rows: Array<[string, string]> = [
    ['Document', certificate.documentTitle],
    ['Assignment ID', certificate.assignmentId],
    ['Employee', `${certificate.employeeName} <${certificate.employeeEmail}>`],
    ['Employee phone', certificate.employeePhone || '—'],
    ['Employee signed at', certificate.employeeSignedAt ? certificate.employeeSignedAt.toISOString() : '—'],
    ['Employee IP', certificate.employeeIp || '—'],
    ['Employee user agent', certificate.employeeUserAgent || '—'],
    ['Consent accepted', certificate.consentAccepted ? 'Yes' : 'No'],
    ['Employee signature SHA-256', certificate.employeeSignatureSha256 || '—'],
    ['Countersign required', certificate.requiresCountersign ? 'Yes' : 'No'],
  ];
  if (certificate.managerName) {
    rows.push(['Manager / HR', certificate.managerName]);
    rows.push(['Manager signed at', certificate.managerSignedAt ? certificate.managerSignedAt.toISOString() : '—']);
    rows.push(['Manager IP', certificate.managerIp || '—']);
    if (certificate.managerNote) rows.push(['Manager note', certificate.managerNote]);
  }

  for (const [label, value] of rows) {
    page.drawText(label, { x: margin, y, size: 9, font: bold, color: rgb(0.2, 0.2, 0.25) });
    const lines = wrapText(value, font, 9, 340);
    lines.forEach((line, index) => {
      page.drawText(line, { x: 210, y: y - index * 12, size: 9, font, color: rgb(0.15, 0.15, 0.2) });
    });
    y -= Math.max(16, lines.length * 12 + 4);
  }

  y -= 10;
  page.drawText('Adopted employee signature', { x: margin, y, size: 10, font: bold });
  y -= 70;
  if (employeeSignaturePng) {
    const image = await pdf.embedPng(employeeSignaturePng);
    const scale = Math.min(220 / image.width, 56 / image.height);
    page.drawImage(image, { x: margin, y, width: image.width * scale, height: image.height * scale });
  }
  y -= 28;
  page.drawText(certificate.employeeName, { x: margin, y, size: 9, font });

  if (managerSignaturePng || certificate.managerName) {
    y -= 36;
    page.drawText('Manager / HR countersignature', { x: margin, y, size: 10, font: bold });
    y -= 70;
    if (managerSignaturePng) {
      const image = await pdf.embedPng(managerSignaturePng);
      const scale = Math.min(220 / image.width, 56 / image.height);
      page.drawImage(image, { x: margin, y, width: image.width * scale, height: image.height * scale });
    }
    y -= 28;
    page.drawText(certificate.managerName || '', { x: margin, y, size: 9, font });
  }

  page.drawText('This certificate is part of the signed record. Form fields were filled, signatures applied, and the PDF flattened.', {
    x: margin,
    y: 36,
    size: 8,
    font,
    color: rgb(0.35, 0.35, 0.4),
  });
}

export async function fillAndCertifyPdf(input: FillPdfInput): Promise<{ bytes: Buffer; sha256: string; pageCount: number }> {
  const pdf = await PDFDocument.load(input.templateBytes, { ignoreEncryption: true });
  const form = pdf.getForm();

  for (const field of input.fields) {
    const value = input.values[field.name];
    if (field.type === 'signature') continue;
    try {
      const pdfField = form.getField(field.pdfName);
      if (pdfField instanceof PDFTextField) {
        pdfField.setText(asString(value).slice(0, 500));
      } else if (pdfField instanceof PDFCheckBox) {
        if (truthy(value)) pdfField.check();
        else pdfField.uncheck();
      } else if (pdfField instanceof PDFRadioGroup) {
        const selected = asString(value);
        if (selected) pdfField.select(selected);
      } else if (pdfField instanceof PDFDropdown) {
        const selected = asString(value);
        if (selected) pdfField.select(selected);
      }
    } catch {
      // Leave unmatched widgets alone so a renamed field cannot block signing.
    }
  }

  try {
    form.flatten();
  } catch {
    // Some DocHub widgets cannot flatten cleanly; signatures are drawn after this.
  }

  if (input.employeeSignaturePng) {
    for (const field of input.fields.filter((item) => item.type === 'signature' && item.role === 'employee')) {
      await drawSignature(pdf, input.employeeSignaturePng, field);
    }
  }
  if (input.managerSignaturePng) {
    for (const field of input.fields.filter((item) => item.type === 'signature' && item.role === 'manager')) {
      await drawSignature(pdf, input.managerSignaturePng, field);
    }
  }

  await appendCertificate(pdf, input.certificate, input.employeeSignaturePng, input.managerSignaturePng);
  const bytes = Buffer.from(await pdf.save());
  return { bytes, sha256: sha256Hex(bytes), pageCount: pdf.getPageCount() };
}

export async function pdfHasCertificatePage(bytes: Buffer, originalPageCount: number): Promise<boolean> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  return pdf.getPageCount() === originalPageCount + 1;
}
