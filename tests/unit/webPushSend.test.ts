import {
  buildWebPushSendOptions,
  normalizeWebPushUrgency,
  sanitizeWebPushError,
  sanitizeWebPushTopic,
} from '../../src/utils/webPushSend';

describe('Apple Web Push send options', () => {
  it('uses a numeric TTL, high urgency, and a timeout Apple will accept', () => {
    const options = buildWebPushSendOptions({ ttlSeconds: 120, timeoutMs: 15_000 });
    expect(options.TTL).toBe(120);
    expect(typeof options.TTL).toBe('number');
    expect(options.urgency).toBe('high');
    expect(options.timeout).toBe(15_000);
    expect(options.topic).toBeUndefined();
  });

  it('falls back to a one-day numeric TTL when the caller omits or passes an invalid TTL', () => {
    expect(buildWebPushSendOptions().TTL).toBe(86400);
    expect(buildWebPushSendOptions({ ttlSeconds: Number.NaN }).TTL).toBe(86400);
    expect(buildWebPushSendOptions({ ttlSeconds: -1 }).TTL).toBe(86400);
  });

  it('keeps urgency at high or normal', () => {
    expect(normalizeWebPushUrgency('normal')).toBe('normal');
    expect(normalizeWebPushUrgency('high')).toBe('high');
    expect(normalizeWebPushUrgency('low')).toBe('high');
    expect(buildWebPushSendOptions({ urgency: 'normal' }).urgency).toBe('normal');
  });

  it('hashes topics so they stay within 32 base64url characters', () => {
    const topic = sanitizeWebPushTopic('conversation-id-that-is-way-too-long-for-apple');
    expect(topic).toEqual(expect.any(String));
    expect(topic!.length).toBeLessThanOrEqual(32);
    expect(topic).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sanitizeWebPushTopic('abcDEF123_-')).toBe('abcDEF123_-');
    expect(sanitizeWebPushTopic('')).toBeUndefined();
  });

  it('sanitizes provider errors without leaking subscription keys', () => {
    const sanitized = sanitizeWebPushError(
      {
        statusCode: 403,
        message: 'Unauthorized',
        body: 'VAPID mismatch auth=super-secret-auth p256dh=device-public',
      },
      'https://web.push.apple.com/QH/abc',
    );
    expect(sanitized.endpointHost).toBe('web.push.apple.com');
    expect(sanitized.statusCode).toBe(403);
    expect(sanitized.reason).toContain('HTTP 403');
    expect(sanitized.body).not.toContain('super-secret-auth');
    expect(sanitized.body).not.toContain('device-public');
    expect(sanitized.body).toContain('[redacted]');
  });
});
