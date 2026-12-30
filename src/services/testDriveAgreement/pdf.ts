import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from 'pdf-lib';
import type { ITestDriveAgreement, TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';
import type { SignerFields } from './fields';

function vehicleLabel(vehicle: Partial<TestDriveVehicleSnapshot> | null | undefined): string {
  if (!vehicle) return '';
  const name = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
  const stock = String(vehicle.stock || '').trim();
  return [name, stock ? `#${stock}` : ''].filter(Boolean).join(' ');
}

function wrapParagraph(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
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

/** Keep blank lines and numbered sections instead of collapsing the agreement into one paragraph. */
export function disclosureParagraphs(text: string): string[] {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

class PdfWriter {
  pdf: PDFDocument;
  page: PDFPage;
  font: PDFFont;
  bold: PDFFont;
  y: number;
  readonly margin = 48;
  readonly width = 612 - 96;
  readonly bottom = 48;

  constructor(pdf: PDFDocument, font: PDFFont, bold: PDFFont) {
    this.pdf = pdf;
    this.font = font;
    this.bold = bold;
    this.page = pdf.addPage([612, 792]);
    this.y = 744;
  }

  ensure(needed: number) {
    if (this.y - needed >= this.bottom) return;
    this.page = this.pdf.addPage([612, 792]);
    this.y = 744;
  }

  line(text: string, size = 11, useBold = false, gap = 6) {
    this.ensure(size + gap);
    this.page.drawText(text, {
      x: this.margin,
      y: this.y,
      size,
      font: useBold ? this.bold : this.font,
      color: rgb(0.1, 0.1, 0.12),
    });
    this.y -= size + gap;
  }

  paragraph(text: string, size = 10, gapAfter = 8) {
    if (!text) {
      this.y -= 8;
      return;
    }
    const lines = wrapParagraph(text, this.font, size, this.width);
    for (const line of lines) {
      this.ensure(size + 4);
      this.page.drawText(line, { x: this.margin, y: this.y, size, font: this.font, color: rgb(0.15, 0.15, 0.18) });
      this.y -= size + 4;
    }
    this.y -= gapAfter;
  }

  spacer(amount = 8) {
    this.y -= amount;
  }
}

export async function buildSignedAgreementPdf(params: {
  agreement: ITestDriveAgreement;
  signer: SignerFields;
  signaturePng: Buffer;
}): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const writer = new PdfWriter(pdf, font, bold);

  writer.line('Test Drive Agreement', 18, true);
  writer.line(params.agreement.dealershipName, 13, true);
  writer.spacer(6);

  const vehicle = params.agreement.vehicle as TestDriveVehicleSnapshot;
  writer.line('Vehicle', 12, true);
  writer.line(vehicleLabel(vehicle) || 'Vehicle');
  if (vehicle.vin) writer.line(`VIN: ${vehicle.vin}`);
  if (vehicle.stock) writer.line(`Stock #: ${vehicle.stock}`);
  writer.spacer(8);

  const signer = params.signer;
  writer.line('Driver', 12, true);
  writer.line([signer.firstName, signer.middleName, signer.lastName].filter(Boolean).join(' '));
  writer.line(`${signer.street}, ${signer.city}, ${signer.state} ${signer.postalCode}`);
  writer.line(`Date of birth: ${signer.dateOfBirth}`);
  writer.line(`License: ${signer.licenseNumber} (${signer.licenseState}), expires ${signer.licenseExpiration}`);
  writer.line(`Insurance carrier: ${signer.insuranceCarrier}`);
  writer.spacer(8);

  writer.line('Agreement', 12, true);
  for (const paragraph of disclosureParagraphs(params.agreement.disclosureText)) {
    writer.paragraph(paragraph);
  }
  writer.line(`Disclosure version: ${params.agreement.disclosureVersion}`, 9);
  writer.spacer(10);

  writer.line('Signature', 12, true);
  try {
    const image = await pdf.embedPng(params.signaturePng);
    const maxW = 240;
    const maxH = 80;
    const scale = Math.min(maxW / image.width, maxH / image.height, 1);
    const drawW = Math.max(80, image.width * scale);
    const drawH = Math.max(28, image.height * scale);
    writer.ensure(drawH + 12);
    writer.page.drawImage(image, { x: writer.margin, y: writer.y - drawH, width: drawW, height: drawH });
    writer.y -= drawH + 12;
  } catch {
    writer.line('Signature image could not be rendered.');
  }

  const signedAt = params.agreement.signedAt ? params.agreement.signedAt.toISOString() : '';
  writer.line(`Signed at: ${signedAt}`);
  if (params.agreement.signatureSha256) writer.line(`Signature SHA-256: ${params.agreement.signatureSha256}`, 8);
  if (params.agreement.signerIp) writer.line(`Signed from IP: ${params.agreement.signerIp}`, 9);
  writer.line('This signed record is stored as submitted and is not edited afterward.', 9);

  return Buffer.from(await pdf.save());
}
