import { Request, Response, NextFunction } from 'express';
import jwt, { SignOptions } from 'jsonwebtoken';
import mongoose from 'mongoose';
import CrmUser, { ICrmUser } from '../models/CrmUser.model';
import User from '../models/User.model';
import { ApiError } from '../utils/ApiError';
import tokenService from '../services/token.service';
import { resolveCrmJwtSecret } from '../utils/crmJwtSecret';
import Session from '../models/Session.model';
import { createHash, randomBytes } from 'crypto';
import { CRM_SESSION_TTL } from '../utils/sessionTtl';
import { crmCookieOptions } from '../utils/authCookies';
import { refreshGraceMs } from '../utils/refreshGrace';

declare global {
  namespace Express {
    interface Request {
      crmUser?: ICrmUser;
      crmAuthToken?: string;
      mainAuthToken?: string;
    }
  }
}

const CRM_JWT_SECRET = resolveCrmJwtSecret();
const CRM_TOKEN_COOKIE = 'crm_token';
const CRM_GRACE_TOKEN_CAP = 20;
const CRM_RENEW_ATTEMPTS = 4;

type CrmGraceToken = { hash: string; validUntil: Date };

export const generateCrmToken = (
  userId: string,
  expiresIn: string | number = '12h',
  sessionId?: string,
): string => {
  const options: SignOptions = { expiresIn: expiresIn as SignOptions['expiresIn'] };
  return jwt.sign({ id: userId, type: 'crm', ...(sessionId ? { sid: sessionId, jti: randomBytes(16).toString('hex') } : {}) }, CRM_JWT_SECRET, options);
};

export const authTokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

function pruneCrmGraceTokens(tokens: CrmGraceToken[] | undefined, now: Date): CrmGraceToken[] {
  return (tokens || []).filter((entry) => Boolean(entry?.hash) && entry.validUntil instanceof Date && entry.validUntil.getTime() > now.getTime());
}

export function crmSessionAcceptsTokenHash(
  session: { refreshTokenHash: string; crmGraceTokens?: CrmGraceToken[] },
  tokenHash: string,
  now = new Date(),
): boolean {
  if (session.refreshTokenHash === tokenHash) return true;
  if (refreshGraceMs() <= 0) return false;
  return pruneCrmGraceTokens(session.crmGraceTokens, now).some((entry) => entry.hash === tokenHash);
}

async function assertParentLoginSession(session: { parentSessionFamilyId?: mongoose.Types.ObjectId }) {
  if (session.parentSessionFamilyId && (await Session.exists({ $or: [{ familyId: session.parentSessionFamilyId }, { _id: session.parentSessionFamilyId }], revokedAt: { $exists: true } }) || !await Session.exists({ $or: [{ familyId: session.parentSessionFamilyId }, { _id: session.parentSessionFamilyId }], expiresAt: { $gt: new Date() }, revokedAt: { $exists: false } }))) {
    throw new ApiError(401, 'Login session is no longer active');
  }
}

export async function issueCrmSessionToken(userId: string, expiresIn: string | number = CRM_SESSION_TTL, parentSessionFamilyId?: mongoose.Types.ObjectId) {
  const id = new mongoose.Types.ObjectId();
  const token = generateCrmToken(userId, expiresIn, String(id));
  const payload = jwt.decode(token) as { exp: number };
  await Session.create({ _id: id, authKind: 'crm', crmUserId: userId, refreshTokenHash: authTokenHash(token), expiresAt: new Date(payload.exp * 1000), parentSessionFamilyId });
  return token;
}

export async function activeCrmSession(token: string) {
  let payload: { id: string; type: string; sid?: string };
  try {
    payload = jwt.verify(token, CRM_JWT_SECRET) as typeof payload;
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) throw new ApiError(401, 'Invalid or expired CRM session');
    throw error;
  }
  if (payload.type !== 'crm' || !payload.sid || !mongoose.isValidObjectId(payload.sid)) throw new ApiError(401, 'Please sign in again to access recording media');
  const now = new Date();
  const session = await Session.findOne({ _id: payload.sid, authKind: 'crm', crmUserId: payload.id, expiresAt: { $gt: now } });
  if (!session || !crmSessionAcceptsTokenHash(session, authTokenHash(token), now)) throw new ApiError(401, 'CRM session is no longer active');
  await assertParentLoginSession(session);
  return { session, userId: payload.id };
}

