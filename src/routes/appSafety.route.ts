import express from 'express';
import rateLimit from 'express-rate-limit';
import appSafetyAuth from '../middleware/appSafetyAuth.middleware';
import { ApiError } from '../utils/ApiError';
import * as ctrl from '../controllers/appSafety.controller';

const router = express.Router();

const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req: any) => String(req.user?._id || req.crmUser?._id || req.ip),
  handler: (_req, _res, next) => next(new ApiError(429, 'Too many reports. Please wait and try again.')),
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
});

router.get('/ai-providers', ctrl.getPublicAiProviders);

router.use(appSafetyAuth());

router.get('/ai-consent', ctrl.getAiConsent);
router.post('/ai-consent', ctrl.grantAiConsent);
router.delete('/ai-consent', ctrl.revokeAiConsent);

router.post('/reports', reportLimiter, ctrl.createReport);
router.get('/admin/reports', ctrl.listAdminReports);
router.patch('/admin/reports/:id', ctrl.resolveAdminReport);

router.get('/blocks', ctrl.getBlocks);
router.post('/blocks', ctrl.createBlock);
router.delete('/blocks/:userId', ctrl.deleteBlock);

export default router;
