import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import auth from './auth.middleware';
import crmAuth from './crmAuth.middleware';

function looksLikeCrmToken(token?: string): boolean {
  if (!token) return false;
  try {
    const peeked = jwt.decode(token) as { type?: string } | null;
    return peeked?.type === 'crm';
  } catch {
    return false;
  }
}

/**
 * Accepts a main-app JWT (staff, driver, customer) or a CRM / SupraSpace token.
 */
const appSafetyAuth = () => (req: Request, res: Response, next: NextFunction) => {
  const cookieToken = typeof req.cookies?.crm_token === 'string' ? req.cookies.crm_token : undefined;
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;
  if (cookieToken || looksLikeCrmToken(bearer) || looksLikeCrmToken(req.query?.t as string | undefined)) {
    return crmAuth()(req, res, next);
  }
  return auth()(req, res, next);
};

export default appSafetyAuth;
