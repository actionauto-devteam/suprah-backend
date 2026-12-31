import type { Request, Response, NextFunction } from 'express';
import { assertMobileAiConsentForRequest } from '../services/aiConsent.service';

export const requireMobileAiConsent = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    await assertMobileAiConsentForRequest(req);
    next();
  } catch (error) {
    next(error);
  }
};
