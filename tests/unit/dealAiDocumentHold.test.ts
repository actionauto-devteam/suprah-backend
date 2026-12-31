/**
 * Deal AI no longer holds credit applications. Sensitive files are read on
 * the server and only redacted text is eligible to leave. This file keeps
 * the previous hold tests pointed at the replacement path.
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';

const mockGetDealFileBuffer = jest.fn();

jest.mock('../../src/services/dealDesk/storage', () => ({
  getDealFileBuffer: (...args: unknown[]) => mockGetDealFileBuffer(...args),
}));

import { extractFromDocuments, scrubSsnLikeText } from '../../src/services/dealDesk/ai';
import { SAFE_CREDIT_KINDS } from '../../src/services/dealDesk/safeCreditDocs';
import { shutdownDocParseWorker } from '../../src/services/dealDesk/docParseHost';

async function digitalCreditPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const lines = [
    'Credit Application',
    'First Name: Ana',
    'Employer: Acme Motors',
    'Job Title: Technician',
    'Gross Monthly Income: 5400',
    'SSN: 123-45-6789',
  ];
  lines.forEach((line, i) => page.drawText(line, { x: 40, y: 740 - i * 18, size: 12, font }));
  return Buffer.from(await doc.save());
}

describe('Deal AI sensitive document handling', () => {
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
        choices: [{ message: { content: '{"customer":{"firstName":"Ana"},"notes":["SSN 123-45-6789 on the form"]}' } }],
      }),
    }) as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.DEAL_AI_PROVIDER = originalProvider;
    process.env.OPENAI_API_KEY = originalKey;
  });

  afterAll(async () => {
    await shutdownDocParseWorker();
  });

  it('treats credit applications and proof of income as on-server kinds', () => {
    expect([...SAFE_CREDIT_KINDS]).toEqual(['credit_app', 'proof_income']);
  });

  it('reads a digital credit application locally and never sends the driver license image', async () => {
    const pdf = await digitalCreditPdf();
    mockGetDealFileBuffer.mockImplementation(async (key: string) => (key === 'dl-key' ? Buffer.from('jpeg-bytes') : pdf));
    const result = await extractFromDocuments([
      { kind: 'credit_app', key: 'credit-key', mime: 'application/pdf', name: 'credit-123-45-6789.pdf', size: pdf.length },
      { kind: 'proof_income', key: 'income-key', mime: 'application/pdf', name: 'paystub.pdf', size: pdf.length },
      { kind: 'drivers_license', key: 'dl-key', mime: 'image/jpeg', name: 'license-123-45-6789.jpg', size: 20 },
    ]);

    expect(mockGetDealFileBuffer).toHaveBeenCalledWith('credit-key');
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    const prompt = JSON.stringify(body);
    expect(prompt).not.toContain('drivers license');
    expect(prompt).not.toContain('jpeg-bytes');
    expect(prompt).toContain('Acme Motors');
    expect(prompt).not.toContain('123-45-6789');
    expect(prompt).not.toContain('credit-123-45-6789.pdf');
    expect(result?.documentsRead).toBeGreaterThan(0);
    expect(JSON.stringify(result?.data)).not.toContain('123-45-6789');
    expect(result?.skipNote).toMatch(/Driver's license/);
  });

  it('scrubs SSN-like text', () => {
    expect(scrubSsnLikeText('Customer SSN 123-45-6789')).not.toContain('123-45-6789');
  });
});
