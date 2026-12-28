import { CRM_SESSION_TTL_MS, REFRESH_SESSION_TTL_MS } from './sessionTtl';

const isProduction = () => process.env.NODE_ENV === 'production';

/**
 * Shared cookie options for the main-app refresh token.
 * res.cookie() and res.clearCookie() must use identical attributes.
 *
 * Production uses SameSite=None so the cookie is sent from
 * www.suprah-app.com, space.suprah-app.com, and Capacitor to the API host.
 */
export const refreshCookieOptions = () => {
    const production = isProduction();
    const domain = process.env.COOKIE_DOMAIN?.trim();
    return {
        httpOnly: true,
        secure: production,
        sameSite: (production ? 'none' : 'lax') as 'none' | 'lax',
        path: '/',
        ...(domain ? { domain } : {}),
    };
};

export const refreshCookieSetOptions = () => ({
    ...refreshCookieOptions(),
    maxAge: REFRESH_SESSION_TTL_MS,
});

/**
 * CRM session cookie. Production matches the main refresh cookie
 * (SameSite=None; Secure) so CRM pages on www/space keep the session.
 */
export const crmCookieOptions = () => {
    const production = isProduction();
    const domain = process.env.COOKIE_DOMAIN?.trim();
    return {
        httpOnly: true,
        secure: production,
        sameSite: (production ? 'none' : 'lax') as 'none' | 'lax',
        path: '/',
        ...(domain ? { domain } : {}),
    };
};

export const crmCookieSetOptions = () => ({
    ...crmCookieOptions(),
    maxAge: CRM_SESSION_TTL_MS,
});
