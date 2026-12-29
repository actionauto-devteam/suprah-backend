import { NextFunction, Request, Response } from 'express';
import {
  authenticateShoppingValuationApiKey,
  AuthenticatedShoppingValuationKey,
} from '../services/shopping/apiKey';
import { ShoppingValuationScope } from '../models/ShoppingValuationApiKey.model';
import { ApiError } from '../utils/ApiError';

declare global {
  namespace Express {
    interface Request {
      shoppingValuationKey?: AuthenticatedShoppingValuationKey;
    }
  }
}

export function requireShoppingValuationKey(requiredScope: ShoppingValuationScope) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      req.shoppingValuationKey = await authenticateShoppingValuationApiKey(req.headers.authorization, requiredScope);
      next();
    } catch (error) {
      if (error instanceof ApiError) {
        res.status(error.statusCode).json({ success: false, message: error.message });
        return;
      }
      next(error);
    }
  };
}