function crmSessionTokenQuery(hashes: string[]) {
  return {
    authKind: 'crm' as const,
    $or: [
      { refreshTokenHash: { $in: hashes } },
      { 'crmGraceTokens.hash': { $in: hashes } },
    ],
  };
}

export async function revokeCrmSession(req: Request, res: Response) {
  const bearer = req.header('authorization')?.replace(/^Bearer /, '');
  const tokens = [req.cookies?.[CRM_TOKEN_COOKIE], bearer].filter((value): value is string => Boolean(value));
  if (tokens.length) await Session.deleteMany(crmSessionTokenQuery(tokens.map(authTokenHash)));
  res.clearCookie(CRM_TOKEN_COOKIE, crmCookieOptions());
}

async function rotateCrmSessionToken(sessionId: mongoose.Types.ObjectId | string, presentedHash: string, nextHash: string, expiresAt: Date) {
  const graceMs = refreshGraceMs();

  for (let attempt = 0; attempt < CRM_RENEW_ATTEMPTS; attempt += 1) {
    const now = new Date();
    const session = await Session.findOne({ _id: sessionId, authKind: 'crm', expiresAt: { $gt: now } });
    if (!session || !crmSessionAcceptsTokenHash(session, presentedHash, now)) {
      throw new ApiError(401, 'CRM session is no longer active');
    }
    await assertParentLoginSession(session);

    const nextGrace = pruneCrmGraceTokens(session.crmGraceTokens, now);
    if (graceMs > 0 && session.refreshTokenHash !== nextHash && !nextGrace.some((entry) => entry.hash === session.refreshTokenHash)) {
      nextGrace.push({ hash: session.refreshTokenHash, validUntil: new Date(now.getTime() + graceMs) });
    }
    while (nextGrace.length > CRM_GRACE_TOKEN_CAP) nextGrace.shift();

    const update = graceMs > 0
      ? { $set: { refreshTokenHash: nextHash, expiresAt, rotatedAt: now, crmGraceTokens: nextGrace } }
      : { $set: { refreshTokenHash: nextHash, expiresAt }, $unset: { crmGraceTokens: 1, rotatedAt: 1 } };

    const result = await Session.updateOne(
      { _id: session._id, authKind: 'crm', refreshTokenHash: session.refreshTokenHash, expiresAt: { $gt: now } },
      update,
    );
    if (result.matchedCount) return;
  }

  throw new ApiError(401, 'CRM session is no longer active');
}

export async function renewCrmSessionToken(token: string, userId: string) {
  const decoded = jwt.decode(token) as { sid?: string } | null;
  if (!decoded?.sid) return issueCrmSessionToken(userId);
  const { session } = await activeCrmSession(token);
  const renewed = generateCrmToken(userId, CRM_SESSION_TTL, String(session._id));
  const payload = jwt.decode(renewed) as { exp: number };
  await rotateCrmSessionToken(session._id, authTokenHash(token), authTokenHash(renewed), new Date(payload.exp * 1000));
  return renewed;
}

function peekCrmToken(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    const peeked = jwt.decode(candidate) as { type?: string } | null;
    if (peeked?.type === 'crm') return candidate;
  } catch {
  }
  return undefined;
}

function requestCrmCandidate(req: Request): string | undefined {
  const queryToken = req.query.t as string | undefined;
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;
  return peekCrmToken(queryToken) || peekCrmToken(bearer);
}

function isCrmCredentialFailure(error: unknown): boolean {
  if (error instanceof jwt.TokenExpiredError || error instanceof jwt.JsonWebTokenError) return true;
  return error instanceof ApiError && error.statusCode === 401;
}

async function attachCrmUser(req: Request, crmToken: string) {
  const decoded = jwt.verify(crmToken, CRM_JWT_SECRET) as { id: string; type: string; sid?: string };

  if (decoded.type !== 'crm') throw new ApiError(401, 'Invalid CRM token');
  if (decoded.sid) await activeCrmSession(crmToken);

  const crmUser = await CrmUser.findById(decoded.id);
  if (!crmUser) throw new ApiError(403, 'CRM user not found');
  if (!crmUser.isActive) throw new ApiError(403, 'CRM account has been deactivated');

  req.crmUser = crmUser;
  req.crmAuthToken = crmToken;
  req.orgId = crmUser.organizationId.toString();
}

