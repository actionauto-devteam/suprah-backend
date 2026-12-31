import { NextFunction, Request, Response } from 'express';
import { authenticateExternalRepApiKey, AuthenticatedExternalRepKey } from '../services/externalRepApiKey.service';
import { ApiError } from '../utils/ApiError';

declare global {
  namespace Express {
    interface Request {
      externalRepKey?: AuthenticatedExternalRepKey;
    }
  }
}

async function requireScope(req: Request, res: Response, next: NextFunction, scope: 'rep:messages' | 'rep:calls'): Promise<void> {
  try {
    req.externalRepKey = await authenticateExternalRepApiKey(req.headers.authorization, scope);
    next();
  } catch (error) {
    if (error instanceof ApiError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    next(error);
  }
}

/** Bearer API key with scope rep:messages. Missing, invalid, or revoked keys are 401. */
export async function requireExternalRepKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  await requireScope(req, res, next, 'rep:messages');
}

/** Bearer API key with scope rep:calls. */
export async function requireExternalRepCallKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  await requireScope(req, res, next, 'rep:calls');
}
