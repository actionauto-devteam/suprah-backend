/**
 * Server-side SSN removal for Deal Builder. Synthetic documents only.
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { parseCreditDocumentText } from '../../src/services/dealDesk/creditDocParse';
import { allowlistDealFields } from '../../src/services/dealDesk/fieldAllowlist';
import { prepareSafeCreditDocument } from '../../src/services/dealDesk/safeCreditDocs';
import { shutdownDocParseWorker } from '../../src/services/dealDesk/docParseHost';
import {
  findSsnMatches,
  redactSsnsFromUnknownText,
  residualSsnRisk,
  scrubStructuredSsn,
  scrubSummaryText,
} from '../../src/services/dealDesk/ssnRedact';

const mockGetDealFileBuffer = jest.fn();
jest.mock('../../src/services/dealDesk/storage', () => ({
  getDealFileBuffer: (...args: unknown[]) => mockGetDealFileBuffer(...args),
}));

import { extractFromDocuments, mergeExtraction, scrubSsnLikeText } from '../../src/services/dealDesk/ai';

const APPLICANT_SSN = '123-45-6789';
const CO_SSN = '987-65-4321';
const ITIN = '912-70-1234';

async function creditPdf(lines: string[], form?: Record<string, string>): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let y = 750;
  for (const line of lines) {
    page.drawText(line, { x: 40, y, size: 11, font });
    y -= 16;
  }
  if (form) {
    const pdfForm = doc.getForm();
    let fy = y - 10;
    for (const [name, value] of Object.entries(form)) {
      const field = pdfForm.createTextField(name);
      field.setText(value);
      field.addToPage(page, { x: 40, y: fy, width: 220, height: 16 });
      fy -= 22;
    }
  }
  return Buffer.from(await doc.save());
}

async function fragmentedSsnPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Credit Application for auto financing', { x: 40, y: 740, size: 14, font });
  page.drawText('Employer: Acme Motors', { x: 40, y: 710, size: 12, font });
  page.drawText('Job Title: Technician', { x: 40, y: 690, size: 12, font });
  page.drawText('Gross Monthly Income: 5400', { x: 40, y: 670, size: 12, font });
  page.drawText('SSN:', { x: 40, y: 640, size: 12, font });
  page.drawText('123', { x: 80, y: 640, size: 12, font });
  page.drawText('45', { x: 110, y: 640, size: 12, font });
  page.drawText('6789', { x: 140, y: 640, size: 12, font });
  return Buffer.from(await doc.save());
}

async function imageOnlyPdf(png: Buffer): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const image = await doc.embedPng(png);
  page.drawImage(image, { x: 36, y: 420, width: 540, height: 300 });
  return Buffer.from(await doc.save());
}

async function creditPng(): Promise<Buffer> {
  const svg = `<svg width="900" height="420" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="white"/>
    <text x="24" y="48" font-size="28" font-family="DejaVu Sans">Credit Application</text>
    <text x="24" y="96" font-size="22" font-family="DejaVu Sans">First Name: Ana</text>
    <text x="24" y="136" font-size="22" font-family="DejaVu Sans">Employer: Acme Motors</text>
    <text x="24" y="176" font-size="22" font-family="DejaVu Sans">Job Title: Technician</text>
    <text x="24" y="216" font-size="22" font-family="DejaVu Sans">Gross Monthly Income: 5400</text>
    <text x="24" y="256" font-size="22" font-family="DejaVu Sans">Housing Status: Rent</text>
    <text x="24" y="296" font-size="22" font-family="DejaVu Sans">SSN: 123-45-6789</text>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

afterAll(async () => {
  await shutdownDocParseWorker();
});

describe('SSN redaction', () => {
  it('strips common SSN and ITIN formats, including spaced and unlabeled digits', () => {
    const samples = [
      `Applicant SSN ${APPLICANT_SSN}`,
      'SSN 123 45 6789',
      'Social Security Number: 123456789',
      'ITIN 912-70-1234',
      '1 2 3 4 5 6 7 8 9',
      'Co-Applicant SSN 987-65-4321',
      'XXX-XX-6789',
    ];
    for (const sample of samples) {
      const redacted = redactSsnsFromUnknownText(sample);
      expect(redacted).not.toMatch(/123[- ]?45[- ]?6789|123456789|987654321|912701234|6789/);
      expect(residualSsnRisk(redacted)).toBe(false);
    }
  });

  it('keeps ZIP+4, phones, VINs, income, and employer in unknown text', () => {
    const text = [
      'Employer: Acme Motors',
      'Gross Monthly Income: 5400',
      'Phone: 801-555-0199',
      'ZIP 84101-1234',
      'VIN 1HGCM82633A004352',
      'Time at job: 26 months',
    ].join('\n');
    const redacted = redactSsnsFromUnknownText(`${text}\nSSN ${APPLICANT_SSN}`);
    expect(redacted).toContain('Acme Motors');
    expect(redacted).toContain('5400');
    expect(redacted).toContain('801-555-0199');
    expect(redacted).toContain('84101-1234');
    expect(redacted).toContain('1HGCM82633A004352');
    expect(redacted).toContain('26 months');
    expect(redacted).not.toContain('123-45-6789');
  });

  it('does not wipe ZIP+4 or stock numbers in structured facts', () => {
    const scrubbed = scrubStructuredSsn({
      zip: '841011234',
      stockNumber: '123456789',
      dealNumber: 375,
      vin: '1HGCM82633A004352',
      notes: ['Customer mentioned 123456789 on a sticky note'],
    });
    expect(scrubbed.zip).toBe('841011234');
    expect(scrubbed.stockNumber).toBe('123456789');
    expect(scrubbed.vin).toBe('1HGCM82633A004352');
    expect(scrubbed.notes[0]).not.toContain('123456789');
    expect(scrubSummaryText('Stock 123456789 is ready. SSN 123-45-6789.')).toContain('Stock 123456789');
    expect(scrubSummaryText('Stock 123456789 is ready. SSN 123-45-6789.')).not.toContain('123-45-6789');
  });

  it('finds applicant and co-applicant numbers before redaction', () => {
    const matches = findSsnMatches(`Applicant SSN ${APPLICANT_SSN}\nCo-Applicant SSN ${CO_SSN}\nITIN ${ITIN}`);
    expect(matches.map((row) => row.digits)).toEqual(expect.arrayContaining(['123456789', '987654321', '912701234']));
  });
});

describe('local credit document parsing', () => {
  it('keeps deal-building fields and isolates SSN and DOB', () => {
    const parsed = parseCreditDocumentText(
      [
        'First Name: Ana',
        'Last Name: Reyes',
        'Phone: 801-555-0199',
        'Email: ana@example.com',
        'Street Address: 10 S Main',
        'City: Lehi',
        'State: UT',
        'ZIP: 84043-1234',
        'Employer: Acme Motors',
        'Job Title: Technician',
        'Time at job: 2 years 2 months',
        'Gross Monthly Income: 5400',
        'Housing Status: Rent',
        'Monthly Rent: 1400',
        'Time at residence: 3 years',
        'Credit Score: 712',
        'Monthly Debt: 350',
        'Date of Birth: 04/02/1990',
        `SSN: ${APPLICANT_SSN}`,
        'Co-Applicant First Name: Rio',
        'Co-Applicant Employer: Night Shift LLC',
        'Co-Applicant Gross Monthly Income: 2100',
        `Co-Applicant SSN: ${CO_SSN}`,
      ].join('\n'),
      'credit_app',
    );
    expect(parsed.data.customer.firstName).toBe('Ana');
    expect(parsed.data.customer.address.zip).toBe('84043-1234');
    expect(parsed.data.creditApp.employer).toBe('Acme Motors');
    expect(parsed.data.creditApp.grossMonthlyIncome).toBe(5400);
    expect(parsed.data.creditApp.housingStatus).toBe('rent');
    expect(parsed.data.creditApp.creditScore).toBeUndefined();
    expect(parsed.data.creditApp.monthlyDebt).toBeUndefined();
    expect(parsed.data.coBuyer.employer).toBe('Night Shift LLC');
    expect(JSON.stringify(parsed.data)).not.toContain('123456789');
    expect(JSON.stringify(parsed.data)).not.toContain('987654321');
    expect(JSON.stringify(parsed.data)).not.toContain('712');
  });

  it('drops garbled or numeric values from the allowlist', () => {
    const cleaned = allowlistDealFields({
      creditApp: {
        employer: 'Acme 123456789',
        jobTitle: 'T3chn1c1an 99999',
        grossMonthlyIncome: 5400,
        housingStatus: 'rent',
        creditScore: 712,
        monthlyDebt: 350,
      },
    });
    expect(cleaned.creditApp.employer).toBeUndefined();
    expect(cleaned.creditApp.grossMonthlyIncome).toBe(5400);
    expect(cleaned.creditApp.creditScore).toBeUndefined();
    expect(cleaned.creditApp.monthlyDebt).toBeUndefined();
  });
});

describe('PDF text extraction', () => {
  it('reads a labeled digital credit application and AcroForm fields', async () => {
    const bytes = await creditPdf(
      [
        'Credit Application',
        'First Name: Ana',
        'Last Name: Reyes',
        'Employer: Acme Motors',
        'Job Title: Technician',
        'Gross Monthly Income: 5400',
        'Housing Status: Rent',
        'Residence Months: 36',
      ],
      { ApplicantSSN: APPLICANT_SSN, CoApplicantSSN: CO_SSN },
    );
    const prepared = await prepareSafeCreditDocument({
      kind: 'credit_app',
      mime: 'application/pdf',
      size: bytes.length,
      buffer: bytes,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.text).toContain('Acme Motors');
    expect(prepared.value.text).not.toContain(APPLICANT_SSN);
    expect(prepared.value.text).not.toContain(CO_SSN);
  });

  it('fails closed on an empty PDF with no text layer', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const empty = Buffer.from(await doc.save());
    const prepared = await prepareSafeCreditDocument({
      kind: 'credit_app',
      mime: 'application/pdf',
      size: empty.length,
      buffer: empty,
    });
    expect(prepared.ok).toBe(false);
  });
});

describe('safe credit document preparation', () => {
  it('redacts fragmented SSN text runs and keeps income', async () => {
    const prepared = await prepareSafeCreditDocument({
      kind: 'credit_app',
      mime: 'application/pdf',
      size: 1000,
      buffer: await fragmentedSsnPdf(),
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.text).toContain('Acme Motors');
    expect(prepared.value.text).toContain('5400');
    expect(prepared.value.text).not.toMatch(/123|6789/);
    expect(prepared.value.data.creditApp.employer).toBe('Acme Motors');
  });

  it('reads a synthetic photo with on-server OCR and strips the SSN', async () => {
    const png = await creditPng();
    const prepared = await prepareSafeCreditDocument({
      kind: 'credit_app',
      mime: 'image/png',
      size: png.length,
      buffer: png,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.text.toLowerCase()).toContain('acme');
    expect(prepared.value.text).not.toContain('123-45-6789');
    expect(prepared.value.text).not.toContain('123456789');
  }, 20000);

  it('reads a mixed PDF with a text page and a scanned page', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const textPage = doc.addPage([612, 792]);
    textPage.drawText('Credit Application Employer: Acme Motors Job Title: Technician Gross Monthly Income: 5400 Housing Status: Rent SSN: 123-45-6789', { x: 36, y: 720, size: 11, font });
    const scanPage = doc.addPage([612, 792]);
    const png = await creditPng();
    const image = await doc.embedPng(png);
    scanPage.drawImage(image, { x: 36, y: 420, width: 540, height: 300 });
    const pdf = Buffer.from(await doc.save());
    const prepared = await prepareSafeCreditDocument({
      kind: 'credit_app',
      mime: 'application/pdf',
      size: pdf.length,
      buffer: pdf,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.text).toContain('Acme Motors');
    expect(prepared.value.text).not.toContain('123-45-6789');
  }, 20000);

  it('OCRs a scanned image-only PDF when the text layer is empty', async () => {
    const pdf = await imageOnlyPdf(await creditPng());
    const prepared = await prepareSafeCreditDocument({
      kind: 'proof_income',
      mime: 'application/pdf',
      size: pdf.length,
      buffer: pdf,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value.text).not.toContain('123-45-6789');
  }, 20000);
});

describe('Deal AI extraction path', () => {
  const originalFetch = global.fetch;
  const originalProvider = process.env.DEAL_AI_PROVIDER;
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DEAL_AI_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'test-key';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"customer":{"firstName":"Ana","address":{"zip":"84043-1234"}},"notes":["SSN 123-45-6789 on the form"]}' } }],
      }),
    }) as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.DEAL_AI_PROVIDER = originalProvider;
    process.env.OPENAI_API_KEY = originalKey;
  });

  it('sends redacted credit-app text, never the raw file or original filename', async () => {
    const pdf = await creditPdf([
      'Credit Application',
      'First Name: Ana',
      'Employer: Acme Motors',
      'Job Title: Technician',
      'Gross Monthly Income: 5400',
      'Housing Status: Rent',
      `SSN: ${APPLICANT_SSN}`,
      `Co-Applicant SSN: ${CO_SSN}`,
    ]);
    mockGetDealFileBuffer.mockResolvedValue(pdf);
    const result = await extractFromDocuments([
      { kind: 'credit_app', key: 'credit-key', mime: 'application/pdf', name: `credit-${APPLICANT_SSN}.pdf`, size: pdf.length },
      { kind: 'drivers_license', key: 'dl-key', mime: 'image/jpeg', name: `license-${APPLICANT_SSN}.jpg`, size: 20 },
    ]);
    mockGetDealFileBuffer.mockImplementation(async (key: string) => (key === 'dl-key' ? Buffer.from('jpeg-bytes') : pdf));
    const result2 = await extractFromDocuments([
      { kind: 'credit_app', key: 'credit-key', mime: 'application/pdf', name: `credit-${APPLICANT_SSN}.pdf`, size: pdf.length },
      { kind: 'drivers_license', key: 'dl-key', mime: 'image/jpeg', name: `license-${APPLICANT_SSN}.jpg`, size: 20 },
    ]);
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls.at(-1)[1].body);
    const prompt = JSON.stringify(body);
    expect(prompt).toContain('Acme Motors');
    expect(prompt).toContain('5400');
    expect(prompt).not.toContain(APPLICANT_SSN);
    expect(prompt).not.toContain('123456789');
    expect(prompt).not.toContain(CO_SSN);
    expect(prompt).not.toContain(`credit-${APPLICANT_SSN}.pdf`);
    expect(prompt).not.toContain('application/pdf');
    expect(prompt).not.toContain('drivers license');
    expect(prompt).not.toContain('jpeg-bytes');
    expect(prompt).not.toContain(APPLICANT_SSN);
    expect(result2?.documentsRead).toBeGreaterThan(0);
    expect(JSON.stringify(result2?.data)).not.toContain('123-45-6789');
    expect(result2?.data.customer?.address?.zip).toBe('84043-1234');
    expect(result2?.data.creditApp?.creditScore).toBeUndefined();
    expect((result2 as any)?.localSensitive).toBeUndefined();
    expect(result?.data || result2?.data).toBeTruthy();
  });

  it('skips a credit app when no reliable text can be extracted', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const empty = Buffer.from(await doc.save());
    mockGetDealFileBuffer.mockResolvedValue(empty);
    const result = await extractFromDocuments([
      { kind: 'credit_app', key: 'credit-key', mime: 'application/pdf', name: 'scan.pdf', size: empty.length },
    ]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(result?.documentsRead).toBe(0);
    expect(result?.skipNote).toMatch(/could not prepare a safe extract/i);
  });

  it('does not auto-fill credit score or monthly debt from extraction', () => {
    const merged = mergeExtraction(
      { customer: {}, creditApp: {}, coBuyer: {} },
      { creditApp: { creditScore: 712, monthlyDebt: 350, employer: 'Acme Motors' }, coBuyer: { firstName: 'Rio', grossMonthlyIncome: 2100 } },
    );
    expect(merged.set['creditApp.creditScore']).toBeUndefined();
    expect(merged.set['creditApp.monthlyDebt']).toBeUndefined();
    expect(merged.set['creditApp.employer']).toBe('Acme Motors');
    expect(merged.set['coBuyer.present']).toBe(true);
  });

  it('still scrubs SSN-like prompt text', () => {
    expect(scrubSsnLikeText('Customer SSN 123-45-6789')).not.toContain('123-45-6789');
  });
});
