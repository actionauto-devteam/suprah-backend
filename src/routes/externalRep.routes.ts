import express from 'express';
import rateLimit from 'express-rate-limit';
import externalRepController from '../controllers/externalRep.controller';
import { requireExternalRepKey } from '../middleware/externalRepAuth.middleware';
import { requireExternalRepCallKey } from '../middleware/externalRepAuth.middleware';
import { getAiStoreCall, postAiStoreCall } from '../controllers/aiStoreCall.controller';

const router = express.Router();

const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.externalRepKey?.id || req.ip || 'unknown',
  message: { success: false, message: 'Too many messages for this API key' },
});

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.externalRepKey?.id || req.ip || 'unknown',
  message: { success: false, message: 'Too many conversation reads' },
});

const callWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 6,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.externalRepKey?.id || req.ip || 'unknown',
  message: { success: false, message: 'Too many AI call requests for this API key' },
});

router.post('/messages', requireExternalRepKey, writeLimiter, externalRepController.postMessage);
router.get('/leads/:id/conversation', requireExternalRepKey, readLimiter, externalRepController.getConversation);
router.post('/calls', requireExternalRepCallKey, callWriteLimiter, postAiStoreCall);
router.get('/calls/:id', requireExternalRepCallKey, readLimiter, getAiStoreCall);

export default router;