async function attachMainBearer(req: Request, mainToken: string) {
  let payload: any;
  try {
    payload = tokenService.verifyAccessToken(mainToken);
  } catch (err) {
    throw new ApiError(401, 'CRM authentication required. Please log in.');
  }

  if (!payload.orgId) {
    throw new ApiError(403, 'Your account is not linked to any organization.');
  }

  const mainUser = await User.findById(payload.sub).select('name email role organizationRole isActive organizationId');
  if (!mainUser) {
    throw new ApiError(401, 'Account not found or inactive');
  }
  if (!mainUser.isActive) {
    throw new ApiError(401, 'Account not found or inactive');
  }
  if (String(mainUser.organizationId) !== payload.orgId) throw new ApiError(403, 'Organization membership changed');
  req.mainAuthToken = mainToken;

  const linkedCrmUser = await CrmUser.findOne({
    email: mainUser.email.toLowerCase(),
    organizationId: payload.orgId,
  });
  if (linkedCrmUser) {
    if (!linkedCrmUser.isActive) throw new ApiError(403, 'CRM account has been deactivated');
    req.crmUser = linkedCrmUser;
    req.orgId = linkedCrmUser.organizationId.toString();
    return;
  }

  if (!['employee', 'admin', 'super_admin'].includes(mainUser.role)) {
    throw new ApiError(403, 'CRM access requires an authorized staff account');
  }

  const syntheticCrmUser = {
    _id: mainUser._id,
    organizationId: new mongoose.Types.ObjectId(payload.orgId),
    fullName: mainUser.name,
    username: mainUser.email,
    email: mainUser.email,
    role: ['admin', 'super_admin'].includes(mainUser.role) || mainUser.organizationRole === 'admin'
      ? 'admin' as const
      : mainUser.organizationRole === 'manager' ? 'manager' as const : 'employee' as const,
    isActive: true,
    payrollAccess: false,
    lastLoginAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as ICrmUser;

  req.crmUser = syntheticCrmUser;
  req.orgId = payload.orgId;
}

const crmAuth = () => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const cookieToken = typeof req.cookies?.[CRM_TOKEN_COOKIE] === 'string' ? req.cookies[CRM_TOKEN_COOKIE] : undefined;
    const alternateCrmToken = requestCrmCandidate(req);
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;

    if (cookieToken) {
      try {
        await attachCrmUser(req, cookieToken);
        return next();
      } catch (cookieError) {
        if (!isCrmCredentialFailure(cookieError)) throw cookieError;

        if (alternateCrmToken && alternateCrmToken !== cookieToken) {
          try {
            await attachCrmUser(req, alternateCrmToken);
            if (cookieError instanceof jwt.TokenExpiredError) res.clearCookie(CRM_TOKEN_COOKIE, crmCookieOptions());
            return next();
          } catch (alternateError) {
            if (!isCrmCredentialFailure(alternateError) && !(alternateError instanceof ApiError && alternateError.statusCode === 401)) {
              throw alternateError;
            }
          }
        }

        if (bearer && bearer !== cookieToken && bearer !== alternateCrmToken) {
          try {
            await attachMainBearer(req, bearer);
            if (cookieError instanceof jwt.TokenExpiredError) res.clearCookie(CRM_TOKEN_COOKIE, crmCookieOptions());
            return next();
          } catch (bearerError) {
            if (!isCrmCredentialFailure(bearerError)) throw bearerError;
          }
        }

        throw cookieError;
      }
    }

    if (alternateCrmToken) {
      await attachCrmUser(req, alternateCrmToken);
      return next();
    }

    if (bearer) {
      await attachMainBearer(req, bearer);
      return next();
    }

    throw new ApiError(401, 'CRM authentication required. Please log in.');

  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.clearCookie(CRM_TOKEN_COOKIE, crmCookieOptions());
      return next(new ApiError(401, 'CRM session expired. Please log in again.'));
    }

    if (error instanceof jwt.JsonWebTokenError) {
      return next(new ApiError(401, 'Invalid CRM token'));
    }

    if (error instanceof ApiError) {
      return next(error);
    }

    console.error('[CRM-AUTH] Unexpected failure:', error);
    next(new ApiError(500, 'Internal authentication error'));
  }
};

export { CRM_TOKEN_COOKIE, CRM_JWT_SECRET };
export default crmAuth;
