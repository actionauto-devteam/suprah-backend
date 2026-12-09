import { describeSmsFailure } from '../../src/utils/smsFailure';
import { withoutSendErrorPrefix } from '../../src/utils/telnyxDeliveryErrors';

const CODE_TABLE: Array<{ reason: string; category: string; message: RegExp; codes: string[] }> = [
  { reason: 'landline', category: 'landline', message: /landline/, codes: ['40001'] },
  { reason: 'spam', category: 'blocked', message: /^The carrier blocked this text as spam/, codes: ['40002', '40015', '40017', '40322'] },
  { reason: 'line blocked as spam', category: 'blocked', message: /blocked this text line as spam.*tell your admin/, codes: ['40003'] },
  { reason: 'STOP', category: 'blocked', message: /replied STOP/, codes: ['40300'] },
  { reason: 'invalid number', category: 'invalid_number', message: /may be invalid/, codes: ['40012', '40310'] },
  { reason: 'number type', category: 'invalid_number', message: /can't get texts from this text line/, codes: ['40301', '40319'] },
  { reason: 'sending limit', category: 'carrier_rejected', message: /Too many texts/, codes: ['40011', '40014', '40016', '40018', '40318'] },
  {
    reason: 'line setup',
    category: 'unknown',
    message: /Tell your admin/,
    codes: [
      '20012', '40010', '40013', '40019', '40020', '40100', '40150', '40151', '40155', '40305', '40306', '40307', '40309',
      '40311', '40312', '40313', '40314', '40315', '40320', '40321', '40323', '40325', '40329', '40330', '40331', '40333',
    ],
  },
  { reason: 'content', category: 'carrier_rejected', message: /shorter, simpler/, codes: ['40009', '40302', '40304', '40308', '40316', '40317', '40328'] },
  { reason: 'not delivered', category: 'carrier_rejected', message: /didn't deliver/, codes: ['40004', '40005', '40006', '40008'] },
];

const CODE_CASES = CODE_TABLE.flatMap(({ reason, category, message, codes }) => codes.map((code) => ({ code, reason, category, message })));

const FROM_NOT_ON_PROFILE = {
  code: '40305',
  title: "Invalid 'from' address",
  detail: "The 'from' address should be string containing a valid phone number or alphanumeric sender ID associated with the sending messaging profile.",
  meta: { url: 'https://developers.telnyx.com/docs/overview/errors/40305' },
};

describe('describeSmsFailure', () => {
  it('returns null for an empty or undefined errorDetail', () => {
    expect(describeSmsFailure(undefined)).toBeNull();
    expect(describeSmsFailure(null)).toBeNull();
    expect(describeSmsFailure('')).toBeNull();
  });

  it('maps a known Telnyx error code from a JSON error array', () => {
    const raw = JSON.stringify([{ code: '40001', title: 'Not Routable' }]);
    const result = describeSmsFailure(raw);
    expect(result?.category).toBe('landline');
    expect(result?.friendlyMessage).toMatch(/landline/i);
  });

  it.each(CODE_CASES)('maps code $code to the $reason reason from the code alone', ({ code, category, message }) => {
    const result = describeSmsFailure(JSON.stringify([{ code }]));
    expect(result?.category).toBe(category);
    expect(result?.friendlyMessage).toMatch(message);
  });

  it.each([
    ['40305', "Invalid 'from' address", FROM_NOT_ON_PROFILE.detail, /Tell your admin/],
    ['40309', 'Invalid destination region', 'The destination region is not in the messaging profile whitelist.', /Tell your admin/],
    ['40308', "Invalid 'from' address for MMS", 'MMS is only supported from US long code numbers.', /shorter, simpler/],
    ['40317', 'Invalid MMS content', 'MMS can only contain up to 10 items (URLs provided) and the total size must be less than 1 MB.', /shorter, simpler/],
  ])('lets code %s (%s) win over words that sound like a bad number', (code, title, detail, message) => {
    const result = describeSmsFailure(JSON.stringify([{ code, title, detail }]));
    expect(result?.category).not.toBe('invalid_number');
    expect(result?.friendlyMessage).toMatch(message);
  });

  it('never calls a spam block a landline or a bad number', () => {
    for (const code of ['40002', '40003']) {
      const result = describeSmsFailure(JSON.stringify([{ code, title: 'Blocked as spam' }]));
      expect(result?.category).toBe('blocked');
      expect(result?.friendlyMessage).not.toMatch(/landline|invalid/i);
    }
  });

  it('tells staff to tell the admin only when the line itself is blocked as spam', () => {
    const permanent = describeSmsFailure(JSON.stringify([{
      code: '40003',
      title: 'Blocked as spam - Permanent',
      detail: 'The message was flagged by a SPAM filter and was not delivered. The originating phone number is permanently blocked.',
    }]));
    expect(permanent?.category).toBe('blocked');
    expect(permanent?.friendlyMessage).toMatch(/tell your admin/);
    expect(describeSmsFailure(JSON.stringify([{ code: '40002', title: 'Blocked as spam - Temporary' }]))?.friendlyMessage).not.toMatch(/admin/);
    expect(describeSmsFailure(JSON.stringify([{ code: '49996', title: 'Blocked as spam - Permanent' }]))?.friendlyMessage).toMatch(/tell your admin/);
  });

  it('reads the reason from the words when the code is new to us', () => {
    expect(describeSmsFailure(JSON.stringify([{ code: '49999', title: 'Blocked as spam - new rule' }]))?.friendlyMessage).toMatch(/spam/);
    expect(describeSmsFailure(JSON.stringify([{ code: '49998', title: 'Recipient sent STOP' }]))?.friendlyMessage).toMatch(/STOP/);
    expect(describeSmsFailure(JSON.stringify([{ code: '49997', title: 'Destination not routable' }]))?.category).toBe('landline');
  });

  it('reads a send-time Telnyx error that names STOP or spam', () => {
    expect(describeSmsFailure('Telnyx API error 422: [{"code":"40300","title":"Blocked due to STOP message"}]')?.friendlyMessage).toMatch(/STOP/);
    expect(describeSmsFailure('Telnyx API error 400: [{"code":"40002","title":"Blocked as spam - Temporary"}]')?.friendlyMessage).toMatch(/spam/);
  });

  it('reads the code from a send-time Telnyx error saved with the API error prefix', () => {
    const lineNotOnProfile = describeSmsFailure(`Telnyx API error 400: ${JSON.stringify([FROM_NOT_ON_PROFILE])}`);
    expect(lineNotOnProfile?.category).toBe('unknown');
    expect(lineNotOnProfile?.friendlyMessage).toMatch(/Tell your admin/);
    expect(describeSmsFailure('Telnyx API error 422: [{"code":"40312","title":"Messaging profile is disabled"}]')?.friendlyMessage).toMatch(/Tell your admin/);
    expect(describeSmsFailure('Telnyx API error 429: [{"code":"40011","title":"Too many requests"}]')?.friendlyMessage).toMatch(/Too many texts/);
  });

  it('still reads the words when a send-time error was cut short', () => {
    const cut = 'Telnyx API error 422: [{"code":"40300","title":"Blocked due to STOP message","detail":"The recipient has opted out of messages from this num';
    expect(describeSmsFailure(cut)?.friendlyMessage).toMatch(/STOP/);
  });

  it('reads every saved error, not only the first one', () => {
    const genericThenStop = JSON.stringify([
      { code: '10015', title: 'Bad Request', detail: 'The request failed because it was not well-formed.' },
      { code: '40300', title: 'Blocked due to STOP message' },
    ]);
    expect(describeSmsFailure(genericThenStop)?.friendlyMessage).toMatch(/replied STOP/);
    expect(describeSmsFailure(`Telnyx API error 400: ${genericThenStop}`)?.friendlyMessage).toMatch(/replied STOP/);
    const genericThenLine = JSON.stringify([{ code: '10015', title: 'Bad Request' }, FROM_NOT_ON_PROFILE]);
    expect(describeSmsFailure(genericThenLine)?.friendlyMessage).toMatch(/Tell your admin/);
    const wordsOnLater = JSON.stringify([{ code: '10015', title: 'Bad Request' }, { code: '49995', title: 'Recipient sent STOP' }]);
    expect(describeSmsFailure(wordsOnLater)?.friendlyMessage).toMatch(/STOP/);
  });

  it('uses the first saved error that explains the failure, in the order Telnyx listed them', () => {
    const landlineThenStop = '[{"code":"49001","title":"Destination is a landline"},{"code":"49002","title":"Recipient sent STOP"}]';
    expect(describeSmsFailure(landlineThenStop)?.category).toBe('landline');
    expect(describeSmsFailure(`Telnyx API error 400: ${landlineThenStop}`)?.category).toBe('landline');
  });

  it('reads the code from an old send-time error that was cut off', () => {
    const full = `Telnyx API error 400: ${JSON.stringify([
      { ...FROM_NOT_ON_PROFILE, source: { pointer: '/from' } },
      { code: '40310', title: "Invalid 'to' address", detail: 'The to address is not a valid phone number.' },
    ])}`;
    const cut = full.slice(0, 300);
    expect(() => JSON.parse(withoutSendErrorPrefix(cut))).toThrow();
    const result = describeSmsFailure(cut);
    expect(result?.category).toBe('unknown');
    expect(result?.friendlyMessage).toMatch(/Tell your admin/);
  });

  it('tells staff to tell the admin when the texting account is inactive', () => {
    const inactive = describeSmsFailure('Telnyx API error 403: [{"code":"20012","title":"Account inactive","detail":"Your account is inactive."}]');
    expect(inactive?.friendlyMessage).toMatch(/Tell your admin/);
    expect(describeSmsFailure(JSON.stringify([{ code: '20012', title: 'Account inactive' }]))?.friendlyMessage).toMatch(/Tell your admin/);
  });

  it('tells staff the number cannot get texts from this line for number type errors', () => {
    const result = describeSmsFailure(JSON.stringify([{
      code: '40319',
      title: "Incompatible message type for the 'to' address",
      detail: 'The sender type and the recipient must be compatible.',
    }]));
    expect(result?.friendlyMessage).not.toMatch(/shorter, simpler/);
    expect(result?.friendlyMessage).toMatch(/can't get texts from this text line/);
  });

  it('still reads the words when the saved data has no usable error entry', () => {
    expect(describeSmsFailure('Telnyx API error 504: {"raw":"Gateway Timeout"}')?.friendlyMessage).toMatch(/took too long to answer/);
    expect(describeSmsFailure('Telnyx API error 400: {"raw":"Number is a landline"}')?.category).toBe('landline');
  });

  it('keeps the local test-mode block message as a carrier block', () => {
    const result = describeSmsFailure('[LOCAL_UI_ACCEPTANCE_MODE] Blocked outbound Telnyx request: POST /messages');
    expect(result?.category).toBe('blocked');
    expect(result?.friendlyMessage).toBe('This message was blocked by the carrier or the customer opted out.');
  });

  it('falls back to keyword classification when the JSON error is unrecognized', () => {
    const raw = JSON.stringify([{ code: '99999', title: 'Invalid destination number' }]);
    const result = describeSmsFailure(raw);
    expect(result?.category).toBe('invalid_number');
  });

  it('falls back to keyword classification when the string is not JSON at all', () => {
    const raw = 'Error: number is a landline and cannot receive SMS';
    const result = describeSmsFailure(raw);
    expect(result?.category).toBe('landline');
  });

  it('explains a provider that did not answer in time', () => {
    const result = describeSmsFailure('The operation was aborted due to timeout');
    expect(result?.category).toBe('unknown');
    expect(result?.friendlyMessage).toMatch(/took too long to answer/);
  });

  it('returns a generic unknown-category message when nothing matches', () => {
    const result = describeSmsFailure('some unrelated provider hiccup');
    expect(result?.category).toBe('unknown');
    expect(result?.friendlyMessage).toBe('This message could not be delivered.');
    expect(describeSmsFailure(JSON.stringify([{ code: '99999' }]))?.friendlyMessage).toBe('This message could not be delivered.');
  });

  it('never throws on garbage input', () => {
    expect(() => describeSmsFailure('{not valid json')).not.toThrow();
    expect(() => describeSmsFailure('[]')).not.toThrow();
    expect(() => describeSmsFailure('{}')).not.toThrow();
    expect(() => describeSmsFailure('[null]')).not.toThrow();
    expect(() => describeSmsFailure('Telnyx API error 400: null')).not.toThrow();
    expect(() => describeSmsFailure('[{"code":{"toString":1}}]')).not.toThrow();
    expect(() => describeSmsFailure('[{"title":{"toString":1},"detail":["x"]}]')).not.toThrow();
    expect(describeSmsFailure('[{"code":{"toString":1},"title":"Blocked due to STOP message"}]')?.friendlyMessage).toMatch(/STOP/);
  });
});
