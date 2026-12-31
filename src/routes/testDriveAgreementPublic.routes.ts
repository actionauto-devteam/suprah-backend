/**
 * Public test-drive agreement links.
 * Mounted at /api/public/test-drive-agreements. No login; the URL token is the credential.
 */
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApiError } from '../utils/ApiError';
import * as c from '../controllers/testDriveAgreementPublic.controller';

const publicAgreementLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 60,
  skip: () => process.env.SKIP_RATE_LIMIT === 'true',
  keyGenerator: (req) => ipKeyGenerator(String(req.ip || '')),
  message: { success: false, message: 'Too many tries. Please wait a few minutes and try again.' },
  handler: (_req, _res, next, options) => {
    next(new ApiError(429, options.message.message));
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { default: false },
});

const router = express.Router();
router.use(publicAgreementLimiter);

router.get('/copies/:token', c.getPublicTestDriveCopy);
router.get('/addendums/:token', c.getPublicTestDriveAddendum);
router.post('/addendums/:token/submit', c.submitPublicTestDriveAddendum);
router.get('/addendum-copies/:token', c.getPublicTestDriveAddendumCopy);
router.get('/:token', c.getPublicTestDriveAgreement);
router.post('/:token/submit', c.submitPublicTestDriveAgreement);

export default router;
