import { readableSmsErrorDetail, telnyxDeliveryErrorDetail, withoutSendErrorPrefix } from '../../src/utils/telnyxDeliveryErrors';

describe('telnyxDeliveryErrorDetail', () => {
  it('saves the error list Telnyx sends at payload level on a failed text', () => {
    const detail = telnyxDeliveryErrorDetail({
      id: 'msg-1',
      to: [{ phone_number: '+13855550100', status: 'delivery_failed', carrier: 'T-Mobile USA', line_type: 'Wireless' }],
      errors: [{
        code: '40002',
        title: 'Blocked as spam - Temporary',
        detail: 'The message was flagged by a spam filter.',
        source: { pointer: '/to/0/phone_number' },
        meta: { url: 'https://example.com/errors/40002' },
      }],
    });
    expect(JSON.parse(detail as string)).toEqual([
      { code: '40002', title: 'Blocked as spam - Temporary', detail: 'The message was flagged by a spam filter.' },
    ]);
  });

  it('still reads errors placed on the first recipient', () => {
    const detail = telnyxDeliveryErrorDetail({ to: [{ status: 'delivery_failed', errors: [{ code: '40300', title: 'Blocked due to STOP message' }] }] });
    expect(JSON.parse(detail as string)).toEqual([{ code: '40300', title: 'Blocked due to STOP message' }]);
  });

  it('prefers the payload-level list when both lists are present', () => {
    const detail = telnyxDeliveryErrorDetail({
      errors: [{ code: '40008', title: 'Undeliverable' }],
      to: [{ status: 'delivery_failed', errors: [{ code: '40300', title: 'Blocked due to STOP message' }] }],
    });
    expect(JSON.parse(detail as string)).toEqual([{ code: '40008', title: 'Undeliverable' }]);
  });

  it('falls back to the recipient list when the payload-level list is empty', () => {
    const detail = telnyxDeliveryErrorDetail({ errors: [], to: [{ status: 'delivery_failed', errors: [{ code: 40001, title: 'Not Routable' }] }] });
    expect(JSON.parse(detail as string)).toEqual([{ code: '40001', title: 'Not Routable' }]);
  });

  it('returns nothing when there is no usable error', () => {
    expect(telnyxDeliveryErrorDetail(undefined)).toBeUndefined();
    expect(telnyxDeliveryErrorDetail({})).toBeUndefined();
    expect(telnyxDeliveryErrorDetail({ errors: [] })).toBeUndefined();
    expect(telnyxDeliveryErrorDetail({ errors: [null, 'text', 5] })).toBeUndefined();
    expect(telnyxDeliveryErrorDetail({ errors: [{ meta: {} }] })).toBeUndefined();
    expect(telnyxDeliveryErrorDetail({ errors: 'Undeliverable' })).toBeUndefined();
    expect(telnyxDeliveryErrorDetail({ to: 'not a list', errors: null })).toBeUndefined();
  });

  it('keeps the saved text as valid JSON of at most 500 characters', () => {
    const long = 'x'.repeat(2000);
    const detail = telnyxDeliveryErrorDetail({
      errors: [
        { code: '40008', title: long, detail: long },
        { code: '40002', title: long, detail: long },
        { code: '40003', title: long, detail: long },
        { code: '40004', title: long, detail: long },
      ],
    }) as string;
    expect(detail.length).toBeLessThanOrEqual(500);
    const parsed = JSON.parse(detail);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].code).toBe('40008');
  });

  it('keeps two short errors together', () => {
    const detail = telnyxDeliveryErrorDetail({
      errors: [{ code: '40008', title: 'Undeliverable' }, { code: '40004', title: 'Rejected by destination' }],
    }) as string;
    expect(JSON.parse(detail)).toEqual([{ code: '40008', title: 'Undeliverable' }, { code: '40004', title: 'Rejected by destination' }]);
  });

  it('shortens one oversized entry full of quotes and still returns valid JSON', () => {
    const quotes = '"'.repeat(400);
    const detail = telnyxDeliveryErrorDetail({ errors: [{ code: '40009', title: quotes, detail: quotes }] }) as string;
    expect(detail.length).toBeLessThanOrEqual(500);
    expect(JSON.parse(detail)[0].code).toBe('40009');
  });

  it('removes line breaks and control characters', () => {
    const detail = telnyxDeliveryErrorDetail({ errors: [{ code: '40004', title: 'Rejected\nby\tdestination' }] }) as string;
    expect(JSON.parse(detail)[0].title).toBe('Rejected by destination');
  });

  it('drops a detail that only repeats the title', () => {
    const detail = telnyxDeliveryErrorDetail({ errors: [{ code: '40008', title: 'Undeliverable', detail: 'Undeliverable' }] }) as string;
    expect(JSON.parse(detail)).toEqual([{ code: '40008', title: 'Undeliverable' }]);
  });
});

