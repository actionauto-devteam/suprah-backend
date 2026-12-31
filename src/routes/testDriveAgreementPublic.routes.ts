/**
 * Public test-drive agreement links.
 * Mounted at /api/public/test-drive-agreements. No login; the URL token is the credential.
 */
import express from 'express';
import multer from 'multer';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApiError } from '../utils/ApiError';
import * as c from '../controllers/testDriveAgreementPublic.controller';
import { LICENSE_IMAGE_MAX_BYTES, LICENSE_IMAGE_TYPES } from '../services/testDriveAgreement/licenseImages';

const licenseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: LICENSE_IMAGE_MAX_BYTES, files: 2 },
  fileFilter: (_req, file, cb) => {
    if (LICENSE_IMAGE_TYPES.has(file.mimetype) || file.mimetype === 'application/octet-stream') cb(null, true);
    else cb(new ApiError(400, 'License photos must be JPG, PNG, WEBP, or HEIC.') as any);
  },
});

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
router.post('/:token/license-photos', licenseUpload.fields([{ name: 'front', maxCount: 1 }, { name: 'back', maxCount: 1 }]), c.uploadPublicTestDriveLicensePhotos);
router.get('/:token', c.getPublicTestDriveAgreement);
router.post('/:token/submit', c.submitPublicTestDriveAgreement);

export default router;
