import {
  currentTestDriveDisclosure,
  renderTestDriveDisclosure,
  TEST_DRIVE_DISCLOSURE_MAX_CHARS,
  TEST_DRIVE_DISCLOSURE_PLACEHOLDER,
  TEST_DRIVE_DISCLOSURE_TEMPLATE,
  TEST_DRIVE_DISCLOSURE_VERSION,
} from '../../src/services/testDriveAgreement/disclosure';
import { buildSignedAgreementPdf, disclosureParagraphs, formatAgreementDate, formatSignedAt, pdfSafeText } from '../../src/services/testDriveAgreement/pdf';
import { PDFDocument } from 'pdf-lib';
import fs from 'fs';
import path from 'path';
import { readSignerSubmission } from '../../src/services/testDriveAgreement/fields';
import { decodeSignatureDataUrl, SIGNATURE_DATA_URL_MAX_CHARS } from '../../src/services/testDriveAgreement/signature';
import { snapshotFromFields, vehicleLabel } from '../../src/services/testDriveAgreement/vehicle';
import { redactForLog } from '../../src/utils/logRedaction';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

const validBody = () => ({
  firstName: 'Jordan',
  lastName: 'Lee',
  street: '100 Main St',
  city: 'Lehi',
  state: 'UT',
  postalCode: '84043',
  dateOfBirth: '1990-04-12',
  licenseNumber: 'D1234567',
  licenseState: 'UT',
  licenseExpiration: '2029-04-12',
  insuranceCarrier: 'Example Mutual',
  disclosureAcknowledged: true,
  disclosureVersion: TEST_DRIVE_DISCLOSURE_VERSION,
  signatureDataUrl: PNG_DATA_URL,
  entryMethod: 'manual',
});

