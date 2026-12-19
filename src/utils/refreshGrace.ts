/**
 * Refresh-token reuse grace window.
 *
 * ON unless AUTH_REFRESH_GRACE_SECONDS is 0/false/off/no.
 * Unset or invalid values keep the default 60-second window.
 * 0 disables the window and restores rotate-once rejection.
 */
export const DEFAULT_REFRESH_GRACE_SECONDS = 60;

export function refreshGraceMs(raw: string | undefined = process.env.AUTH_REFRESH_GRACE_SECONDS): number {
    if (raw === undefined || raw.trim() === '') {
        return DEFAULT_REFRESH_GRACE_SECONDS * 1000;
    }

    const normalized = raw.trim().toLowerCase();
    if (normalized === 'false' || normalized === 'off' || normalized === 'no' || normalized === '0') {
        return 0;
    }

    const seconds = Number(normalized);
    if (!Number.isFinite(seconds) || seconds < 0) {
        return DEFAULT_REFRESH_GRACE_SECONDS * 1000;
    }

    return Math.floor(seconds) * 1000;
}
