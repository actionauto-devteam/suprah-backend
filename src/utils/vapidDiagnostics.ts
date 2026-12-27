import config from '../config';

export type VapidDiagnostics = {
  vapidConfigured: boolean;
  vapidPublicKeyFingerprint: string | null;
  vapidSubjectValid: boolean;
};

/**
 * Safe public fingerprint of VAPID_PUBLIC_KEY for diagnostics.
 * Never include VAPID_PRIVATE_KEY or any other secret.
 */
export function vapidPublicKeyFingerprint(publicKey?: string | null): string | null {
  const value = String(publicKey ?? '').trim();
  if (!value) return null;
  if (value.length <= 14) return `${value.slice(0, Math.min(8, value.length))}...`;
  return `${value.slice(0, 8)}...${value.slice(-6)}`;
}

/** Apple Web Push requires the VAPID JWT `sub` claim to be mailto: or https://. */
export function isVapidSubjectValid(subject?: string | null): boolean {
  const value = String(subject ?? '').trim();
  return value.startsWith('mailto:') || value.startsWith('https://');
}

/**
 * Normalize a VAPID subject so Apple's push service will accept the JWT.
 * Bare emails become mailto:; already-valid values are left unchanged.
 */
export function normalizeVapidSubject(subject?: string | null): string {
  const value = String(subject ?? '').trim();
  if (!value) return 'mailto:noreply@suprah-app.com';
  if (isVapidSubjectValid(value)) return value;
  if (value.includes('@') && !value.includes('://') && !value.includes(' ')) {
    return `mailto:${value}`;
  }
  return value;
}

export function getVapidDiagnostics(pushConfig: {
  vapidPublicKey?: string | null;
  vapidPrivateKey?: string | null;
  vapidSubject?: string | null;
} = config.push): VapidDiagnostics {
  const publicKey = String(pushConfig.vapidPublicKey ?? '').trim();
  const privateKey = String(pushConfig.vapidPrivateKey ?? '').trim();
  return {
    vapidConfigured: Boolean(publicKey && privateKey),
    vapidPublicKeyFingerprint: vapidPublicKeyFingerprint(publicKey),
    vapidSubjectValid: isVapidSubjectValid(pushConfig.vapidSubject),
  };
}
