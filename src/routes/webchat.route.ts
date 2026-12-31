import express from 'express';
import rateLimit from 'express-rate-limit';
import * as ctrl from '../controllers/webchat.controller';
import * as safety from '../controllers/appSafety.controller';
import {
  webchatStartLimiter,
  webchatMessageLimiter,
  webchatSyncLimiter,
} from '../middleware/rate-limit.middleware';
import { ApiError } from '../utils/ApiError';

const router = express.Router();

const webchatReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req: any) => `${req.params?.sessionId || ''}:${req.ip}`,
  handler: (_req, _res, next) => next(new ApiError(429, 'Too many reports. Please wait and try again.')),
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
});

router.get('/public/config', ctrl.getPublicConfig);
router.post('/public/sessions', webchatStartLimiter, ctrl.startSession);
router.post('/public/sessions/:sessionId/messages', webchatMessageLimiter, ctrl.sendVisitorMessage);
router.post('/public/sessions/:sessionId/sync', webchatSyncLimiter, ctrl.syncVisitorMessages);
router.get('/public/sessions/:sessionId/ai-consent', webchatSyncLimiter, safety.getWebchatAiConsent);
router.post('/public/sessions/:sessionId/ai-consent', webchatMessageLimiter, safety.grantWebchatAiConsent);
router.delete('/public/sessions/:sessionId/ai-consent', webchatMessageLimiter, safety.revokeWebchatAiConsent);
router.post('/public/sessions/:sessionId/reports', webchatReportLimiter, safety.createWebchatReport);

export default router;
