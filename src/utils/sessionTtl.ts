/**
 * Persistent login lifetimes.
 *
 * Refresh tokens, server sessions, and the refresh cookie all slide forward
 * on every successful refresh so an active user stays signed in across
 * browser restarts. Legacy 7-day defaults are upgraded to 90 days.
 */
export const REFRESH_SESSION_TTL_DAYS = 90;
export const REFRESH_SESSION_TTL = `${REFRESH_SESSION_TTL_DAYS}d`;
export const REFRESH_SESSION_TTL_MS = REFRESH_SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
export const MAX_SESSIONS_PER_USER = 20;
export const CRM_SESSION_TTL = REFRESH_SESSION_TTL;
export const CRM_SESSION_TTL_MS = REFRESH_SESSION_TTL_MS;

export function refreshSessionExpiry(from = Date.now()): Date {
    return new Date(from + REFRESH_SESSION_TTL_MS);
}

/**
 * Honor an explicit JWT_REFRESH_EXPIRATION other than the historical 7d
 * default. Unset, empty, and 7d all become the 90-day persistent lifetime.
 */
export function resolveRefreshExpiration(configured?: string | null): string {
    const value = String(configured || '').trim();
    if (!value || value === '7d') return REFRESH_SESSION_TTL;
    return value;
}
