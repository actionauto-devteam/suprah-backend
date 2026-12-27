import {
  getVapidDiagnostics,
  isVapidSubjectValid,
  normalizeVapidSubject,
  vapidPublicKeyFingerprint,
} from '../../src/utils/vapidDiagnostics';

describe('VAPID diagnostics helpers', () => {
  it('fingerprints a public key as first 8 + last 6 characters and never needs the private key', () => {
    expect(vapidPublicKeyFingerprint('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345')).toBe('ABCDEFGH...012345');
    expect(vapidPublicKeyFingerprint('')).toBeNull();
    expect(vapidPublicKeyFingerprint(null)).toBeNull();
    expect(vapidPublicKeyFingerprint('shortkey')).toBe('shortkey...');
  });

  it('accepts only mailto: or https:// VAPID subjects', () => {
    expect(isVapidSubjectValid('mailto:ops@suprah-app.com')).toBe(true);
    expect(isVapidSubjectValid('https://suprah-app.com')).toBe(true);
    expect(isVapidSubjectValid('ops@suprah-app.com')).toBe(false);
    expect(isVapidSubjectValid('http://suprah-app.com')).toBe(false);
    expect(isVapidSubjectValid('')).toBe(false);
  });

  it('normalizes a bare email subject to mailto: for Apple Web Push', () => {
    expect(normalizeVapidSubject('ops@suprah-app.com')).toBe('mailto:ops@suprah-app.com');
    expect(normalizeVapidSubject('mailto:ops@suprah-app.com')).toBe('mailto:ops@suprah-app.com');
    expect(normalizeVapidSubject('https://suprah-app.com/contact')).toBe('https://suprah-app.com/contact');
  });

  it('reports configured diagnostics from public metadata only', () => {
    const diagnostics = getVapidDiagnostics({
      vapidPublicKey: 'PUBLICKEYVALUE1234567890abcdef',
      vapidPrivateKey: 'PRIVATE_SHOULD_NEVER_APPEAR',
      vapidSubject: 'mailto:ops@suprah-app.com',
    });
    expect(diagnostics).toEqual({
      vapidConfigured: true,
      vapidPublicKeyFingerprint: 'PUBLICKE...abcdef',
      vapidSubjectValid: true,
    });
    expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE_SHOULD_NEVER_APPEAR');
  });
});