describe('test drive agreement field rules', () => {
  it('keeps the disclosure wording and version in one place', () => {
    const disclosure = currentTestDriveDisclosure('Wasatch Motors');
    expect(disclosure.version).toBe(TEST_DRIVE_DISCLOSURE_VERSION);
    expect(TEST_DRIVE_DISCLOSURE_TEMPLATE).toContain(TEST_DRIVE_DISCLOSURE_PLACEHOLDER);
    expect(disclosure.text).toBe(renderTestDriveDisclosure('Wasatch Motors'));
    expect(disclosure.text).toContain('In consideration of Wasatch Motors,');
    expect(disclosure.text).toContain('each vehicle identified above');
    expect(disclosure.text).not.toContain(TEST_DRIVE_DISCLOSURE_PLACEHOLDER);
    expect(disclosure.text).toContain('1. Driver Qualifications.');
    expect(disclosure.text).toContain('11. Electronic Signature.');
    expect(disclosure.text.split('\n').length).toBeGreaterThan(20);
    expect(disclosure.text.length).toBeLessThanOrEqual(TEST_DRIVE_DISCLOSURE_MAX_CHARS);
    expect(disclosure.text).not.toMatch(/Action Auto/i);
    expect(disclosureParagraphs(disclosure.text)[0]).toBe('TEST DRIVE AGREEMENT, RELEASE OF LIABILITY, AND INDEMNIFICATION');
    expect(disclosureParagraphs(disclosure.text)).toContain('');
    const uploaded = fs.readFileSync(path.join(__dirname, '../../src/services/testDriveAgreement/disclosure.ts'), 'utf8');
    expect(uploaded).toContain('TEST DRIVE AGREEMENT, RELEASE OF LIABILITY, AND INDEMNIFICATION');
  });

  it('prints the full agreement across pages without dropping numbered sections', async () => {
    const text = renderTestDriveDisclosure('Wasatch Motors');
    const pdf = await buildSignedAgreementPdf({
      agreement: {
        dealershipName: 'Wasatch Motors',
        disclosureText: text,
        disclosureVersion: TEST_DRIVE_DISCLOSURE_VERSION,
        signedAt: new Date('2026-12-30T18:15:00.000Z'),
        signatureSha256: 'abc',
        vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: 'Sport', vin: '1HGCM82633A004352', stock: 'W2101' },
      } as any,
      signer: {
        firstName: 'Jordan',
        middleName: '',
        lastName: 'Lee',
        street: '100 Main St',
        city: 'Lehi',
        state: 'UT',
        postalCode: '84043',
        dateOfBirth: '1990-04-12',
        licenseNumber: 'D0000000',
        licenseState: 'UT',
        licenseExpiration: '2029-04-12',
        insuranceCarrier: 'Example Mutual',
      },
      signaturePng: PNG_1X1,
    });
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });

  it('formats PDF dates and survives unusual name and carrier characters', async () => {
    expect(formatAgreementDate('1990-04-12')).toBe('04/12/1990');
    expect(formatSignedAt(new Date('2026-12-30T18:15:00.000Z'), 'America/Denver')).toMatch(/12\/30\/2026/);
    expect(formatSignedAt(new Date('2026-12-30T18:15:00.000Z'), 'America/Denver')).toMatch(/MST|MDT/);
    expect(pdfSafeText('José 李 🚗')).toContain('Jos');
    const pdf = await buildSignedAgreementPdf({
      agreement: {
        dealershipName: 'Wasatch Motors',
        disclosureText: 'Short agreement.',
        disclosureVersion: '2026.12.1',
        signedAt: new Date('2026-12-30T18:15:00.000Z'),
        vehicle: { year: '2021', make: 'Honda', model: 'Accord', trim: '', vin: '', stock: '' },
      } as any,
      signer: {
        firstName: 'José',
        middleName: '',
        lastName: '李',
        street: '100 Main St',
        city: 'Lehi',
        state: 'UT',
        postalCode: '84043',
        dateOfBirth: '1990-04-12',
        licenseNumber: 'D0000000',
        licenseState: 'UT',
        licenseExpiration: '2029-04-12',
        insuranceCarrier: 'Safe🚗Mutual',
      },
      signaturePng: PNG_1X1,
      timeZone: 'America/Denver',
    });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('accepts a complete manual or scanned submission', () => {
    const parsed = readSignerSubmission(validBody(), new Date('2026-12-30T12:00:00.000Z'));
    expect(parsed.signer.insuranceCarrier).toBe('Example Mutual');
    expect(parsed.entryMethod).toBe('manual');
    expect(parsed.signaturePng.length).toBeGreaterThan(32);
  });

  it('requires insurance, disclosure acknowledgement, and an adult driver', () => {
    expect(() => readSignerSubmission({ ...validBody(), insuranceCarrier: '' })).toThrow(/Insurance carrier/);
    expect(() => readSignerSubmission({ ...validBody(), disclosureAcknowledged: false })).toThrow(/acknowledge/);
    expect(() => readSignerSubmission({ ...validBody(), disclosureVersion: '' })).toThrow(/Disclosure version/);
    expect(() => readSignerSubmission({ ...validBody(), dateOfBirth: '2015-01-01' }, new Date('2026-12-30T12:00:00.000Z'))).toThrow(/18/);
    expect(() => readSignerSubmission({ ...validBody(), licenseExpiration: '2020-01-01' }, new Date('2026-12-30T12:00:00.000Z'))).toThrow(/expired/);
  });

  it('rejects oversized or non-PNG signatures', () => {
    expect(() => decodeSignatureDataUrl('data:image/jpeg;base64,aaaa')).toThrow(/PNG/);
    expect(() => decodeSignatureDataUrl(`data:image/png;base64,${'A'.repeat(SIGNATURE_DATA_URL_MAX_CHARS)}`)).toThrow(/too large/);
  });

  it('builds a vehicle label from the snapshot fields', () => {
    expect(vehicleLabel(snapshotFromFields({ year: '2022', make: 'Honda', model: 'Civic', trim: 'Sport', stock: 'A100' }))).toBe(
      '2022 Honda Civic Sport #A100',
    );
  });

  it('redacts license and signature fields from error logs', () => {
    const redacted = redactForLog({
      licenseNumber: 'D1234567',
      dateOfBirth: '1990-04-12',
      signatureDataUrl: PNG_DATA_URL,
    }) as Record<string, unknown>;
    expect(redacted.licenseNumber).toBe('[REDACTED]');
    expect(redacted.dateOfBirth).toBe('[REDACTED]');
    expect(redacted.signatureDataUrl).toBe('[REDACTED]');
  });
});
