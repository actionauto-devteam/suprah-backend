import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from 'pdf-lib';
import type { ITestDriveAddendum, ITestDriveAgreement, TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';
import type { SignerFields } from './fields';
import { vehiclesOf } from './vehicles';

const DEFAULT_TIME_ZONE = 'America/Denver';

function vehicleLabel(vehicle: Partial<TestDriveVehicleSnapshot> | null | undefined): string {
  if (!vehicle) return '';
  const name = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].map((part) => String(part || '').trim()).filter(Boolean).join(' ');
  const stock = String(vehicle.stock || '').trim();
  return [name, stock ? `#${stock}` : ''].filter(Boolean).join(' ');
}

/** Helvetica is WinAnsi. Drop anything it cannot draw so a name or emoji cannot fail the PDF. */
export function pdfSafeText(value: unknown): string {
  const text = String(value ?? '');
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) || 0;
    if (code === 9 || code === 10 || code === 13) {
      out += ' ';
      continue;
    }
    if (code >= 32 && code <= 126) {
      out += char;
      continue;
    }
    if (code >= 160 && code <= 255) {
      out += char;
      continue;
    }
    out += '?';
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function formatAgreementDate(value: unknown): string {
  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return pdfSafeText(raw);
  return `${match[2]}/${match[3]}/${match[1]}`;
}

export function formatSignedAt(value: Date | string | null | undefined, timeZone = DEFAULT_TIME_ZONE): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  let zone = timeZone || DEFAULT_TIME_ZONE;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: zone }).format(date);
  } catch {
    zone = DEFAULT_TIME_ZONE;
  }
  return new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

function wrapParagraph(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = pdfSafeText(text).split(/\s+/).filter(Boolean);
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
    const safe = pdfSafeText(text) || ' ';
    this.ensure(size + gap);
    this.page.drawText(safe, {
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
      this.page.drawText(line || ' ', { x: this.margin, y: this.y, size, font: this.font, color: rgb(0.15, 0.15, 0.18) });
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
  timeZone?: string;
}): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const writer = new PdfWriter(pdf, font, bold);
  const timeZone = params.timeZone || DEFAULT_TIME_ZONE;

  writer.line('Test Drive Agreement', 18, true);
  writer.line(params.agreement.dealershipName, 13, true);
  writer.spacer(6);

  const vehicles = vehiclesOf(params.agreement);
  writer.line(vehicles.length > 1 ? 'Vehicles' : 'Vehicle', 12, true);
  vehicles.forEach((vehicle, index) => {
    const prefix = vehicles.length > 1 ? `${index + 1}. ` : '';
    writer.line(`${prefix}${vehicleLabel(vehicle) || 'Vehicle'}`);
    if (vehicle.vin) writer.line(`VIN: ${vehicle.vin}`);
    if (vehicle.stock) writer.line(`Stock #: ${vehicle.stock}`);
  });
  if (params.agreement.location?.name) {
    writer.spacer(4);
    writer.line('Test drive location', 12, true);
    writer.line(params.agreement.location.name);
    if (params.agreement.location.fullAddress) writer.line(params.agreement.location.fullAddress);
  }
  if (params.agreement.salesAgent?.name) {
    writer.line(`Sales agent: ${params.agreement.salesAgent.name}`);
  }
  writer.spacer(8);

  const signer = params.signer;
  const printedName = [signer.firstName, signer.middleName, signer.lastName].filter(Boolean).join(' ');
  writer.line('Driver', 12, true);
  writer.line(printedName);
  writer.line(`${signer.street}, ${signer.city}, ${signer.state} ${signer.postalCode}`);
  writer.line(`Date of birth: ${formatAgreementDate(signer.dateOfBirth)}`);
  writer.line(`License: ${signer.licenseNumber} (${signer.licenseState}), expires ${formatAgreementDate(signer.licenseExpiration)}`);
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
  if (printedName) writer.line(printedName, 11, true);

  writer.line(`Signed at: ${formatSignedAt(params.agreement.signedAt, timeZone)}`);
  if (params.agreement.signatureSha256) writer.line(`Signature SHA-256: ${params.agreement.signatureSha256}`, 8);
  if (params.agreement.signerIp) writer.line(`Signed from IP: ${params.agreement.signerIp}`, 9);
  writer.line('This signed record is stored as submitted and is not edited afterward.', 9);

  const addendums = (params.agreement.addendums || []).filter((item) => item.status === 'signed');
  for (const addendum of addendums) {
    writer.spacer(12);
    writer.line('Addendum', 14, true);
    writer.line('The driver confirmed that the same terms, information, and insurance carrier apply to this additional vehicle.');
    writer.line(vehicleLabel(addendum.vehicle) || 'Vehicle');
    if (addendum.vehicle?.vin) writer.line(`VIN: ${addendum.vehicle.vin}`);
    if (addendum.vehicle?.stock) writer.line(`Stock #: ${addendum.vehicle.stock}`);
    writer.line(`Insurance carrier: ${signer.insuranceCarrier}`);
    writer.line(`Addendum signed at: ${formatSignedAt(addendum.signedAt, timeZone)}`);
    if (addendum.signatureSha256) writer.line(`Addendum signature SHA-256: ${addendum.signatureSha256}`, 8);
  }

  return Buffer.from(await pdf.save());
}

export async function buildSignedAddendumPdf(params: {
  agreement: ITestDriveAgreement;
  addendum: ITestDriveAddendum;
  signer: SignerFields;
  signaturePng: Buffer;
  timeZone?: string;
}): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const writer = new PdfWriter(pdf, font, bold);
  const timeZone = params.timeZone || DEFAULT_TIME_ZONE;
  const signer = params.signer;
  const printedName = [signer.firstName, signer.middleName, signer.lastName].filter(Boolean).join(' ');

  writer.line('Test Drive Agreement Addendum', 18, true);
  writer.line(params.agreement.dealershipName, 13, true);
  writer.spacer(6);
  writer.line('Additional vehicle', 12, true);
  writer.line(vehicleLabel(params.addendum.vehicle) || 'Vehicle');
  if (params.addendum.vehicle?.vin) writer.line(`VIN: ${params.addendum.vehicle.vin}`);
  if (params.addendum.vehicle?.stock) writer.line(`Stock #: ${params.addendum.vehicle.stock}`);
  writer.spacer(8);
  writer.paragraph('The driver confirmed that the original test drive agreement terms apply to this additional vehicle, and that the same driver information, including insurance carrier, applies to it.');
  writer.line(`Original agreement signed at: ${formatSignedAt(params.agreement.signedAt, timeZone)}`);
  writer.line(`Insurance carrier: ${signer.insuranceCarrier}`);
  writer.spacer(8);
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
  if (printedName) writer.line(printedName, 11, true);
  writer.line(`Signed at: ${formatSignedAt(params.addendum.signedAt, timeZone)}`);
  if (params.addendum.signatureSha256) writer.line(`Signature SHA-256: ${params.addendum.signatureSha256}`, 8);
  return Buffer.from(await pdf.save());
}
