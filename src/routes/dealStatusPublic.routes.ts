/**
 * Public customer deal status — mounted at /api/public/deal-status.
 * No auth. Per-IP rate limit. The token is the only credential.
 */
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApiError } from '../utils/ApiError';
import { getPublicDealStatus } from '../controllers/dealStatusPublic.controller';

export const dealStatusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req) => ipKeyGenerator(String(req.ip || '')),
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
  handler: (_req, _res, next) => {
    next(new ApiError(429, 'Too many requests. Please wait a minute and try again.'));
  },
});

const router = express.Router();
router.get('/:token', dealStatusLimiter, getPublicDealStatus);

export default router;
