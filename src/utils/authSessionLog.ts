import { AsyncLocalStorage } from 'async_hooks';
import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import logger from './logger';

export type AuthLogContext = {
    origin?: string;
    host?: string;
};

export type AuthSessionLogFields = {
    userId?: unknown;
    familyId?: unknown;
    sessionId?: unknown;
    reason: string;
    rotatedAt?: Date | string | null;
    expiresAt?: Date | string | null;
    origin?: string;
    host?: string;
    source?: string;
    fellBack?: boolean;
    evictedCount?: number;
    evictedFamilyId?: string;
};

const storage = new AsyncLocalStorage<AuthLogContext>();
const SENSITIVE_KEY = /token|hash|cookie|password|secret|authorization|email|phone|otp/i;

function headerValue(value: unknown): string | undefined {
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value[0];
    return undefined;
}

function iso(value?: Date | string | null): string | undefined {
    if (!value) return undefined;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function authLogContextFromRequest(req: Request): AuthLogContext {
    const origin = typeof req.get === 'function' ? req.get('origin') : undefined;
    const host = typeof req.get === 'function' ? req.get('host') : undefined;
    return {
        origin: headerValue(origin) || headerValue(req.headers?.origin),
        host: headerValue(host) || headerValue(req.headers?.host),
    };
}

export function runWithAuthLogContext<T>(context: AuthLogContext, fn: () => T): T {
    return storage.run(context, fn);
}

export function authRequestContextMiddleware(req: Request, _res: Response, next: NextFunction) {
    storage.run(authLogContextFromRequest(req), next);
}

export function currentAuthLogContext(override?: AuthLogContext): AuthLogContext {
    return { ...(storage.getStore() || {}), ...(override || {}) };
}

export function userIdFromRefreshToken(refreshToken: string): string | undefined {
    try {
        const decoded = jwt.decode(refreshToken) as { sub?: unknown } | null;
        return decoded?.sub != null ? String(decoded.sub) : undefined;
    } catch {
        return undefined;
    }
}

export function sessionLogIds(session?: {
    _id?: unknown;
    familyId?: unknown;
    userId?: unknown;
    rotatedAt?: Date;
    expiresAt?: Date;
} | null) {
    if (!session) return {};
    return {
        userId: session.userId,
        sessionId: session._id,
        familyId: session.familyId || session._id,
        rotatedAt: session.rotatedAt,
        expiresAt: session.expiresAt,
    };
}

/**
 * Structured auth-session diagnostic log. Never throws, and never copies
 * token, hash, cookie, password, or other PII fields into the payload.
 */
export function logAuthSession(
    level: 'info' | 'warn',
    message: string,
    fields: AuthSessionLogFields,
    context?: AuthLogContext,
) {
    try {
        const ctx = currentAuthLogContext(context);
        const payload: Record<string, unknown> = {
            userId: fields.userId != null ? String(fields.userId) : undefined,
            familyId: fields.familyId != null ? String(fields.familyId) : undefined,
            sessionId: fields.sessionId != null ? String(fields.sessionId) : undefined,
            reason: fields.reason,
            rotatedAt: iso(fields.rotatedAt ?? null),
            expiresAt: iso(fields.expiresAt ?? null),
            origin: fields.origin ?? ctx.origin,
            host: fields.host ?? ctx.host,
        };

        for (const [key, value] of Object.entries(fields)) {
            if (key in payload || SENSITIVE_KEY.test(key) || value === undefined) continue;
            payload[key] = value;
        }

        logger[level](payload, message);
    } catch {
        // Diagnostic logging must never change auth outcomes.
    }
}
