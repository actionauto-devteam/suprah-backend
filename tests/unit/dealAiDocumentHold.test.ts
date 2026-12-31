/**
 * Temporary Deal AI hold: credit applications and proof of income stay off
 * every provider. Driver licenses still go out. No database.
 */
const mockGetDealFileBuffer = jest.fn();

jest.mock('../../src/services/dealDesk/storage', () => ({
  getDealFileBuffer: (...args: unknown[]) => mockGetDealFileBuffer(...args),
}));

import {
  DEAL_AI_HELD_DOCUMENT_KINDS,
  dealAiHoldNote,
  extractFromDocuments,
  heldDealAiDocumentKinds,
  scrubSsnLikeText,
} from '../../src/services/dealDesk/ai';

describe('Deal AI document hold', () => {
  const originalFetch = global.fetch;
  const originalProvider = process.env.DEAL_AI_PROVIDER;
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DEAL_AI_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'test-key';
    mockGetDealFileBuffer.mockResolvedValue(Buffer.from('file-bytes'));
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

  it('keeps the hold list in one exported place', () => {
    expect([...DEAL_AI_HELD_DOCUMENT_KINDS]).toEqual(['credit_app', 'proof_income']);
    expect(heldDealAiDocumentKinds([
      { kind: 'credit_app' },
      { kind: 'drivers_license' },
      { kind: 'proof_income' },
    ])).toEqual(['credit_app', 'proof_income']);
  });

  it('does not load or send credit applications or proof of income', async () => {
    const result = await extractFromDocuments([
      { kind: 'credit_app', key: 'credit-key', mime: 'image/jpeg', name: 'credit-123-45-6789.jpg', size: 20 },
      { kind: 'proof_income', key: 'income-key', mime: 'image/jpeg', name: 'paystub.jpg', size: 20 },
      { kind: 'drivers_license', key: 'dl-key', mime: 'image/jpeg', name: 'license-123-45-6789.jpg', size: 20 },
    ]);

    expect(mockGetDealFileBuffer).toHaveBeenCalledTimes(1);
    expect(mockGetDealFileBuffer).toHaveBeenCalledWith('dl-key');
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    const prompt = JSON.stringify(body);
    expect(prompt).toContain('drivers license');
    expect(prompt).not.toContain('credit-key');
    expect(prompt).not.toContain('income-key');
    expect(prompt).not.toContain('credit_app');
    expect(prompt).not.toContain('proof_income');
    expect(prompt).not.toContain('123-45-6789');
    expect(result?.documentsRead).toBe(1);
    expect(result?.skippedHeldDocuments).toEqual(['credit_app', 'proof_income']);
    expect(JSON.stringify(result?.data)).not.toContain('123-45-6789');
  });

  it('still analyzes when the only uploads are held documents', async () => {
    const result = await extractFromDocuments([
      { kind: 'credit_app', key: 'credit-key', mime: 'application/pdf', name: 'credit.pdf', size: 20 },
    ]);
    expect(mockGetDealFileBuffer).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ documentsRead: 0, skippedHeldDocuments: ['credit_app'] });
  });

  it('scrubs SSN-like text and names the skipped documents', () => {
    expect(scrubSsnLikeText('Customer SSN 123-45-6789')).toBe('Customer SSN [redacted]');
    expect(dealAiHoldNote(['credit_app', 'proof_income'])).toBe(
      'Credit application and Proof of income were not sent to AI. Enter those details by hand.',
    );
  });
});