describe('withoutSendErrorPrefix', () => {
  it('removes only the leading Telnyx API error prefix', () => {
    expect(withoutSendErrorPrefix('Telnyx API error 400: [{"code":"40305"}]')).toBe('[{"code":"40305"}]');
    expect(withoutSendErrorPrefix('[{"code":"40305"}]')).toBe('[{"code":"40305"}]');
    expect(withoutSendErrorPrefix('Error: Telnyx API error 400: x')).toBe('Error: Telnyx API error 400: x');
  });
});

describe('readableSmsErrorDetail', () => {
  it('turns a saved error list into a short line with the code', () => {
    const saved = JSON.stringify([{ code: '40002', title: 'Blocked as spam - Temporary', detail: 'Flagged by the carrier.' }]);
    expect(readableSmsErrorDetail(saved)).toBe('Blocked as spam - Temporary: Flagged by the carrier. (code 40002)');
  });

  it('joins several errors and handles missing parts', () => {
    const saved = JSON.stringify([{ code: '40008' }, { title: 'Undeliverable' }, { detail: 'No route' }, null]);
    expect(readableSmsErrorDetail(saved)).toBe('Error code 40008; Undeliverable; No route');
  });

  it('reads an object that holds an errors list', () => {
    const saved = JSON.stringify({ errors: [{ code: '40300', title: 'Blocked due to STOP message' }] });
    expect(readableSmsErrorDetail(saved)).toBe('Blocked due to STOP message (code 40300)');
  });

  it('reads a send-time Telnyx error saved with the API error prefix', () => {
    const saved = `Telnyx API error 400: ${JSON.stringify([{
      code: '40305',
      title: "Invalid 'from' address",
      detail: 'The sending number is not on the messaging profile.',
      meta: { url: 'https://example.com/errors/40305' },
    }])}`;
    expect(readableSmsErrorDetail(saved)).toBe("Invalid 'from' address: The sending number is not on the messaging profile. (code 40305)");
  });

  it('leaves plain text and other JSON as they are', () => {
    expect(readableSmsErrorDetail('Telnyx API error 422: something')).toBe('Telnyx API error 422: something');
    expect(readableSmsErrorDetail('Telnyx API error 503: {"raw":"Service Unavailable"}')).toBe('Telnyx API error 503: {"raw":"Service Unavailable"}');
    expect(readableSmsErrorDetail('Telnyx API error 422: [{"code":"40300","title":"Blocked due to ST')).toBe('Telnyx API error 422: [{"code":"40300","title":"Blocked due to ST');
    expect(readableSmsErrorDetail('{"message":"oops"}')).toBe('{"message":"oops"}');
    expect(readableSmsErrorDetail('[]')).toBe('[]');
    expect(readableSmsErrorDetail('{broken')).toBe('{broken');
  });

  it('returns nothing for an empty value', () => {
    expect(readableSmsErrorDetail(undefined)).toBeUndefined();
    expect(readableSmsErrorDetail(null)).toBeUndefined();
    expect(readableSmsErrorDetail('')).toBeUndefined();
  });
});
