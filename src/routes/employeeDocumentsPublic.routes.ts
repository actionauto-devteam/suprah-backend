/**
 * Public employee-document fill-and-sign links.
 * Mounted at /api/public/employee-documents. No login; the URL token is the credential.
 */
import express from 'express';
import multer from 'multer';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApiError } from '../utils/ApiError';
import * as c from '../controllers/employeeDocumentsPublic.controller';
import * as manager from '../controllers/employeeDocumentsManagerPublic.controller';

const licenseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
});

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

router.get('/manager-approval/:token/pdf', manager.streamManagerApprovalPdf);
router.get('/manager-approval/:token', manager.getManagerApproval);
router.post('/manager-approval/:token/approve', manager.submitManagerApproval);

router.get('/:token/pdf', c.streamPublicPdf);
router.get('/:token/template-pdf', c.streamPublicTemplatePdf);
router.get('/:token/pages/:page', c.streamPublicTemplatePage);
router.get('/:token', c.getPublicDocument);
router.patch('/:token/draft', c.savePublicDraft);
router.post('/:token/license', licenseUpload.single('licenseImage'), c.savePublicLicense);
router.post('/:token/submit', c.submitPublicDocument);

export default router;
