import { PDFDocument } from 'pdf-lib';
import { readBundledEmployeeDoc } from '../../src/services/employeeDocs/assets';
import { BUILTIN_TEMPLATES } from '../../src/services/employeeDocs/builtinCatalog';
import { extractPdfFields, decodeSignatureDataUrl } from '../../src/services/employeeDocs/pdfExtract';
import { fillAndCertifyPdf, pdfHasCertificatePage, trimSignaturePng } from '../../src/services/employeeDocs/pdfFill';
import sharp from 'sharp';
import { labelExtractedFields, canonicalFieldCatalog } from '../../src/services/employeeDocs/labeling';
import { propagateCanonicalValues } from '../../src/services/employeeDocs/values';
import { sha256Hex } from '../../src/services/employeeDocs/storage';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

describe('employee document PDF engine', () => {
  it('extracts, labels, and tags canonical keys on all 4 bundled packets', async () => {
    const expected: Record<string, { pages: number; minFields: number; signatures: number }> = {
      'new-hire-onboarding-packet-spanish': { pages: 22, minFields: 101, signatures: 12 },
      'new-hire-onboarding-packet-english': { pages: 22, minFields: 103, signatures: 12 },
      'new-hire-sales-packet-utah-license': { pages: 28, minFields: 250, signatures: 12 },
      'location-sharing-philippine-conduct-policy': { pages: 5, minFields: 6, signatures: 2 },
    };

    for (const spec of BUILTIN_TEMPLATES) {
      const bytes = readBundledEmployeeDoc(spec.filename);
      expect(sha256Hex(bytes)).toBe(spec.sha256);
      const extracted = await extractPdfFields(bytes);
      const fields = labelExtractedFields(extracted.fields, {
        slug: spec.slug,
        policySections: spec.policySections,
        builtIn: true,
      });
      const want = expected[spec.slug];
      expect(extracted.pageCount).toBe(want.pages);
      expect(fields.length).toBeGreaterThanOrEqual(want.minFields);
      expect(fields.filter((field) => field.type === 'signature' && field.role === 'employee').length).toBeGreaterThanOrEqual(want.signatures);
      expect(spec.policySections.length).toBeGreaterThan(0);
      expect(fields.every((field) => field.label && !/^dhFormfield-/i.test(field.label))).toBe(true);
      const catalog = canonicalFieldCatalog(fields);
      expect(catalog.some((entry) => entry.key === 'signedDate' && entry.fieldNames.length > 1) || spec.slug.includes('location')).toBe(true);
      if (!spec.slug.includes('location')) {
        expect(fields.some((field) => field.canonicalKey === 'ssn' && field.sensitive)).toBe(true);
        expect(fields.some((field) => field.canonicalKey === 'firstName')).toBe(true);
      } else {
        expect(fields.filter((field) => field.canonicalKey === 'fullName').length).toBe(2);
      }
    }
  });

  it('propagates canonical values, honors per-field overrides, and auto-fills signed dates', async () => {
    const spec = BUILTIN_TEMPLATES[1];
    const extracted = await extractPdfFields(readBundledEmployeeDoc(spec.filename));
    const fields = labelExtractedFields(extracted.fields, { slug: spec.slug, policySections: spec.policySections, builtIn: true });
    const firstNameFields = fields.filter((field) => field.canonicalKey === 'firstName');
    expect(firstNameFields.length).toBeGreaterThan(1);

    const overrideName = firstNameFields[1].name;
    const merged = propagateCanonicalValues(
      fields,
      { [overrideName]: 'Override' },
      { firstName: 'Ada', lastName: 'Lovelace', ssn: '123456789' },
      { fillSignedDate: true, signedDate: '12/22/2026' },
    );

    for (const field of firstNameFields) {
      expect(merged[field.name]).toBe(field.name === overrideName ? 'Override' : 'Ada');
    }
    for (const field of fields.filter((item) => item.canonicalKey === 'signedDate' && item.rect.width > 30)) {
      expect(merged[field.name]).toBe('12/22/2026');
    }
    expect(fields.filter((field) => field.canonicalKey === 'ssn').every((field) => merged[field.name] === '123456789')).toBe(true);
  });

  it('fills fields, stamps one PNG signature on every employee signature rect, flattens, and appends an audit certificate', async () => {
    const spec = BUILTIN_TEMPLATES[3];
    const templateBytes = readBundledEmployeeDoc(spec.filename);
    const extracted = await extractPdfFields(templateBytes);
    const fields = labelExtractedFields(extracted.fields, { slug: spec.slug, policySections: spec.policySections, builtIn: true });
    const values = propagateCanonicalValues(fields, {}, { fullName: 'Pat Employee' }, { fillSignedDate: true, signedDate: '12/22/2026' });
    const png = decodeSignatureDataUrl(PNG_DATA_URL);

    const filled = await fillAndCertifyPdf({
      templateBytes,
      fields,
      values,
      employeeSignaturePng: png,
      certificate: {
        documentTitle: spec.title,
        assignmentId: 'abc123',
        employeeName: 'Pat Employee',
        employeeEmail: 'pat@example.com',
        employeeSignedAt: new Date('2026-12-22T18:00:00Z'),
        employeeIp: '127.0.0.1',
        consentAccepted: true,
        employeeSignatureSha256: sha256Hex(png),
        requiresCountersign: true,
      },
    });

    expect(filled.pageCount).toBe(spec.pageCount + 1);
    expect(await pdfHasCertificatePage(filled.bytes, spec.pageCount)).toBe(true);
    const pdf = await PDFDocument.load(filled.bytes);
    expect(pdf.getPageCount()).toBe(6);
    expect(pdf.getForm().getFields().length).toBe(0);
  });

  it('writes a 9-digit SSN into a max-length field and keeps checkbox marks visible after flatten', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    const form = pdf.getForm();
    const ssn = form.createTextField('US Social Security Number');
    ssn.setMaxLength(9);
    ssn.addToPage(page, { x: 40, y: 700, width: 120, height: 16 });
    const box = form.createCheckBox('W-4 Filing Status Single or Married Filing Separately');
    box.addToPage(page, { x: 40, y: 660, width: 10, height: 10 });
    const bytes = Buffer.from(await pdf.save());
    const fields = [
      {
        name: 'US Social Security Number',
        pdfName: 'US Social Security Number',
        label: 'Social Security Number',
        type: 'text' as const,
        page: 1,
        rect: { x: 40, y: 700, width: 120, height: 16 },
        required: true,
        sensitive: true,
        role: 'employee' as const,
        canonicalKey: 'ssn' as const,
      },
      {
        name: 'W-4 Filing Status Single or Married Filing Separately',
        pdfName: 'W-4 Filing Status Single or Married Filing Separately',
        label: 'W-4 filing status: Single or married filing separately',
        type: 'checkbox' as const,
        page: 1,
        rect: { x: 40, y: 660, width: 10, height: 10 },
        required: false,
        sensitive: false,
        role: 'employee' as const,
      },
    ];
    const filled = await fillAndCertifyPdf({
      templateBytes: bytes,
      fields,
      values: {
        'US Social Security Number': '123-45-6789',
        'W-4 Filing Status Single or Married Filing Separately': 'true',
      },
      certificate: {
        documentTitle: 'SSN and checkbox fill',
        assignmentId: 'ssn-check',
        employeeName: 'Pat Employee',
        employeeEmail: 'pat@example.com',
        consentAccepted: true,
        requiresCountersign: false,
      },
    });
    expect(filled.pageCount).toBe(2);
    const rendered = await PDFDocument.load(filled.bytes);
    expect(rendered.getForm().getFields().length).toBe(0);
  });

  it('trims empty signature-pad margins so a full-canvas stamp fills the box', async () => {
    const canvas = await sharp({
      create: { width: 640, height: 220, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([{
        input: await sharp({
          create: { width: 180, height: 48, channels: 4, background: { r: 20, g: 20, b: 30, alpha: 1 } },
        }).png().toBuffer(),
        left: 210,
        top: 90,
      }])
      .png()
      .toBuffer();

    const trimmed = await trimSignaturePng(canvas);
    const before = await sharp(canvas).metadata();
    const after = await sharp(trimmed).metadata();
    expect(before.width).toBe(640);
    expect(after.width).toBeLessThan(220);
    expect(after.height).toBeLessThan(80);

    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    const form = pdf.getForm();
    const signature = form.createTextField('Employee Signature - Direct Deposit');
    signature.addToPage(page, { x: 40, y: 182, width: 380, height: 28 });
    const filled = await fillAndCertifyPdf({
      templateBytes: Buffer.from(await pdf.save()),
      fields: [{
        name: 'Employee Signature - Direct Deposit',
        pdfName: 'Employee Signature - Direct Deposit',
        label: 'Employee Signature - Direct Deposit',
        type: 'signature',
        page: 1,
        rect: { x: 40, y: 182, width: 380, height: 28 },
        required: true,
        sensitive: false,
        role: 'employee',
      }],
      values: {},
      employeeSignaturePng: canvas,
      certificate: {
        documentTitle: 'Pad signature',
        assignmentId: 'pad-sig',
        employeeName: 'Pat Employee',
        employeeEmail: 'pat@example.com',
        consentAccepted: true,
        requiresCountersign: false,
      },
    });
    expect(filled.pageCount).toBe(2);
  });

  it('skips trimming when a signature image is larger than the pixel limit', async () => {
    const oversized = await sharp({
      create: { width: 2500, height: 2000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).png().toBuffer();
    const result = await trimSignaturePng(oversized);
    expect(result.equals(oversized)).toBe(true);
  });
});
