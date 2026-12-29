import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../middleware/auth.middleware';
import { postCustomerActivityHandler } from '../controllers/lifetimeValue.controller';
import { ApiError } from '../utils/ApiError';

const router = express.Router();

const customerActivityLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req: any) => String(req.user?._id || req.ip),
  handler: (_req, _res, next) => {
    next(new ApiError(429, 'Too many activity events. Please wait a few minutes and try again.'));
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
});

router.use(auth());
router.post('/', customerActivityLimiter, postCustomerActivityHandler);

export default router;
