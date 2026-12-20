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

/** Bearer API key with scope rep:messages. Missing, invalid, or revoked keys are 401. */
export async function requireExternalRepKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    req.externalRepKey = await authenticateExternalRepApiKey(req.headers.authorization, 'rep:messages');
    next();
  } catch (error) {
    if (error instanceof ApiError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    next(error);
  }
}
