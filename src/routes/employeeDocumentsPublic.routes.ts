/**
 * Public employee-document fill-and-sign links.
 * Mounted at /api/public/employee-documents. No login; the URL token is the credential.
 */
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApiError } from '../utils/ApiError';
import * as c from '../controllers/employeeDocumentsPublic.controller';

const publicDocumentLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 80,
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
router.use(publicDocumentLimiter);

router.get('/:token/pdf', c.streamPublicPdf);
router.get('/:token/template-pdf', c.streamPublicTemplatePdf);
router.get('/:token', c.getPublicDocument);
router.patch('/:token/draft', c.savePublicDraft);
router.post('/:token/submit', c.submitPublicDocument);

export default router;
